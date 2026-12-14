'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocket } = require('ws');
const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword } = require('../../server/lib/crypto');
const { attachCollabServer } = require('../../server/realtime/collab-ws');
const crdt = require('../../server/lib/collab-crdt');
const clientMod = require('../../prototype/src/collab-crdt');
const { runMigrations } = require('../../server/db/migrate');
const { createEphemeralDb } = require('../db/test-helper');
const { getFixtureV1PdfBuffer } = require('../fixtures/post-555-cmr-3-fixture');

function listenWithCollab({ pool, config, logger }) {
  return new Promise((resolve, reject) => {
    const app = createApp({ pool, config, logger });
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      app.locals.config = loadConfig({ ...process.env, NODE_ENV: 'test', LEX_ORIGIN: baseUrl });
      const collabHub = attachCollabServer(server, { pool, config: app.locals.config, logger, app });
      resolve({
        server,
        app,
        collabHub,
        baseUrl,
        wsUrl: `ws://127.0.0.1:${addr.port}`,
        close: async () => {
          await collabHub.close().catch(() => {});
          if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
          await new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

async function createUserAndSignIn({ pool, getBaseUrl, email, displayName, isAdmin = false }) {
  const baseUrl = getBaseUrl();
  const password = 'CorrectHorseBatteryStaple123!';
  const passwordHash = await hashPassword(password);
  const userRes = await pool.query(
    `INSERT INTO users (email, display_name, password_hash, is_platform_admin, status)
     VALUES ($1, $2, $3, $4, 'active')
     RETURNING id, email, display_name`,
    [email, displayName, passwordHash, isAdmin]
  );
  const user = userRes.rows[0];
  await pool.query(
    `INSERT INTO auth_identities (user_id, provider, provider_subject, verified_email)
     VALUES ($1, 'local', $2, $3)`,
    [user.id, user.id, user.email]
  );

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const body = await loginRes.json();

  return {
    user: body.user,
    cookie,
    csrfToken: body.csrfToken,
    async api(reqPath, { method = 'GET', json } = {}) {
      const curBaseUrl = getBaseUrl();
      const headers = { cookie };
      if (json !== undefined) headers['content-type'] = 'application/json';
      if (method !== 'GET') {
        headers['x-csrf-token'] = body.csrfToken;
        headers.origin = curBaseUrl;
      }
      const res = await fetch(`${curBaseUrl}${reqPath}`, {
        method,
        headers,
        body: json !== undefined ? JSON.stringify(json) : undefined,
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      return { status: res.status, headers: res.headers, data };
    },
  };
}

function connectWs(url, { cookie, origin }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (origin !== undefined) headers.Origin = origin;
    const ws = new WebSocket(url, { headers });
    const messages = [];
    const waiters = [];

    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8'));
      const idx = waiters.findIndex((w) => w.predicate(parsed));
      if (idx !== -1) {
        const w = waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(parsed);
      } else {
        messages.push(parsed);
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        nextMessage(predicate = () => true, timeoutMs = 4000) {
          const existingIdx = messages.findIndex(predicate);
          if (existingIdx !== -1) {
            return Promise.resolve(messages.splice(existingIdx, 1)[0]);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const wIdx = waiters.findIndex((x) => x.resolve === res);
              if (wIdx !== -1) waiters.splice(wIdx, 1);
              rej(new Error('Timed out waiting for WS message'));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, reject: rej, timer });
          });
        },
        waitClose(timeoutMs = 4000) {
          if (ws.readyState === WebSocket.CLOSED) {
            return Promise.resolve({ code: null, reason: '' });
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timed out waiting for WS close')), timeoutMs);
            ws.once('close', (code, reason) => {
              clearTimeout(timer);
              res({ code, reason: reason ? reason.toString('utf8') : '' });
            });
          });
        },
      });
    });

    ws.once('unexpected-response', (_req, res) => {
      reject(Object.assign(new Error(`Unexpected HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    ws.once('error', (err) => reject(err));
  });
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] || null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

test('CRDT engine converges across concurrent insertions, overlapping deletions, reordered/duplicate ops, provision conflicts, and per-user undo', () => {
  const seed = [
    {
      provisionUid: 'prov-1',
      baselineAnchorKey: '3.07',
      sectionNum: '3.07',
      label: '3.07',
      depth: 0,
      ordinal: 0,
      text: 'Harbormasters remain exempt.',
      status: 'unchanged',
    },
    {
      provisionUid: 'prov-2',
      baselineAnchorKey: '3.08(1)(a)',
      sectionNum: '3.08',
      label: '(a)',
      depth: 2,
      ordinal: 1,
      text: '(a) Non-sworn harbor traffic control.',
      status: 'unchanged',
    },
  ];

  // 1. Concurrent insertions at the exact same offset converge identically regardless of order
  const repA = crdt.createCrdtStateFromProvisions(seed, 0);
  const repB = crdt.createCrdtStateFromProvisions(seed, 0);
  const baseAtoms = crdt.getVisibleAtoms(repA.provisions['prov-1']);
  const afterHarbor = baseAtoms[12].id; // right after 'Harbormasters'

  const opA1 = {
    opId: 'cA:1',
    clientId: 'cA',
    actorUserId: 'user-a',
    actorLabel: 'Alice',
    lamport: 2,
    opType: 'text_insert',
    provisionUid: 'prov-1',
    payload: { id: [2, 'cA', 0], afterId: afterHarbor, text: ' and assistants' },
  };
  const opB1 = {
    opId: 'cB:1',
    clientId: 'cB',
    actorUserId: 'user-b',
    actorLabel: 'Bob',
    lamport: 2,
    opType: 'text_insert',
    provisionUid: 'prov-1',
    payload: { id: [2, 'cB', 0], afterId: afterHarbor, text: ' (uncertified)' },
  };

  crdt.applyOp(repA, opA1);
  crdt.applyOp(repA, opB1);
  // Duplicate & reverse delivery on repB
  crdt.applyOp(repB, opB1);
  crdt.applyOp(repB, opA1);
  crdt.applyOp(repB, opB1);

  const textA = crdt.materializeProvisionText(repA.provisions['prov-1']);
  const textB = crdt.materializeProvisionText(repB.provisions['prov-1']);
  assert.equal(textA, textB);
  assert.ok(textA.includes('and assistants'));
  assert.ok(textA.includes('(uncertified)'));

  // 2. Per-user undo on repA: Alice undoes her edit without touching Bob's concurrent insertion!
  const aliceUndo = crdt.createUndoTracker('user-a');
  aliceUndo.recordAppliedOp(opA1);
  const undoOp = aliceUndo.undoUserEdit(repA, 'cA', 'Alice');
  assert.ok(undoOp);
  crdt.applyOp(repB, undoOp);

  const afterUndoA = crdt.materializeProvisionText(repA.provisions['prov-1']);
  const afterUndoB = crdt.materializeProvisionText(repB.provisions['prov-1']);
  assert.equal(afterUndoA, afterUndoB);
  assert.equal(afterUndoA, 'Harbormasters (uncertified) remain exempt.');

  // 3. Causal out-of-order buffering: op2 depends on op1's atom
  const causalRep = crdt.createCrdtStateFromProvisions(seed, 0);
  const childOp = {
    opId: 'cA:10',
    clientId: 'cA',
    actorUserId: 'user-a',
    actorLabel: 'Alice',
    lamport: 5,
    opType: 'text_insert',
    provisionUid: 'prov-1',
    payload: { id: [5, 'cA', 0], afterId: [4, 'cA', 0], text: '!' },
  };
  const parentOp = {
    opId: 'cA:9',
    clientId: 'cA',
    actorUserId: 'user-a',
    actorLabel: 'Alice',
    lamport: 4,
    opType: 'text_insert',
    provisionUid: 'prov-1',
    payload: { id: [4, 'cA', 0], afterId: baseAtoms[baseAtoms.length - 1].id, text: '!' },
  };
  const bufRes = crdt.applyOp(causalRep, childOp);
  assert.equal(bufRes.buffered, true);
  assert.equal(bufRes.reason, 'RESYNC_REQUIRED');
  const drainRes = crdt.applyOp(causalRep, parentOp);
  assert.equal(drainRes.applied, true);
  assert.equal(drainRes.appliedCount, 2);
  assert.ok(crdt.materializeProvisionText(causalRep.provisions['prov-1']).endsWith('!!'));

  // 4. Overlapping deletion + concurrent insert inside deleted span -> preserves insert + concurrent_overlap flag
  const ov1 = crdt.createCrdtStateFromProvisions(seed, 0);
  const ov2 = crdt.createCrdtStateFromProvisions(seed, 0);
  const ovAtoms = crdt.getVisibleAtoms(ov1.provisions['prov-1']);
  // Delete "remain " (indices 14..20)
  const delSpanOp = {
    opId: 'cA:1',
    clientId: 'cA',
    actorUserId: 'user-a',
    actorLabel: 'Alice',
    lamport: 3,
    opType: 'text_delete',
    provisionUid: 'prov-1',
    payload: { targetIds: ovAtoms.slice(14, 21).map((a) => a.id) },
  };
  // Bob concurrently inserts after index 15 (inside deleted span)
  const insInsideOp = {
    opId: 'cB:1',
    clientId: 'cB',
    actorUserId: 'user-b',
    actorLabel: 'Bob',
    lamport: 3,
    opType: 'text_insert',
    provisionUid: 'prov-1',
    payload: { id: [3, 'cB', 0], afterId: ovAtoms[15].id, text: 'strictly ' },
  };

  crdt.applyOp(ov1, delSpanOp);
  crdt.applyOp(ov1, insInsideOp);
  crdt.applyOp(ov2, insInsideOp);
  crdt.applyOp(ov2, delSpanOp);

  assert.equal(
    crdt.materializeProvisionText(ov1.provisions['prov-1']),
    crdt.materializeProvisionText(ov2.provisions['prov-1'])
  );
  assert.ok(crdt.materializeProvisionText(ov1.provisions['prov-1']).includes('strictly '));
  assert.ok(ov1.provisions['prov-1'].conflictFlags.includes('concurrent_overlap'));
  assert.ok(ov2.provisions['prov-1'].conflictFlags.includes('concurrent_overlap'));

  // 5. Provision-level CRDT: provision_delete + concurrent text_insert -> concurrent_delete_edit flag
  const pd1 = crdt.createCrdtStateFromProvisions(seed, 0);
  const pd2 = crdt.createCrdtStateFromProvisions(seed, 0);
  const provDelOp = {
    opId: 'cA:1',
    clientId: 'cA',
    actorUserId: 'user-a',
    actorLabel: 'Alice',
    lamport: 2,
    opType: 'provision_delete',
    provisionUid: 'prov-2',
    payload: { rationale: 'Remove 3.08(1)(a)' },
  };
  const provTextOp = {
    opId: 'cB:1',
    clientId: 'cB',
    actorUserId: 'user-b',
    actorLabel: 'Bob',
    lamport: 2,
    opType: 'text_insert',
    provisionUid: 'prov-2',
    payload: { id: [2, 'cB', 0], afterId: null, text: 'UPDATED: ' },
  };
  crdt.applyOp(pd1, provDelOp);
  crdt.applyOp(pd1, provTextOp);
  crdt.applyOp(pd2, provTextOp);
  crdt.applyOp(pd2, provDelOp);

  assert.ok(pd1.provisions['prov-2'].conflictFlags.includes('concurrent_delete_edit'));
  assert.ok(pd2.provisions['prov-2'].conflictFlags.includes('concurrent_delete_edit'));

  // 6. Browser module parity & offline localStorage queue cleanup
  const storage = makeMemoryStorage();
  clientMod.LexCollabClient.enqueueOfflineOp('u1', 'd1', opA1, storage);
  assert.equal(clientMod.LexCollabClient.loadOfflineQueue('u1', 'd1', storage).length, 1);
  clientMod.LexCollabClient.ackOfflineOp('u1', 'd1', opA1.opId, storage);
  assert.equal(clientMod.LexCollabClient.loadOfflineQueue('u1', 'd1', storage).length, 0);
  clientMod.LexCollabClient.enqueueOfflineOp('u1', 'd1', opA1, storage);
  clientMod.clearUserCollabStorage('u1', storage);
  assert.equal(clientMod.LexCollabClient.loadOfflineQueue('u1', 'd1', storage).length, 0);
});

test('live WS collaboration, RESYNC_REQUIRED, HTTP /ops replay, restart rehydration, and immediate access revocation', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_collab_ws');
  const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
  const logger = createLogger({ silent: true });
  let srv = await listenWithCollab({ pool, config, logger });

  try {
    await runMigrations({ pool });

    const adminOwner = await createUserAndSignIn({
      pool,
      getBaseUrl: () => srv.baseUrl,
      email: 'admin@provincetown.test',
      displayName: 'Admin Owner',
      isAdmin: true,
    });
    const editorA = await createUserAndSignIn({
      pool,
      getBaseUrl: () => srv.baseUrl,
      email: 'editor-a@provincetown.test',
      displayName: 'Editor A',
    });
    const editorB = await createUserAndSignIn({
      pool,
      getBaseUrl: () => srv.baseUrl,
      email: 'editor-b@provincetown.test',
      displayName: 'Editor B',
    });
    const reader = await createUserAndSignIn({
      pool,
      getBaseUrl: () => srv.baseUrl,
      email: 'reader@provincetown.test',
      displayName: 'Reader',
    });
    const outsider = await createUserAndSignIn({
      pool,
      getBaseUrl: () => srv.baseUrl,
      email: 'outsider@provincetown.test',
      displayName: 'Outsider',
    });

    const wsRes = await adminOwner.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Collab Team' },
    });
    const workspaceId = wsRes.data.workspace.id;

    for (const [member, role] of [
      [editorA, 'editor'],
      [editorB, 'editor'],
      [reader, 'reader'],
    ]) {
      const inv = await adminOwner.api(`/api/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        json: { email: member.user.email, role },
      });
      await member.api('/api/invitations/accept', {
        method: 'POST',
        json: { token: inv.data.hashFragment.split('/')[1] },
      });
    }

    const v1Pdf = getFixtureV1PdfBuffer();
    const imp = await adminOwner.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId,
        regulationCode: '555 CMR 3.00',
        ruleStatus: 'proposed',
        officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        editionDate: '2026-09-20',
        pdfBase64: v1Pdf.toString('base64'),
      },
    });
    const baselineId = imp.data.edition.id;
    await adminOwner.api(`/api/baselines/${baselineId}/confirm`, { method: 'POST', json: {} });

    const draftRes = await editorA.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId,
        baselineEditionId: baselineId,
        name: 'Realtime Collab Draft',
      },
    });
    assert.equal(draftRes.status, 201);
    const draftId = draftRes.data.draft.id;
    const rev1 = draftRes.data.currentRevision;
    const p307 = rev1.provisions.find((p) => p.baselineAnchorKey === '3.07');

    // 1. WS Upgrade Auth & Origin Checks
    await assert.rejects(
      connectWs(`${srv.wsUrl}/ws/amendments/${draftId}`, { origin: srv.baseUrl }),
      (err) => err.statusCode === 401
    );
    await assert.rejects(
      connectWs(`${srv.wsUrl}/ws/amendments/${draftId}`, {
        cookie: editorA.cookie,
        origin: 'https://evil.example.org',
      }),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      connectWs(`${srv.wsUrl}/ws/amendments/${draftId}`, {
        cookie: outsider.cookie,
        origin: srv.baseUrl,
      }),
      (err) => err.statusCode === 403
    );

    // 2. Connect Editor A, Editor B, and read-only Reader
    const connA = await connectWs(`${srv.wsUrl}/ws/amendments/${draftId}`, {
      cookie: editorA.cookie,
      origin: srv.baseUrl,
    });
    const connB = await connectWs(`${srv.wsUrl}/ws/amendments/${draftId}`, {
      cookie: editorB.cookie,
      origin: srv.baseUrl,
    });
    const connR = await connectWs(`${srv.wsUrl}/ws/amendments/${draftId}`, {
      cookie: reader.cookie,
      origin: srv.baseUrl,
    });

    connA.ws.send(JSON.stringify({ type: 'hello', lastServerSeq: 0, clientId: 'clientA' }));
    connB.ws.send(JSON.stringify({ type: 'hello', lastServerSeq: 0, clientId: 'clientB' }));
    connR.ws.send(JSON.stringify({ type: 'hello', lastServerSeq: 0, clientId: 'clientR' }));

    const syncA = await connA.nextMessage((m) => m.type === 'sync');
    const syncB = await connB.nextMessage((m) => m.type === 'sync');
    await connR.nextMessage((m) => m.type === 'sync');

    const crdtA = crdt.deserializeCrdtState(syncA.crdtSnapshot);
    const crdtB = crdt.deserializeCrdtState(syncB.crdtSnapshot);

    // Reader write op rejected with FORBIDDEN
    connR.ws.send(
      JSON.stringify({
        type: 'op',
        opId: 'clientR:1',
        clientId: 'clientR',
        lamport: 1,
        opType: 'text_insert',
        provisionUid: p307.provisionUid,
        payload: { id: [1, 'clientR', 0], afterId: null, text: 'X' },
      })
    );
    const readerErr = await connR.nextMessage((m) => m.type === 'error');
    assert.equal(readerErr.code, 'FORBIDDEN');

    // Unseen afterId -> RESYNC_REQUIRED without assigning server_seq
    connA.ws.send(
      JSON.stringify({
        type: 'op',
        opId: 'clientA:bad',
        clientId: 'clientA',
        lamport: 2,
        opType: 'text_insert',
        provisionUid: p307.provisionUid,
        payload: { id: [2, 'clientA', 0], afterId: [99, 'missingClient', 0], text: 'Z' },
      })
    );
    const resyncErr = await connA.nextMessage((m) => m.type === 'error');
    assert.equal(resyncErr.code, 'RESYNC_REQUIRED');
    assert.equal(resyncErr.expectedServerSeq, 0);

    // Simultaneous insertions at same offset from Editor A and Editor B
    const seedAtoms = crdt.getVisibleAtoms(crdtA.provisions[p307.provisionUid]);
    const anchorAtomId = seedAtoms[12].id; // after "Harbormasters"

    const opA = {
      type: 'op',
      opId: 'clientA:1',
      clientId: 'clientA',
      lamport: 2,
      opType: 'text_insert',
      provisionUid: p307.provisionUid,
      payload: { id: [2, 'clientA', 0], afterId: anchorAtomId, text: ' [Town]' },
    };
    const opB = {
      type: 'op',
      opId: 'clientB:1',
      clientId: 'clientB',
      lamport: 2,
      opType: 'text_insert',
      provisionUid: p307.provisionUid,
      payload: { id: [2, 'clientB', 0], afterId: anchorAtomId, text: ' [POST]' },
    };

    connA.ws.send(JSON.stringify(opA));
    connB.ws.send(JSON.stringify(opB));

    const ackA = await connA.nextMessage((m) => m.type === 'op_ack' && m.opId === 'clientA:1');
    const ackB = await connB.nextMessage((m) => m.type === 'op_ack' && m.opId === 'clientB:1');
    assert.notEqual(ackA.serverSeq, ackB.serverSeq);

    const bcastToA = await connA.nextMessage((m) => m.type === 'op_broadcast' && m.opId === 'clientB:1');
    const bcastToB = await connB.nextMessage((m) => m.type === 'op_broadcast' && m.opId === 'clientA:1');

    // Apply locally + remote broadcasts on both replicas
    crdt.applyOp(crdtA, { ...opA, actorUserId: editorA.user.id });
    crdt.applyOp(crdtA, bcastToA);
    crdt.applyOp(crdtB, { ...opB, actorUserId: editorB.user.id });
    crdt.applyOp(crdtB, bcastToB);

    const convergedA = crdt.materializeProvisionText(crdtA.provisions[p307.provisionUid]);
    const convergedB = crdt.materializeProvisionText(crdtB.provisions[p307.provisionUid]);
    assert.equal(convergedA, convergedB);
    assert.ok(convergedA.includes('[Town]'));
    assert.ok(convergedA.includes('[POST]'));

    // Duplicate opId returns idempotent op_ack with exact same serverSeq
    connA.ws.send(JSON.stringify(opA));
    const dupAckA = await connA.nextMessage((m) => m.type === 'op_ack' && m.opId === 'clientA:1');
    assert.equal(dupAckA.serverSeq, ackA.serverSeq);
    assert.equal(dupAckA.duplicate, true);

    // 3. Offline queue replay via HTTP POST /ops while Editor B is disconnected, then reconnect hello replay
    connB.ws.close(1000, 'offline');
    await connB.waitClose();

    const offlineOp = {
      opId: 'clientB:2',
      clientId: 'clientB',
      lamport: 4,
      opType: 'text_insert',
      provisionUid: p307.provisionUid,
      payload: { id: [4, 'clientB', 0], afterId: [2, 'clientB', 6], text: ' (offline)' },
    };
    const httpReplay = await editorB.api(`/api/amendments/${draftId}/ops`, {
      method: 'POST',
      json: { ops: [offlineOp] },
    });
    assert.equal(httpReplay.status, 201);
    assert.equal(httpReplay.data.acks[0].serverSeq, 3);

    // Editor A receives broadcast from HTTP /ops too
    const bcastFromHttp = await connA.nextMessage(
      (m) => m.type === 'op_broadcast' && m.opId === 'clientB:2'
    );
    assert.equal(bcastFromHttp.serverSeq, 3);

    // 4. Checkpoint and Server Restart Rehydration from PostgreSQL
    const cpRes = await editorA.api(`/api/amendments/${draftId}/checkpoint`, {
      method: 'POST',
      json: { summaryNote: 'Before restart' },
    });
    assert.equal(cpRes.status, 201);
    assert.equal(cpRes.data.revision.revisionNumber, 2);
    const rev2Text = cpRes.data.revision.provisions.find(
      (p) => p.provisionUid === p307.provisionUid
    ).text;
    assert.ok(rev2Text.includes('(offline)'));

    // Append one more op AFTER checkpoint, then close server & restart fresh server
    const postCpOp = {
      opId: 'clientA:2',
      clientId: 'clientA',
      lamport: 6,
      opType: 'text_insert',
      provisionUid: p307.provisionUid,
      payload: { id: [6, 'clientA', 0], afterId: [2, 'clientA', 6], text: '!' },
    };
    const postCpHttp = await editorA.api(`/api/amendments/${draftId}/ops`, {
      method: 'POST',
      json: postCpOp,
    });
    assert.equal(postCpHttp.status, 201);
    assert.equal(postCpHttp.data.acks[0].serverSeq, 4);

    connA.ws.close(1000);
    connR.ws.close(1000);
    await srv.close();

    // Restart server on fresh port against same PostgreSQL DB
    srv = await listenWithCollab({ pool, config, logger });
    const reconnectedA = await connectWs(`${srv.wsUrl}/ws/amendments/${draftId}`, {
      cookie: editorA.cookie,
      origin: srv.baseUrl,
    });
    reconnectedA.ws.send(JSON.stringify({ type: 'hello', lastServerSeq: 0, clientId: 'clientA' }));
    const rehydratedSync = await reconnectedA.nextMessage((m) => m.type === 'sync');
    assert.equal(rehydratedSync.baseRevisionNumber, 2);
    assert.equal(rehydratedSync.serverSeq, 4);
    assert.equal(rehydratedSync.tailOps.length, 1);
    assert.equal(rehydratedSync.tailOps[0].opId, 'clientA:2');

    const rehydratedState = crdt.deserializeCrdtState(rehydratedSync.crdtSnapshot);
    for (const tOp of rehydratedSync.tailOps) {
      crdt.applyOp(rehydratedState, tOp);
    }
    const rehydratedText = crdt.materializeProvisionText(rehydratedState.provisions[p307.provisionUid]);
    assert.ok(rehydratedText.includes('[Town]!'));
    assert.ok(rehydratedText.includes('(offline)'));

    // 5. Immediate WS termination & HTTP rejection upon workspace membership revocation
    const reconnectedB = await connectWs(`${srv.wsUrl}/ws/amendments/${draftId}`, {
      cookie: editorB.cookie,
      origin: srv.baseUrl,
    });
    reconnectedB.ws.send(JSON.stringify({ type: 'hello', lastServerSeq: 4, clientId: 'clientB' }));
    await reconnectedB.nextMessage((m) => m.type === 'sync');

    const revokedPromise = reconnectedB.nextMessage((m) => m.type === 'error');
    const closedPromise = reconnectedB.waitClose();

    const delMem = await adminOwner.api(
      `/api/workspaces/${workspaceId}/members/${editorB.user.id}`,
      { method: 'DELETE' }
    );
    assert.equal(delMem.status, 200);

    const revokedErr = await revokedPromise;
    assert.equal(revokedErr.code, 'ACCESS_REVOKED');
    const closeInfo = await closedPromise;
    assert.equal(closeInfo.code, 4003);

    // Revoked user cannot replay via HTTP fallback either
    const revokedHttpOp = await editorB.api(`/api/amendments/${draftId}/ops`, {
      method: 'POST',
      json: {
        opId: 'clientB:99',
        clientId: 'clientB',
        lamport: 9,
        opType: 'text_insert',
        provisionUid: p307.provisionUid,
        payload: { id: [9, 'clientB', 0], afterId: null, text: 'NO' },
      },
    });
    assert.equal(revokedHttpOp.status, 403);

    // 6. Immediate WS termination when admin disables Editor A
    const aRevokedPromise = reconnectedA.nextMessage((m) => m.type === 'error');
    const aClosedPromise = reconnectedA.waitClose();

    const disableRes = await adminOwner.api(`/api/admin/users/${editorA.user.id}`, {
      method: 'PATCH',
      json: { status: 'disabled' },
    });
    assert.equal(disableRes.status, 200);

    const aErr = await aRevokedPromise;
    assert.equal(aErr.code, 'ACCESS_REVOKED');
    const aClose = await aClosedPromise;
    assert.equal(aClose.code, 4003);
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});

