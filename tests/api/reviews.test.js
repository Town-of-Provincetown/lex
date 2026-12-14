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

async function createUserAndSignIn({ pool, baseUrl, email, displayName }) {
  const password = 'CorrectHorseBatteryStaple123!';
  const passwordHash = await hashPassword(password);
  const userRes = await pool.query(
    `INSERT INTO users (email, display_name, password_hash, status)
     VALUES ($1, $2, $3, 'active')
     RETURNING id, email, display_name`,
    [email, displayName, passwordHash]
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
      const headers = { cookie };
      if (json !== undefined) headers['content-type'] = 'application/json';
      if (method !== 'GET') {
        headers['x-csrf-token'] = body.csrfToken;
        headers.origin = baseUrl;
      }
      const res = await fetch(`${baseUrl}${reqPath}`, {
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
    const ws = new WebSocket(url, {
      headers: { Cookie: cookie, Origin: origin },
    });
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
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        waitFor(predicate, timeoutMs = 4000) {
          const existingIdx = messages.findIndex(predicate);
          if (existingIdx !== -1) {
            return Promise.resolve(messages.splice(existingIdx, 1)[0]);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex((w) => w.resolve === res);
              if (i !== -1) waiters.splice(i, 1);
              rej(new Error('Timed out waiting for WS message'));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, timer });
          });
        },
        close() {
          return new Promise((r) => {
            if (ws.readyState === WebSocket.CLOSED) return r();
            ws.once('close', () => r());
            ws.close();
          });
        },
      });
    });

    ws.once('error', reject);
  });
}

