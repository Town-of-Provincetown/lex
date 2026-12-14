'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword } = require('../../server/lib/crypto');
const { diffWords, projectCleanText, renderAccessibleRedlineHtml } = require('../../server/lib/word-diff');
const { runMigrations } = require('../../server/db/migrate');
const { createEphemeralDb } = require('../db/test-helper');
const { getFixtureV1PdfBuffer } = require('../fixtures/post-555-cmr-3-fixture');

function listenApp(app) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve({
        server,
        baseUrl,
        close: () => {
          if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
          return new Promise((r) => server.close(() => r()));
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

test('word-diff computes deterministic Myers word-level diffs, clean projection, and accessible redline HTML', () => {
  const oldStr = 'Full-time or part-time municipal police officer exercising general police powers.';
  const newStr = 'Full-time, part-time, or intermittent municipal police officer exercising sworn police powers.';
  const tokens = diffWords(oldStr, newStr);

  assert.equal(projectCleanText(tokens), newStr);
  assert.ok(tokens.some((t) => t.type === 'delete' && t.value.includes('general')));
  assert.ok(tokens.some((t) => t.type === 'insert' && t.value.includes('sworn')));

  const html = renderAccessibleRedlineHtml(tokens);
  assert.match(html, /<del class="lex-diff-del" aria-label="Deleted:/);
  assert.match(html, /<ins class="lex-diff-ins" aria-label="Added:/);
});

test('amendments API enforces confirmation gate, stable anchors, redlines, flags, fork, restore, compare, and RBAC', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_amendments_api');
  let srv;
  try {
    await runMigrations({ pool });
    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);
    app.locals.config = loadConfig({ ...process.env, NODE_ENV: 'test', LEX_ORIGIN: srv.baseUrl });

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
    const reader = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reader@provincetown.test',
      displayName: 'Read Only Member',
    });
    const otherOwner = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'other@provincetown.test',
      displayName: 'Other Workspace Owner',
    });

    // Create primary workspace + invite editor & reader
    const ws1Res = await owner.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Provincetown POST Review' },
    });
    assert.equal(ws1Res.status, 201);
    const ws1Id = ws1Res.data.workspace.id;

    for (const [member, role] of [
      [editor, 'editor'],
      [reader, 'reader'],
    ]) {
      const inv = await owner.api(`/api/workspaces/${ws1Id}/invitations`, {
        method: 'POST',
        json: { email: member.user.email, role },
      });
      const token = inv.data.hashFragment.split('/')[1];
      const acc = await member.api('/api/invitations/accept', { method: 'POST', json: { token } });
      assert.equal(acc.status, 200);
    }

    // Create isolated second workspace for cross-workspace comparison tests
    const ws2Res = await otherOwner.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Isolated Workspace' },
    });
    const ws2Id = ws2Res.data.workspace.id;

    const v1Pdf = getFixtureV1PdfBuffer();
    const imp1 = await owner.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        regulationCode: '555 CMR 3.00',
        ruleStatus: 'proposed',
        isLatestApplicable: true,
        officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        editionDate: '2026-09-20',
        pdfBase64: v1Pdf.toString('base64'),
      },
    });
    assert.equal(imp1.status, 201);
    const baselineId = imp1.data.edition.id;

    // 1. Confirmation gate: unconfirmed baseline -> 422
    const unconfirmedDraft = await editor.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        baselineEditionId: baselineId,
        name: 'Should Fail Pre-Confirm',
      },
    });
    assert.equal(unconfirmedDraft.status, 422);

    // Confirm baseline
    const conf = await owner.api(`/api/baselines/${baselineId}/confirm`, {
      method: 'POST',
      json: { confirmationNote: 'Verified baseline' },
    });
    assert.equal(conf.status, 200);

    // Reader cannot create draft (403)
    const readerCreate = await reader.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        baselineEditionId: baselineId,
        name: 'Reader Draft',
      },
    });
    assert.equal(readerCreate.status, 403);

    // Editor creates draft A
    const createRes = await editor.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        baselineEditionId: baselineId,
        name: 'Alternative A: Maritime Clarification',
        description: 'Protects uncertified assistant harbormasters',
        idempotencyKey: 'create-alt-a-1',
      },
    });
    assert.equal(createRes.status, 201);
    const draftA = createRes.data.draft;
    const rev1 = createRes.data.currentRevision;
    assert.equal(rev1.revisionNumber, 1);

    // Idempotent repeat create
    const createDup = await editor.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        baselineEditionId: baselineId,
        name: 'Alternative A: Maritime Clarification',
        idempotencyKey: 'create-alt-a-1',
      },
    });
    assert.equal(createDup.status, 200);
    assert.equal(createDup.data.draft.id, draftA.id);

    const p307 = rev1.provisions.find((p) => p.baselineAnchorKey === '3.07');
    const p308a = rev1.provisions.find((p) => p.baselineAnchorKey === '3.08(1)(a)');
    const p308b = rev1.provisions.find((p) => p.baselineAnchorKey === '3.08(1)(b)');
    const p304h = rev1.provisions.find((p) => p.baselineAnchorKey === '3.04(1)(h)');
    assert.ok(p307 && p308a && p308b && p304h);

    // 2. Commit revision 2 with replace, insert, delete, and reorder (including combined modified + reordered!)
    const rev2Res = await editor.api(`/api/amendments/${draftA.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'edit-rev-2',
        summaryNote: 'Clarify maritime exemption and reorder 3.08(1)(b)',
        operations: [
          {
            type: 'replace',
            provisionUid: p307.provisionUid,
            text: 'Harbormasters and assistant harbormasters performing non-sworn maritime duty remain exempt under 555 CMR 3.08(1)(a).',
            rationale: 'Align harbormaster exemption language with municipal harbor duties.',
            authorityRefs: [{ citation: 'M.G.L. c. 102, § 19', note: 'Harbormaster authority' }],
          },
          {
            type: 'insert',
            afterProvisionUid: p308b.provisionUid,
            sectionNum: '3.08',
            label: '(c)',
            depth: 2,
            text: '(c) Seasonal dock attendants performing municipal mooring inspections without arrest authority.',
            rationale: 'Explicitly cover seasonal dock attendants.',
            authorityRefs: ['555 CMR 3.08(1)'],
          },
          {
            type: 'delete',
            provisionUid: p304h.provisionUid,
            rationale: 'Remove redundant seasonal officer clause.',
            authorityRefs: [],
          },
          {
            type: 'replace',
            provisionUid: p308a.provisionUid,
            label: '(a-1)',
            text: '(a-1) Non-sworn harbor traffic control, mooring fee verification, and pier advisories.',
            rationale: 'Refine and renumber maritime exclusion clause.',
          },
          {
            type: 'reorder',
            provisionUid: p308a.provisionUid,
            afterProvisionUid: p308b.provisionUid,
          },
        ],
      },
    });
    assert.equal(rev2Res.status, 201);
    const rev2 = rev2Res.data.currentRevision;
    assert.equal(rev2.revisionNumber, 2);

    const r2_307 = rev2.provisions.find((p) => p.provisionUid === p307.provisionUid);
    const r2_308a = rev2.provisions.find((p) => p.provisionUid === p308a.provisionUid);
    const r2_304h = rev2.provisions.find((p) => p.provisionUid === p304h.provisionUid);
    const r2_inserted = rev2.provisions.find((p) => p.status === 'inserted');

    assert.equal(r2_307.status, 'modified');
    assert.equal(r2_307.baselineAnchorKey, '3.07');
    assert.equal(r2_307.rationale, 'Align harbormaster exemption language with municipal harbor duties.');
    assert.equal(r2_307.authorityRefs[0].citation, 'M.G.L. c. 102, § 19');

    // Combined modified + reordered preserves status='modified' AND flags.reordered=true!
    assert.equal(r2_308a.status, 'modified');
    assert.equal(r2_308a.flags.reordered, true);
    assert.equal(r2_308a.flags.renumbered, true);

    // Cross-reference flag propagated to both citing 3.07 and cited 3.08(1)(a)
    assert.equal(r2_307.flags.referenceChanged, true);
    assert.ok(r2_307.flags.affectedRefs.some((ref) => ref.citedAnchor === '3.08(1)(a)'));
    assert.equal(r2_308a.flags.referenceChanged, true);

    // Delete preserves baseline text
    assert.equal(r2_304h.status, 'deleted');
    assert.equal(r2_304h.text, p304h.text);

    // Inserted provision has stable UUID and null baselineAnchorKey
    assert.ok(r2_inserted);
    assert.equal(r2_inserted.baselineAnchorKey, null);
    assert.equal(r2_inserted.label, '(c)');

    // Stale expectedRevision -> 409
    const staleRev = await editor.api(`/api/amendments/${draftA.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'stale-1',
        operations: [{ type: 'replace', provisionUid: p307.provisionUid, text: 'Stale' }],
      },
    });
    assert.equal(staleRev.status, 409);

    // Reader cannot commit revisions (403), but CAN read draft and revisions (200)
    const readerRev = await reader.api(`/api/amendments/${draftA.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 2,
        idempotencyKey: 'reader-edit',
        operations: [{ type: 'replace', provisionUid: p307.provisionUid, text: 'Forbidden' }],
      },
    });
    assert.equal(readerRev.status, 403);

    const readerGet = await reader.api(`/api/amendments/${draftA.id}`);
    assert.equal(readerGet.status, 200);
    assert.equal(readerGet.data.diffSummary.modified, 2);
    assert.equal(readerGet.data.diffSummary.inserted, 1);
    assert.equal(readerGet.data.diffSummary.deleted, 1);

    // 3. Fork draft from rev 2 into Alternative B
    const forkRes = await editor.api(`/api/amendments/${draftA.id}/fork`, {
      method: 'POST',
      json: {
        name: 'Alternative B: Narrower Exemption',
        revisionId: rev2.id,
      },
    });
    assert.equal(forkRes.status, 201);
    const draftB = forkRes.data.draft;
    assert.equal(draftB.forkedFromDraftId, draftA.id);
    assert.equal(draftB.forkedFromRevisionId, rev2.id);

    // Edit Alternative B independently
    const altBEdit = await editor.api(`/api/amendments/${draftB.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'alt-b-edit-1',
        operations: [
          {
            type: 'replace',
            provisionUid: p307.provisionUid,
            text: 'Harbormasters conducting maritime duty remain exempt only while unarmed.',
            rationale: 'Narrower alternative wording.',
          },
        ],
      },
    });
    assert.equal(altBEdit.status, 201);

    // 4. Non-destructive restore on Draft A back to rev 1 leaves Draft B completely untouched
    // Also insert an active revision_approval on Draft A rev 2 to verify auto-supersede on restore!
    await pool.query(
      `INSERT INTO revision_approvals (
         draft_id, revision_id, workspace_id, baseline_edition_id, revision_digest,
         approved_by, approved_by_label, approval_note, gate_summary_json, status
       ) VALUES ($1, $2, $3, $4, $5, $6, 'Owner', 'Approved rev 2', '{}'::jsonb, 'active')`,
      [draftA.id, rev2.id, ws1Id, baselineId, rev2.contentDigest, owner.user.id]
    );

    const restoreRes = await editor.api(`/api/amendments/${draftA.id}/restore`, {
      method: 'POST',
      json: {
        targetRevisionId: rev1.id,
        expectedRevision: 2,
        idempotencyKey: 'restore-a-to-1',
      },
    });
    assert.equal(restoreRes.status, 201);
    assert.equal(restoreRes.data.currentRevision.revisionNumber, 3);
    assert.equal(restoreRes.data.currentRevision.restoredFromRevisionId, rev1.id);
    assert.equal(
      restoreRes.data.currentRevision.provisions.find((p) => p.provisionUid === p307.provisionUid).text,
      p307.text
    );

    // Verify revision_approval on rev2 was superseded by rev3
    const appCheck = await pool.query(
      `SELECT status, superseded_by_revision_id FROM revision_approvals WHERE revision_id = $1`,
      [rev2.id]
    );
    assert.equal(appCheck.rows[0].status, 'superseded');
    assert.equal(appCheck.rows[0].superseded_by_revision_id, restoreRes.data.currentRevision.id);

    // Verify Draft B was untouched
    const draftBGet = await reader.api(`/api/amendments/${draftB.id}`);
    assert.equal(draftBGet.status, 200);
    assert.equal(draftBGet.data.currentRevision.revisionNumber, 2);
    assert.match(
      draftBGet.data.currentRevision.provisions.find((p) => p.provisionUid === p307.provisionUid).text,
      /while unarmed/
    );

    // 5. Compare route (/compare MUST resolve before /:draftId)
    const compareRes = await reader.api(
      `/api/amendments/compare?leftDraftId=${draftA.id}&leftRevId=${rev2.id}&rightDraftId=${draftB.id}`
    );
    assert.equal(compareRes.status, 200);
    const cmp307 = compareRes.data.provisions.find((p) => p.provisionUid === p307.provisionUid);
    assert.equal(cmp307.changeType, 'modified');
    assert.ok(cmp307.wordDiff.some((t) => t.type === 'insert' && t.value.includes('unarmed')));
    assert.match(cmp307.redlineHtml, /<ins /);

    // Cross-workspace compare rejection (403)
    const imp2 = await otherOwner.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId: ws2Id,
        regulationCode: '555 CMR 3.00',
        ruleStatus: 'proposed',
        officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        editionDate: '2026-09-20',
        pdfBase64: v1Pdf.toString('base64'),
      },
    });
    assert.equal(imp2.status, 201);
    const ws2BaselineId = imp2.data.edition.id;
    await otherOwner.api(`/api/baselines/${ws2BaselineId}/confirm`, { method: 'POST', json: {} });
    const ws2DraftRes = await otherOwner.api('/api/amendments', {
      method: 'POST',
      json: { workspaceId: ws2Id, baselineEditionId: ws2BaselineId, name: 'WS2 Draft' },
    });
    assert.equal(ws2DraftRes.status, 201);

    const crossWsCompare = await owner.api(
      `/api/amendments/compare?leftDraftId=${draftA.id}&rightDraftId=${ws2DraftRes.data.draft.id}`
    );
    assert.equal(crossWsCompare.status, 403);

    // Even if user is a member of BOTH workspaces, cross-workspace comparison must still reject 403
    const invOwnerToWs2 = await otherOwner.api(`/api/workspaces/${ws2Id}/invitations`, {
      method: 'POST',
      json: { email: owner.user.email, role: 'reader' },
    });
    await owner.api('/api/invitations/accept', {
      method: 'POST',
      json: { token: invOwnerToWs2.data.hashFragment.split('/')[1] },
    });
    const sameUserCrossWs = await owner.api(
      `/api/amendments/compare?leftDraftId=${draftA.id}&rightDraftId=${ws2DraftRes.data.draft.id}`
    );
    assert.equal(sameUserCrossWs.status, 403);

    // 6. Regression: fork preserves true verified baselineText in forked crdt_snapshot_json so CRDT provision_delete keeps baseline text
    const forkFromModifiedRes = await editor.api(`/api/amendments/${draftA.id}/fork`, {
      method: 'POST',
      json: {
        name: 'Alternative C: Fork From Modified Rev 2',
        revisionId: rev2.id,
      },
    });
    assert.equal(forkFromModifiedRes.status, 201);
    const draftC = forkFromModifiedRes.data.draft;

    const delOpRes = await editor.api(`/api/amendments/${draftC.id}/ops`, {
      method: 'POST',
      json: {
        opId: 'fork-del-test:1',
        clientId: 'fork-del-test',
        lamport: 1,
        opType: 'provision_delete',
        provisionUid: p307.provisionUid,
        payload: { rationale: 'Delete modified 3.07 via CRDT' },
      },
    });
    assert.equal(delOpRes.status, 201);

    const cpForkRes = await editor.api(`/api/amendments/${draftC.id}/checkpoint`, {
      method: 'POST',
      json: { summaryNote: 'Checkpoint after CRDT delete on fork' },
    });
    assert.equal(cpForkRes.status, 201);
    const del307OnFork = cpForkRes.data.revision.provisions.find(
      (p) => p.provisionUid === p307.provisionUid
    );
    assert.equal(del307OnFork.status, 'deleted');
    assert.equal(del307OnFork.text, p307.text);

    // 7. Regression: compareDrafts does not falsely mark trailing unchanged provisions as reordered after insert/delete
    const insertOnlyDraftRes = await editor.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        baselineEditionId: baselineId,
        name: 'Insert Only Draft',
      },
    });
    assert.equal(insertOnlyDraftRes.status, 201);
    const insertOnlyDraft = insertOnlyDraftRes.data.draft;
    const firstProv = insertOnlyDraftRes.data.currentRevision.provisions[0];
    const lastProv =
      insertOnlyDraftRes.data.currentRevision.provisions[
        insertOnlyDraftRes.data.currentRevision.provisions.length - 1
      ];

    const insEditRes = await editor.api(`/api/amendments/${insertOnlyDraft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'insert-only-rev-2',
        operations: [
          {
            type: 'insert',
            afterProvisionUid: firstProv.provisionUid,
            sectionNum: '3.01',
            label: '(0)',
            depth: 1,
            text: '(0) Preliminary scope note.',
            rationale: 'Add preliminary note near top.',
          },
        ],
      },
    });
    assert.equal(insEditRes.status, 201);

    const compareInsertOnly = await reader.api(
      `/api/amendments/compare?baselineId=${baselineId}&rightDraftId=${insertOnlyDraft.id}`
    );
    assert.equal(compareInsertOnly.status, 200);
    assert.equal(compareInsertOnly.data.summary.inserted, 1);
    assert.equal(compareInsertOnly.data.summary.reordered, 0);
    const trailingInCompare = compareInsertOnly.data.provisions.find(
      (p) => p.provisionUid === lastProv.provisionUid
    );
    assert.equal(trailingInCompare.changeType, 'unchanged');
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});