test('reconnect regression: client sending hello lastServerSeq=2 when snapshot baseServerSeq=0 receives consistent ops 1..3 and converges', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_collab_reconnect');
  const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
  const logger = createLogger({ silent: true });
  const srv = await listenWithCollab({ pool, config, logger });

  try {
    await runMigrations({ pool });

    const owner = await createUserAndSignIn({
      pool,
      getBaseUrl: () => srv.baseUrl,
      email: 'recon-owner@provincetown.test',
      displayName: 'Recon Owner',
    });
    const peer = await createUserAndSignIn({
      pool,
      getBaseUrl: () => srv.baseUrl,
      email: 'recon-peer@provincetown.test',
      displayName: 'Recon Peer',
    });

    const wsRes = await owner.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Reconnect Test Team' },
    });
    const workspaceId = wsRes.data.workspace.id;
    const inv = await owner.api(`/api/workspaces/${workspaceId}/invitations`, {
      method: 'POST',
      json: { email: peer.user.email, role: 'editor' },
    });
    await peer.api('/api/invitations/accept', {
      method: 'POST',
      json: { token: inv.data.hashFragment.split('/')[1] },
    });

    const imp = await owner.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId,
        regulationCode: '555 CMR 3.00',
        ruleStatus: 'proposed',
        officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        editionDate: '2026-09-20',
        pdfBase64: getFixtureV1PdfBuffer().toString('base64'),
      },
    });
    const baselineId = imp.data.edition.id;
    await owner.api(`/api/baselines/${baselineId}/confirm`, { method: 'POST', json: {} });

    const draftRes = await owner.api('/api/amendments', {
      method: 'POST',
      json: { workspaceId, baselineEditionId: baselineId, name: 'Reconnect Draft' },
    });
    const draftId = draftRes.data.draft.id;
    const p307 = draftRes.data.currentRevision.provisions.find(
      (p) => p.baselineAnchorKey === '3.07'
    );

    // Connect peer client using prototype/src/collab-crdt.js connectCollab
    class AuthedWs extends WebSocket {
      constructor(url) {
        super(url, { headers: { Cookie: peer.cookie, Origin: srv.baseUrl } });
      }
    }

    const storage = makeMemoryStorage();
    let syncCount = 0;
    let latestResolve = null;
    function waitNextSync() {
      return new Promise((res) => {
        latestResolve = res;
      });
    }
    const firstSyncPromise = waitNextSync();

    clientMod.connectCollab({
      draftId,
      userId: peer.user.id,
      clientId: 'peerClient',
      actorLabel: 'Recon Peer',
      wsUrl: `${srv.wsUrl}/ws/amendments/${draftId}`,
      WebSocketImpl: AuthedWs,
      storage,
      onSync(msg, state) {
        syncCount += 1;
        if (latestResolve) {
          const r = latestResolve;
          latestResolve = null;
          r({ msg, state });
        }
      },
    });

    const { state: peerState } = await firstSyncPromise;
    const baseAtoms = crdt.getVisibleAtoms(peerState.provisions[p307.provisionUid]);
    const endAtomId = baseAtoms[baseAtoms.length - 1].id;

    // Owner applies op 1 and op 2 via HTTP /ops (snapshot stays at baseServerSeq=0)
    const op1 = {
      opId: 'owner:1',
      clientId: 'ownerClient',
      lamport: 1,
      opType: 'text_insert',
      provisionUid: p307.provisionUid,
      payload: { id: [1, 'ownerClient', 0], afterId: endAtomId, text: ' [OP1]' },
    };
    const op2 = {
      opId: 'owner:2',
      clientId: 'ownerClient',
      lamport: 2,
      opType: 'text_insert',
      provisionUid: p307.provisionUid,
      payload: { id: [2, 'ownerClient', 0], afterId: [1, 'ownerClient', 5], text: ' [OP2]' },
    };

    const r1 = await owner.api(`/api/amendments/${draftId}/ops`, { method: 'POST', json: op1 });
    assert.equal(r1.status, 201);
    assert.equal(r1.data.acks[0].serverSeq, 1);

    const r2 = await owner.api(`/api/amendments/${draftId}/ops`, { method: 'POST', json: op2 });
    assert.equal(r2.status, 201);
    assert.equal(r2.data.acks[0].serverSeq, 2);

    // Wait until peerClient has received and applied ops 1 and 2
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const timer = setInterval(() => {
        const text = crdt.materializeProvisionText(
          clientMod.LexCollabClient.getSessionState().crdtState.provisions[p307.provisionUid]
        );
        if (text.includes('[OP1]') && text.includes('[OP2]')) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error('Timed out waiting for peerClient to receive ops 1-2'));
        }
      }, 20);
    });

    // Drop peerClient's underlying WS (simulating transient disconnect, NOT disconnectCollab)
    const secondSyncPromise = waitNextSync();
    clientMod.LexCollabClient.getSessionState().ws.terminate();

    // While peerClient is disconnected, owner applies op 3 causally depending on op 2's atom!
    const op3 = {
      opId: 'owner:3',
      clientId: 'ownerClient',
      lamport: 3,
      opType: 'text_insert',
      provisionUid: p307.provisionUid,
      payload: { id: [3, 'ownerClient', 0], afterId: [2, 'ownerClient', 5], text: ' [OP3]' },
    };
    const r3 = await owner.api(`/api/amendments/${draftId}/ops`, { method: 'POST', json: op3 });
    assert.equal(r3.status, 201);
    assert.equal(r3.data.acks[0].serverSeq, 3);

    // Wait for automatic reconnect + sync (which sends hello { lastServerSeq: 2, baseRevisionNumber: 1 })
    const { msg: reconMsg, state: reconState } = await secondSyncPromise;
    assert.equal(syncCount, 2);
    assert.equal(reconMsg.crdtSnapshot, null); // Incremental sync on matching revision!
    assert.equal(reconMsg.tailOps.length, 1);
    assert.equal(reconMsg.tailOps[0].opId, 'owner:3');
    assert.equal(reconState.pendingOps.length, 0);

    const convergedText = crdt.materializeProvisionText(reconState.provisions[p307.provisionUid]);
    assert.ok(convergedText.includes('[OP1] [OP2] [OP3]'), `Unexpected text: ${convergedText}`);

    // Also test a fresh WS client sending hello { lastServerSeq: 2 } WITHOUT baseRevisionNumber:
    // server must send crdtSnapshot AND all ops 1..3 so op 3 is not orphaned!
    const rawWs = await connectWs(`${srv.wsUrl}/ws/amendments/${draftId}`, {
      cookie: peer.cookie,
      origin: srv.baseUrl,
    });
    rawWs.ws.send(JSON.stringify({ type: 'hello', lastServerSeq: 2, clientId: 'rawReconnect' }));
    const rawSync = await rawWs.nextMessage((m) => m.type === 'sync');
    assert.ok(rawSync.crdtSnapshot);
    assert.deepEqual(
      rawSync.tailOps.map((o) => o.serverSeq),
      [1, 2, 3]
    );
    const rawState = crdt.deserializeCrdtState(rawSync.crdtSnapshot);
    for (const o of rawSync.tailOps) crdt.applyOp(rawState, o);
    assert.equal(rawState.pendingOps.length, 0);
    assert.ok(
      crdt.materializeProvisionText(rawState.provisions[p307.provisionUid]).includes('[OP1] [OP2] [OP3]')
    );

    rawWs.ws.close(1000);
    clientMod.disconnectCollab();
  } finally {
    await srv.close();
    await cleanup();
  }
});