test('reviews API enforces RBAC, anchor relocation/detachment, thread resolution/reopen, overlapping/concurrent suggestion decisions, WS sync, and review cursor diff', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_reviews_api');
  let srv;
  let wsClient;
  try {
    await runMigrations({ pool });
    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const logger = createLogger({ silent: true });
    srv = await listenWithCollab({ pool, config, logger });

    const owner = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'owner@provincetown.test',
      displayName: 'Workspace Owner',
    });
    const editor = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'editor@provincetown.test',
      displayName: 'Draft Editor',
    });
    const reviewer = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reviewer@provincetown.test',
      displayName: 'Town Counsel',
    });
    const reader = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reader@provincetown.test',
      displayName: 'Observer Reader',
    });
    const outsider = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'outsider@provincetown.test',
      displayName: 'Outsider',
    });

    const wsRes = await owner.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Provincetown POST Reviews' },
    });
    assert.equal(wsRes.status, 201);
    const workspaceId = wsRes.data.workspace.id;

    for (const [member, role] of [
      [editor, 'editor'],
      [reviewer, 'reviewer'],
      [reader, 'reader'],
    ]) {
      const inv = await owner.api(`/api/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        json: { email: member.user.email, role },
      });
      const token = inv.data.hashFragment.split('/')[1];
      const acc = await member.api('/api/invitations/accept', { method: 'POST', json: { token } });
      assert.equal(acc.status, 200);
    }

    const v1Pdf = getFixtureV1PdfBuffer();
    const impRes = await owner.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId,
        regulationCode: '555 CMR 3.00',
        ruleStatus: 'proposed',
        isLatestApplicable: true,
        officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        editionDate: '2026-09-20',
        pdfBase64: v1Pdf.toString('base64'),
      },
    });
    assert.equal(impRes.status, 201);
    const baselineId = impRes.data.edition.id;
    assert.equal(
      (await owner.api(`/api/baselines/${baselineId}/confirm`, { method: 'POST', json: {} })).status,
      200
    );

    const draftRes = await editor.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId,
        baselineEditionId: baselineId,
        name: 'Review Workflow Draft',
      },
    });
    assert.equal(draftRes.status, 201);
    const draft = draftRes.data.draft;
    const rev1 = draftRes.data.currentRevision;

    const p307 = rev1.provisions.find((p) => p.baselineAnchorKey === '3.07');
    const p308a = rev1.provisions.find((p) => p.baselineAnchorKey === '3.08(1)(a)');
    const p308b = rev1.provisions.find((p) => p.baselineAnchorKey === '3.08(1)(b)');
    const p304h = rev1.provisions.find((p) => p.baselineAnchorKey === '3.04(1)(h)');
    assert.ok(p307 && p308a && p308b && p304h);

    // Connect a live WS client as editor to verify broadcastSync upon suggestion accept
    wsClient = await connectWs(`${srv.wsUrl}/ws/amendments/${draft.id}`, {
      cookie: editor.cookie,
      origin: srv.baseUrl,
    });
    wsClient.send({ type: 'hello', clientId: 'editor-ws-1', lastServerSeq: 0 });
    const initialSync = await wsClient.waitFor((m) => m.type === 'sync');
    assert.equal(initialSync.baseRevisionNumber, 1);

    // 1. Reader is strictly read-only (403 on all review mutations)
    assert.equal(
      (
        await reader.api(`/api/amendments/${draft.id}/threads`, {
          method: 'POST',
          json: {
            provisionUid: p307.provisionUid,
            startOffset: 0,
            endOffset: Math.min(10, p307.text.length),
            body: 'Reader cannot comment',
          },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await reader.api(`/api/amendments/${draft.id}/suggestions`, {
          method: 'POST',
          json: {
            provisionUid: p307.provisionUid,
            startOffset: 0,
            endOffset: Math.min(10, p307.text.length),
            suggestedText: 'Nope',
          },
        })
      ).status,
      403
    );
    // Outsider cannot even read review items (403)
    assert.equal(
      (await outsider.api(`/api/amendments/${draft.id}/review-items`)).status,
      403
    );

    // 2. Reviewer creates two anchored threads on p307 and p304h
    const p307Phrase = 'harbormasters';
    const p307Idx = p307.text.toLowerCase().indexOf(p307Phrase);
    assert.ok(p307Idx >= 0, `Expected "${p307Phrase}" in p307: ${p307.text}`);
    const exactQuote307 = p307.text.slice(p307Idx, p307Idx + p307Phrase.length);

    const thread1Res = await reviewer.api(`/api/amendments/${draft.id}/threads`, {
      method: 'POST',
      json: {
        provisionUid: p307.provisionUid,
        startOffset: p307Idx,
        endOffset: p307Idx + exactQuote307.length,
        body: 'Confirm whether assistant harbormasters need explicit carving out here.',
      },
    });
    assert.equal(thread1Res.status, 201);
    const thread1 = thread1Res.data.thread;
    assert.equal(thread1.quoteText, exactQuote307);
    assert.equal(thread1.anchorStatus, 'attached');
    assert.equal(thread1.threadStatus, 'open');
    assert.ok(thread1.startAtomId && thread1.endAtomId);
    assert.equal(thread1.comments.length, 1);

    const threadDeletedProvRes = await reviewer.api(`/api/amendments/${draft.id}/threads`, {
      method: 'POST',
      json: {
        provisionUid: p304h.provisionUid,
        startOffset: 0,
        endOffset: Math.min(12, p304h.text.length),
        body: 'Track if this seasonal clause is deleted.',
      },
    });
    assert.equal(threadDeletedProvRes.status, 201);
    const threadDeletedProv = threadDeletedProvRes.data.thread;

    // Thread anchored on text that will be modified in rev 2 -> should become detached
    const p308aAnchorStart = 4;
    const p308aAnchorEnd = Math.min(p308a.text.length, 24);
    const threadModifiedTextRes = await reviewer.api(`/api/amendments/${draft.id}/threads`, {
      method: 'POST',
      json: {
        provisionUid: p308a.provisionUid,
        startOffset: p308aAnchorStart,
        endOffset: p308aAnchorEnd,
        body: 'Watch this span if rewritten.',
      },
    });
    assert.equal(threadModifiedTextRes.status, 201);
    const threadModifiedText = threadModifiedTextRes.data.thread;

    // Reader cannot add comment or resolve thread (403)
    assert.equal(
      (
        await reader.api(`/api/amendments/${draft.id}/threads/${thread1.id}/comments`, {
          method: 'POST',
          json: { body: 'Blocked comment' },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await reader.api(`/api/amendments/${draft.id}/threads/${thread1.id}/resolve`, {
          method: 'POST',
          json: {},
        })
      ).status,
      403
    );

    // Editor replies on thread1
    const replyRes = await editor.api(`/api/amendments/${draft.id}/threads/${thread1.id}/comments`, {
      method: 'POST',
      json: { body: 'Adding prefix clarification in next revision.' },
    });
    assert.equal(replyRes.status, 201);
    assert.equal(replyRes.data.thread.comments.length, 2);

    // 3. Editor commits rev 2:
    //    - prepends text BEFORE exactQuote307 in p307 -> thread1 must become 'reanchored' with shifted offsets!
    //    - deletes p304h -> threadDeletedProv must become 'detached'!
    //    - replaces p308a anchored span -> threadModifiedText must become 'detached'!
    const prependedPrefix = 'Pursuant to Town Charter, ';
    const rev2Res = await editor.api(`/api/amendments/${draft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'rev-2-relocate-test',
        summaryNote: 'Clarify 3.07 prefix, rewrite 3.08(1)(a), delete 3.04(1)(h)',
        operations: [
          {
            type: 'replace',
            provisionUid: p307.provisionUid,
            text: `${prependedPrefix}${p307.text}`,
            rationale: 'Anchor prefix edit test',
          },
          {
            type: 'delete',
            provisionUid: p304h.provisionUid,
            rationale: 'Remove 3.04(1)(h)',
          },
          {
            type: 'replace',
            provisionUid: p308a.provisionUid,
            text: '(a) Completely rewritten maritime duty scope.',
            rationale: 'Rewrites anchored span',
          },
        ],
      },
    });
    assert.equal(rev2Res.status, 201);
    const rev2 = rev2Res.data.currentRevision;
    await wsClient.waitFor((m) => m.type === 'sync' && m.baseRevisionNumber === 2);

    const itemsAfterRev2 = await reviewer.api(`/api/amendments/${draft.id}/review-items`);
    assert.equal(itemsAfterRev2.status, 200);

    const relocT1 = itemsAfterRev2.data.threads.find((t) => t.id === thread1.id);
    assert.equal(relocT1.anchorStatus, 'reanchored');
    assert.equal(relocT1.startOffset, p307Idx + prependedPrefix.length);
    assert.equal(relocT1.endOffset, p307Idx + prependedPrefix.length + exactQuote307.length);

    const relocTDel = itemsAfterRev2.data.threads.find((t) => t.id === threadDeletedProv.id);
    assert.equal(relocTDel.anchorStatus, 'detached');

    const relocTMod = itemsAfterRev2.data.threads.find((t) => t.id === threadModifiedText.id);
    assert.equal(relocTMod.anchorStatus, 'detached');
    assert.equal(itemsAfterRev2.data.counts.detachedAnchors, 2);
    assert.equal(itemsAfterRev2.data.changedPassagesSinceLastReview.length, 3);

    // 4. Reviewer updates review cursor at rev 2 -> changedPassagesSinceLastReview becomes empty
    const cursorRes = await reviewer.api(`/api/amendments/${draft.id}/review-cursor`, {
      method: 'POST',
      json: {},
    });
    assert.equal(cursorRes.status, 200);
    assert.equal(cursorRes.data.reviewCursor.lastReviewedRevisionNumber, 2);

    const itemsAfterCursor = await reviewer.api(`/api/amendments/${draft.id}/review-items`);
    assert.equal(itemsAfterCursor.status, 200);
    assert.equal(itemsAfterCursor.data.changedPassagesSinceLastReview.length, 0);

    // 5. Resolve and reopen thread1 (and verify reopening a thread whose text changed while resolved detects detachment!)
    const resT1 = await reviewer.api(`/api/amendments/${draft.id}/threads/${thread1.id}/resolve`, {
      method: 'POST',
      json: { body: 'Resolved pending next edit.' },
    });
    assert.equal(resT1.status, 200);
    assert.equal(resT1.data.thread.threadStatus, 'resolved');
    assert.equal(resT1.data.thread.resolvedBy, reviewer.user.id);

    const reopT1 = await reviewer.api(`/api/amendments/${draft.id}/threads/${thread1.id}/reopen`, {
      method: 'POST',
      json: { body: 'Reopening for final check.' },
    });
    assert.equal(reopT1.status, 200);
    assert.equal(reopT1.data.thread.threadStatus, 'open');
    assert.equal(reopT1.data.thread.reopenedBy, reviewer.user.id);
    assert.equal(reopT1.data.thread.anchorStatus, 'reanchored');

    // 6. Suggestions: overlapping + non-overlapping + reviewer cannot decide + concurrency + idempotency
    const r2_308b = rev2.provisions.find((p) => p.provisionUid === p308b.provisionUid);
    assert.ok(r2_308b && r2_308b.text.length >= 25);

    // Ensure p308b has enough distinct spans for two overlapping suggestions and one trailing non-overlapping suggestion
    const span1Start = 4;
    const span1End = 16;
    const span2Start = 10;
    const span2End = 22;
    const trailingStart = r2_308b.text.length - 6;
    const trailingEnd = r2_308b.text.length - 1;

    const sug1Res = await reviewer.api(`/api/amendments/${draft.id}/suggestions`, {
      method: 'POST',
      json: {
        provisionUid: p308b.provisionUid,
        startOffset: span1Start,
        endOffset: span1End,
        suggestedText: 'proposed replacement alpha',
        rationale: 'Clarify maritime enforcement.',
        authorityRefs: [{ citation: 'M.G.L. c. 102, § 19' }],
      },
    });
    assert.equal(sug1Res.status, 201);
    const sug1 = sug1Res.data.suggestion;
    assert.equal(sug1.originalText, r2_308b.text.slice(span1Start, span1End));
    assert.equal(sug1.anchorStatus, 'attached');

    const sug2OverlapRes = await reviewer.api(`/api/amendments/${draft.id}/suggestions`, {
      method: 'POST',
      json: {
        provisionUid: p308b.provisionUid,
        startOffset: span2Start,
        endOffset: span2End,
        suggestedText: 'conflicting replacement beta',
        rationale: 'Alternative wording overlapping sug1.',
      },
    });
    assert.equal(sug2OverlapRes.status, 201);
    const sug2Overlap = sug2OverlapRes.data.suggestion;

    const sug3TrailingRes = await reviewer.api(`/api/amendments/${draft.id}/suggestions`, {
      method: 'POST',
      json: {
        provisionUid: p308b.provisionUid,
        startOffset: trailingStart,
        endOffset: trailingEnd,
        suggestedText: 'scope',
        rationale: 'Trailing edit after sug1.',
      },
    });
    assert.equal(sug3TrailingRes.status, 201);
    const sug3Trailing = sug3TrailingRes.data.suggestion;

    const sug4RejectRes = await reviewer.api(`/api/amendments/${draft.id}/suggestions`, {
      method: 'POST',
      json: {
        provisionUid: p308a.provisionUid,
        startOffset: 4,
        endOffset: 14,
        suggestedText: 'Partially',
        rationale: 'Minor tweak.',
      },
    });
    assert.equal(sug4RejectRes.status, 201);
    const sug4Reject = sug4RejectRes.data.suggestion;

    // Reviewer CANNOT accept or reject suggestions (403)
    assert.equal(
      (
        await reviewer.api(`/api/amendments/${draft.id}/suggestions/${sug1.id}/decision`, {
          method: 'POST',
          json: {
            decision: 'accept',
            expectedRevision: 2,
            decisionRationale: 'Reviewer cannot decide',
            idempotencyKey: 'rev-forbidden-1',
          },
        })
      ).status,
      403
    );

    // Reader CANNOT accept or reject suggestions (403)
    assert.equal(
      (
        await reader.api(`/api/amendments/${draft.id}/suggestions/${sug1.id}/decision`, {
          method: 'POST',
          json: {
            decision: 'reject',
            expectedRevision: 2,
            decisionRationale: 'Reader cannot decide',
            idempotencyKey: 'reader-forbidden-1',
          },
        })
      ).status,
      403
    );

    // Missing/empty decisionRationale -> 400
    assert.equal(
      (
        await editor.api(`/api/amendments/${draft.id}/suggestions/${sug1.id}/decision`, {
          method: 'POST',
          json: {
            decision: 'accept',
            expectedRevision: 2,
            decisionRationale: '   ',
            idempotencyKey: 'empty-rationale',
          },
        })
      ).status,
      400
    );

    // Stale expectedRevision -> 409
    assert.equal(
      (
        await editor.api(`/api/amendments/${draft.id}/suggestions/${sug1.id}/decision`, {
          method: 'POST',
          json: {
            decision: 'accept',
            expectedRevision: 1,
            decisionRationale: 'Stale revision check',
            idempotencyKey: 'stale-rev-decision',
          },
        })
      ).status,
      409
    );

    // Insert an active revision_approval on rev 2 to verify suggestion accept supersedes it
    await pool.query(
      `INSERT INTO revision_approvals (
         draft_id, revision_id, workspace_id, baseline_edition_id, revision_digest,
         approved_by, approved_by_label, approval_note, gate_summary_json, status
       ) VALUES ($1, $2, $3, $4, $5, $6, 'Owner', 'Approved rev 2', '{}'::jsonb, 'active')`,
      [draft.id, rev2.id, workspaceId, baselineId, rev2.contentDigest, owner.user.id]
    );

    // Simultaneous accept/reject concurrency on sug1 -> exactly one wins (200), the other fails (409)!
    const [concA, concB] = await Promise.all([
      editor.api(`/api/amendments/${draft.id}/suggestions/${sug1.id}/decision`, {
        method: 'POST',
        json: {
          decision: 'accept',
          expectedRevision: 2,
          decisionRationale: 'Accept clearer maritime wording',
          idempotencyKey: 'conc-accept-sug1',
        },
      }),
      owner.api(`/api/amendments/${draft.id}/suggestions/${sug1.id}/decision`, {
        method: 'POST',
        json: {
          decision: 'reject',
          expectedRevision: 2,
          decisionRationale: 'Concurrent reject attempt',
          idempotencyKey: 'conc-reject-sug1',
        },
      }),
    ]);

    const statuses = [concA.status, concB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);

    const winner = concA.status === 200 ? concA : concB;
    const winningKey =
      concA.status === 200 ? 'conc-accept-sug1' : 'conc-reject-sug1';
    const winningDecision = concA.status === 200 ? 'accepted' : 'rejected';

    // Idempotent retry with the winner's idempotencyKey returns 200 with identical decision
    const retryWinner = await editor.api(
      `/api/amendments/${draft.id}/suggestions/${sug1.id}/decision`,
      {
        method: 'POST',
        json: {
          decision: winningDecision === 'accepted' ? 'accept' : 'reject',
          expectedRevision: 2,
          decisionRationale: 'Retry same key',
          idempotencyKey: winningKey,
        },
      }
    );
    assert.equal(retryWinner.status, 200);
    assert.equal(retryWinner.data.suggestion.decisionStatus, winningDecision);

    // Ensure sug1 is accepted for the overlapping/WS/cursor checks (if the reject raced first, accept sug2Overlap instead? Wait: let's handle deterministically!)
    // Actually, if concurrent reject won, let's test accept cleanly on a fresh suggestion, OR even better:
    // In our test, we want to verify BOTH simultaneous concurrency AND deterministic accept flow!
    let acceptedRevNumber = 2;
    if (winningDecision === 'accepted') {
      acceptedRevNumber = 3;
      // Verify WS broadcast sync arrived for rev 3
      const sync3 = await wsClient.waitFor((m) => m.type === 'sync' && m.baseRevisionNumber === 3);
      assert.equal(sync3.baseRevisionNumber, 3);

      // Verify revision_approval on rev2 was superseded
      const appCheck = await pool.query(
        `SELECT status, superseded_by_revision_id FROM revision_approvals WHERE revision_id = $1`,
        [rev2.id]
      );
      assert.equal(appCheck.rows[0].status, 'superseded');
      assert.equal(appCheck.rows[0].superseded_by_revision_id, winner.data.revision.id);

      // Verify overlapping sug2Overlap was marked superseded & detached and cannot be accepted!
      const itemsPostAccept = await reviewer.api(`/api/amendments/${draft.id}/review-items`);
      assert.equal(itemsPostAccept.status, 200);

      const postSug2 = itemsPostAccept.data.suggestions.find((s) => s.id === sug2Overlap.id);
      assert.equal(postSug2.decisionStatus, 'superseded');
      assert.equal(postSug2.anchorStatus, 'detached');

      const attemptSuperseded = await editor.api(
        `/api/amendments/${draft.id}/suggestions/${sug2Overlap.id}/decision`,
        {
          method: 'POST',
          json: {
            decision: 'accept',
            expectedRevision: 3,
            decisionRationale: 'Should fail because superseded',
            idempotencyKey: 'accept-superseded-sug2',
          },
        }
      );
      assert.equal(attemptSuperseded.status, 409);

      // Verify trailing sug3Trailing was reanchored and CAN still be accepted!
      const postSug3 = itemsPostAccept.data.suggestions.find((s) => s.id === sug3Trailing.id);
      assert.equal(postSug3.anchorStatus, 'reanchored');
      assert.equal(postSug3.decisionStatus, 'pending');

      const acceptSug3 = await editor.api(
        `/api/amendments/${draft.id}/suggestions/${sug3Trailing.id}/decision`,
        {
          method: 'POST',
          json: {
            decision: 'accept',
            expectedRevision: 3,
            decisionRationale: 'Accept reanchored trailing suggestion',
            idempotencyKey: 'accept-sug3-trailing',
          },
        }
      );
      assert.equal(acceptSug3.status, 200);
      assert.equal(acceptSug3.data.suggestion.decisionStatus, 'accepted');
      assert.equal(acceptSug3.data.revision.revisionNumber, 4);
      acceptedRevNumber = 4;
    } else {
      // Reject raced first on sug1: now accept sug2Overlap deterministically and verify accept flow
      const accSug2 = await editor.api(
        `/api/amendments/${draft.id}/suggestions/${sug2Overlap.id}/decision`,
        {
          method: 'POST',
          json: {
            decision: 'accept',
            expectedRevision: 2,
            decisionRationale: 'Accept sug2Overlap after sug1 concurrent reject',
            idempotencyKey: 'accept-sug2-after-conc-reject',
          },
        }
      );
      assert.equal(accSug2.status, 200);
      assert.equal(accSug2.data.suggestion.decisionStatus, 'accepted');
      assert.equal(accSug2.data.revision.revisionNumber, 3);
      acceptedRevNumber = 3;

      const sync3 = await wsClient.waitFor((m) => m.type === 'sync' && m.baseRevisionNumber === 3);
      assert.equal(sync3.baseRevisionNumber, 3);
    }

    // 7. Reject sug4Reject and verify idempotent reject retry
    const rejSug4 = await editor.api(
      `/api/amendments/${draft.id}/suggestions/${sug4Reject.id}/decision`,
      {
        method: 'POST',
        json: {
          decision: 'reject',
          expectedRevision: acceptedRevNumber,
          decisionRationale: 'Keep full rewrite intact',
          idempotencyKey: 'reject-sug4-1',
        },
      }
    );
    assert.equal(rejSug4.status, 200);
    assert.equal(rejSug4.data.suggestion.decisionStatus, 'rejected');

    const rejSug4Retry = await editor.api(
      `/api/amendments/${draft.id}/suggestions/${sug4Reject.id}/decision`,
      {
        method: 'POST',
        json: {
          decision: 'reject',
          expectedRevision: acceptedRevNumber,
          decisionRationale: 'Keep full rewrite intact',
          idempotencyKey: 'reject-sug4-1',
        },
      }
    );
    assert.equal(rejSug4Retry.status, 200);
    assert.equal(rejSug4Retry.data.suggestion.decisionStatus, 'rejected');

    // 8. Verify changedPassagesSinceLastReview for reviewer (cursor was at rev 2, now at rev 3 or 4)
    const finalItems = await reviewer.api(`/api/amendments/${draft.id}/review-items`);
    assert.equal(finalItems.status, 200);
    assert.equal(finalItems.data.reviewCursor.lastReviewedRevisionNumber, 2);
    assert.ok(finalItems.data.changedPassagesSinceLastReview.length >= 1);
    assert.ok(
      finalItems.data.changedPassagesSinceLastReview.some(
        (cp) => cp.provisionUid === p308b.provisionUid && cp.changeType === 'modified'
      )
    );

    // Also verify /api/reviews/:draftId/review-items mount works identically
    const altMountItems = await reader.api(`/api/reviews/${draft.id}/review-items`);
    assert.equal(altMountItems.status, 200);
    assert.equal(altMountItems.data.draftId, draft.id);

    // Verify editorial_events logged review actions
    const evRes = await pool.query(
      `SELECT action FROM editorial_events WHERE workspace_id = $1 AND event_category = 'review'`,
      [workspaceId]
    );
    const actions = new Set(evRes.rows.map((r) => r.action));
    assert.ok(actions.has('thread_created'));
    assert.ok(actions.has('thread_comment_added'));
    assert.ok(actions.has('thread_resolved'));
    assert.ok(actions.has('thread_reopened'));
    assert.ok(actions.has('suggestion_created'));
    assert.ok(actions.has('suggestion_accepted'));
    assert.ok(actions.has('suggestion_rejected'));
  } finally {
    if (wsClient) await wsClient.close().catch(() => {});
    if (srv) await srv.close();
    await cleanup();
  }
});

test('reviews API rejects accepting a detached suggestion with 422 and tests deterministic overlapping suggestion supersession', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_reviews_overlap');
  let srv;
  try {
    await runMigrations({ pool });
    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const logger = createLogger({ silent: true });
    srv = await listenWithCollab({ pool, config, logger });

    const owner = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'owner2@provincetown.test',
      displayName: 'Owner Two',
    });
    const wsRes = await owner.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Overlap Test Workspace' },
    });
    const workspaceId = wsRes.data.workspace.id;

    const impRes = await owner.api('/api/baselines/import', {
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
    const baselineId = impRes.data.edition.id;
    await owner.api(`/api/baselines/${baselineId}/confirm`, { method: 'POST', json: {} });

    const draftRes = await owner.api('/api/amendments', {
      method: 'POST',
      json: { workspaceId, baselineEditionId: baselineId, name: 'Overlap Draft' },
    });
    const draft = draftRes.data.draft;
    const p307 = draftRes.data.currentRevision.provisions.find(
      (p) => p.baselineAnchorKey === '3.07'
    );

    // Create two overlapping suggestions on p307 and one suggestion on p308(1)(a) that we will detach
    const p308a = draftRes.data.currentRevision.provisions.find(
      (p) => p.baselineAnchorKey === '3.08(1)(a)'
    );

    const s1 = (
      await owner.api(`/api/amendments/${draft.id}/suggestions`, {
        method: 'POST',
        json: {
          provisionUid: p307.provisionUid,
          startOffset: 0,
          endOffset: 10,
          suggestedText: 'Updated start',
        },
      })
    ).data.suggestion;

    const s2 = (
      await owner.api(`/api/amendments/${draft.id}/suggestions`, {
        method: 'POST',
        json: {
          provisionUid: p307.provisionUid,
          startOffset: 5,
          endOffset: 15,
          suggestedText: 'Overlapping span',
        },
      })
    ).data.suggestion;

    const sDetach = (
      await owner.api(`/api/amendments/${draft.id}/suggestions`, {
        method: 'POST',
        json: {
          provisionUid: p308a.provisionUid,
          startOffset: 0,
          endOffset: Math.min(15, p308a.text.length),
          suggestedText: 'Will detach',
        },
      })
    ).data.suggestion;

    // Delete p308a via revision 2 so sDetach becomes detached
    const rev2Res = await owner.api(`/api/amendments/${draft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'del-308a',
        operations: [{ type: 'delete', provisionUid: p308a.provisionUid }],
      },
    });
    assert.equal(rev2Res.status, 201);

    // Attempting to accept detached suggestion -> 422
    const accDetached = await owner.api(
      `/api/amendments/${draft.id}/suggestions/${sDetach.id}/decision`,
      {
        method: 'POST',
        json: {
          decision: 'accept',
          expectedRevision: 2,
          decisionRationale: 'Should fail because detached',
          idempotencyKey: 'acc-detached',
        },
      }
    );
    assert.equal(accDetached.status, 422);

    // Accept s1 -> s2 becomes superseded + detached
    const accS1 = await owner.api(
      `/api/amendments/${draft.id}/suggestions/${s1.id}/decision`,
      {
        method: 'POST',
        json: {
          decision: 'accept',
          expectedRevision: 2,
          decisionRationale: 'Accept s1',
          idempotencyKey: 'acc-s1',
        },
      }
    );
    assert.equal(accS1.status, 200);
    assert.equal(accS1.data.revision.revisionNumber, 3);

    const items = await owner.api(`/api/amendments/${draft.id}/review-items`);
    const s2After = items.data.suggestions.find((s) => s.id === s2.id);
    assert.equal(s2After.decisionStatus, 'superseded');
    assert.equal(s2After.anchorStatus, 'detached');
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});

test('reviews API handles fallback context+quote re-anchoring, reopen detachment check, and live CRDT tail ops on accept', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_reviews_fallback');
  let srv;
  try {
    await runMigrations({ pool });
    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const logger = createLogger({ silent: true });
    srv = await listenWithCollab({ pool, config, logger });

    const owner = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'owner3@provincetown.test',
      displayName: 'Owner Three',
    });
    const wsRes = await owner.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Fallback Relocation Workspace' },
    });
    const workspaceId = wsRes.data.workspace.id;

    const impRes = await owner.api('/api/baselines/import', {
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
    const baselineId = impRes.data.edition.id;
    await owner.api(`/api/baselines/${baselineId}/confirm`, { method: 'POST', json: {} });

    const draftRes = await owner.api('/api/amendments', {
      method: 'POST',
      json: { workspaceId, baselineEditionId: baselineId, name: 'Fallback Draft' },
    });
    const draft = draftRes.data.draft;
    const p307 = draftRes.data.currentRevision.provisions.find(
      (p) => p.baselineAnchorKey === '3.07'
    );
    const p308a = draftRes.data.currentRevision.provisions.find(
      (p) => p.baselineAnchorKey === '3.08(1)(a)'
    );

    // Seed p307 with known multi-word phrase
    const r2 = await owner.api(`/api/amendments/${draft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'seed-p307',
        operations: [
          {
            type: 'replace',
            provisionUid: p307.provisionUid,
            text: 'Alpha harbormaster maritime authority applies during regular duty hours.',
          },
        ],
      },
    });
    assert.equal(r2.status, 201);

    const phrase = 'maritime authority applies';
    const startIdx = 'Alpha harbormaster '.length;
    const tFallback = (
      await owner.api(`/api/amendments/${draft.id}/threads`, {
        method: 'POST',
        json: {
          provisionUid: p307.provisionUid,
          startOffset: startIdx,
          endOffset: startIdx + phrase.length,
          body: 'Anchor across both-sides rewrite',
        },
      })
    ).data.thread;

    const tResolveThenDelete = (
      await owner.api(`/api/amendments/${draft.id}/threads`, {
        method: 'POST',
        json: {
          provisionUid: p308a.provisionUid,
          startOffset: 0,
          endOffset: Math.min(12, p308a.text.length),
          body: 'Will resolve before text is removed',
        },
      })
    ).data.thread;

    // Resolve tResolveThenDelete while attached
    assert.equal(
      (
        await owner.api(`/api/amendments/${draft.id}/threads/${tResolveThenDelete.id}/resolve`, {
          method: 'POST',
          json: {},
        })
      ).status,
      200
    );

    // Rev 3: rewrite BOTH before AND after phrase in p307 (triggers fallback context+quote match),
    // and delete p308a while tResolveThenDelete is resolved
    const r3 = await owner.api(`/api/amendments/${draft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 2,
        idempotencyKey: 'both-sides-edit',
        operations: [
          {
            type: 'replace',
            provisionUid: p307.provisionUid,
            text: 'Beta assistant harbormaster maritime authority applies across all municipal piers.',
          },
          {
            type: 'delete',
            provisionUid: p308a.provisionUid,
          },
        ],
      },
    });
    assert.equal(r3.status, 201);

    const itemsR3 = await owner.api(`/api/amendments/${draft.id}/review-items`);
    const relocFallback = itemsR3.data.threads.find((t) => t.id === tFallback.id);
    assert.equal(relocFallback.anchorStatus, 'reanchored');
    assert.equal(
      relocFallback.startOffset,
      'Beta assistant harbormaster '.length
    );
    assert.equal(
      relocFallback.endOffset,
      'Beta assistant harbormaster '.length + phrase.length
    );

    // Reopening tResolveThenDelete after p308a was deleted must detect detachment!
    const reopened = await owner.api(
      `/api/amendments/${draft.id}/threads/${tResolveThenDelete.id}/reopen`,
      { method: 'POST', json: {} }
    );
    assert.equal(reopened.status, 200);
    assert.equal(reopened.data.thread.threadStatus, 'open');
    assert.equal(reopened.data.thread.anchorStatus, 'detached');

    // Create a suggestion at 'municipal piers' and apply a live CRDT op earlier in p307 before accepting
    const r3Text = r3.data.currentRevision.provisions.find(
      (p) => p.provisionUid === p307.provisionUid
    ).text;
    const piersIdx = r3Text.indexOf('municipal piers');
    const sugLive = (
      await owner.api(`/api/amendments/${draft.id}/suggestions`, {
        method: 'POST',
        json: {
          provisionUid: p307.provisionUid,
          startOffset: piersIdx,
          endOffset: piersIdx + 'municipal piers'.length,
          suggestedText: 'town-owned piers',
        },
      })
    ).data.suggestion;

    // Submit uncheckpointed CRDT op inserting 'solely ' at offset 0 via HTTP /ops
    const opRes = await owner.api(`/api/amendments/${draft.id}/ops`, {
      method: 'POST',
      json: {
        ops: [
          {
            opId: 'c-tail:1',
            clientId: 'c-tail',
            lamport: 99,
            opType: 'text_insert',
            provisionUid: p307.provisionUid,
            payload: {
              id: [99, 'c-tail', 0],
              afterId: null,
              text: 'Solely: ',
            },
          },
        ],
      },
    });
    assert.equal(opRes.status, 201);

    const accLive = await owner.api(
      `/api/amendments/${draft.id}/suggestions/${sugLive.id}/decision`,
      {
        method: 'POST',
        json: {
          decision: 'accept',
          expectedRevision: 3,
          decisionRationale: 'Accept after live CRDT op shifted offset',
          idempotencyKey: 'acc-live-tail',
        },
      }
    );
    assert.equal(accLive.status, 200);
    const finalText = accLive.data.revision.provisions.find(
      (p) => p.provisionUid === p307.provisionUid
    ).text;
    assert.equal(
      finalText,
      'Solely: Beta assistant harbormaster maritime authority applies across all town-owned piers.'
    );
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});
