'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Writable } = require('node:stream');
const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger, REDACTED } = require('../../server/lib/logger');
const { hashPassword, sha256 } = require('../../server/lib/crypto');
const { runMigrations } = require('../../server/db/migrate');
const { seedDatabase } = require('../../server/seed/seed');
const workspaceService = require('../../server/services/workspace-service');
const { createEphemeralDb } = require('../db/test-helper');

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
  const password = 'StrongReviewPassword123!';
  const passwordHash = await hashPassword(password);
  const userRes = await pool.query(
    `INSERT INTO users (is_structure_staff, email, display_name, password_hash, status)
     VALUES (true, $1, $2, $3, 'active')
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
  const setCookie = loginRes.headers.get('set-cookie');
  const cookie = setCookie.split(';')[0];
  const body = await loginRes.json();
  return {
    user: body.user,
    cookie,
    csrfToken: body.csrfToken,
    async api(path, { method = 'GET', json, includeCsrf = true } = {}) {
      const headers = { cookie };
      if (json !== undefined) headers['content-type'] = 'application/json';
      if (includeCsrf && method !== 'GET') headers['x-csrf-token'] = body.csrfToken;
      const res = await fetch(`${baseUrl}${path}`, {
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

test('logger redacts M3 publication secrets and private review/certification notes', () => {
  const lines = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  const logger = createLogger({ stream: sink, errStream: sink });
  logger.info('m3_sensitive', {
    privateKey: '-----BEGIN RSA PRIVATE KEY-----',
    github_app_private_key: 'pem-secret',
    githubToken: 'ghs_secret',
    lex_github_token: 'ghp_secret',
    installationToken: 'inst_secret',
    decision_note: 'Private reviewer return reason',
    certificationNote: 'Private certifier note',
    proposedNote: 'Public editorial note',
  });
  const parsed = JSON.parse(lines[0]);
  for (const key of [
    'privateKey',
    'github_app_private_key',
    'githubToken',
    'lex_github_token',
    'installationToken',
    'decision_note',
    'certificationNote',
  ]) {
    assert.equal(parsed[key], REDACTED, `Expected ${key} to be redacted`);
  }
  assert.equal(parsed.proposedNote, 'Public editorial note');
});

test('scoped capabilities & release_policy collection overrides work end-to-end', () => {
  const membership = {
    role: 'editor',
    capabilities: {
      collections: {
        g: { submit: false },
        z: { approval: true, certify_amendment: true },
      },
    },
  };
  assert.equal(workspaceService.hasCapability(membership, 'submit'), true);
  assert.equal(workspaceService.hasCapability(membership, 'submit', 'p'), true);
  assert.equal(workspaceService.hasCapability(membership, 'submit', 'g'), false);
  assert.equal(workspaceService.hasCapability(membership, 'approval', 'g'), false);
  assert.equal(workspaceService.hasCapability(membership, 'approval', 'z'), true);
  assert.equal(workspaceService.hasCapability(membership, 'certify_amendment', 'z'), true);

  const policy = workspaceService.validateReleasePolicy({
    allowSelfApproval: false,
    requireSeparatePublisher: true,
    requireSeparateAmendmentCertifier: true,
    collections: {
      g: {
        allowSelfApproval: false,
        requireSeparateAmendmentCertifier: false,
        submitRoles: ['editor', 'owner'],
        approveRoles: ['reviewer', 'owner'],
      },
    },
  });
  const colG = workspaceService.resolveCollectionPolicy(policy, 'g');
  assert.equal(colG.allowSelfApproval, false);
  assert.equal(colG.requireSeparatePublisher, true);
  assert.equal(colG.requireSeparateAmendmentCertifier, false);
  assert.deepEqual(colG.submitRoles, ['editor', 'owner']);
  assert.deepEqual(colG.approveRoles, ['reviewer', 'owner']);

  const colP = workspaceService.resolveCollectionPolicy(policy, 'p');
  assert.equal(colP.requireSeparateAmendmentCertifier, true);
  assert.equal(colP.submitRoles, null);

  assert.throws(
    () => workspaceService.validateCapabilitiesOverride({ collections: { bad: { submit: true } } }),
    (err) => err.status === 400
  );
  assert.throws(
    () => workspaceService.validateCapabilitiesOverride({ unknown_cap: true }),
    (err) => err.status === 400
  );
});

test('submissions review queue (#15): permissions, comparison, self-approval, concurrent race, invalidation, and reversals', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_submissions_api');
  let srv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool });

    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);
    app.locals.config = loadConfig({ ...process.env, NODE_ENV: 'test', LEX_ORIGIN: srv.baseUrl });

    const owner = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'owner@provincetown.test',
      displayName: 'Town Clerk Owner',
    });
    const editor = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'editor@provincetown.test',
      displayName: 'Alex Editor',
    });
    const reviewer1 = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reviewer1@provincetown.test',
      displayName: 'Morgan Reviewer',
    });
    const reviewer2 = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reviewer2@provincetown.test',
      displayName: 'Pat Reviewer',
    });
    const reader = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reader@provincetown.test',
      displayName: 'Sam Reader',
    });
    const outsider = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'outsider@provincetown.test',
      displayName: 'Outsider',
    });

    // Create team workspace & invite staff
    const wsRes = await owner.api('/api/workspaces', {
      method: 'POST',
      json: {
        name: 'Town Clerk Structure Queue',
        releasePolicy: {
          allowSelfApproval: false,
          requireSeparatePublisher: true,
          requireSeparateAmendmentCertifier: true,
          collections: {
            g: {
              allowSelfApproval: false,
              submitRoles: ['editor', 'owner'],
              approveRoles: ['reviewer', 'owner'],
            },
          },
        },
      },
    });
    assert.equal(wsRes.status, 201);
    const workspaceId = wsRes.data.workspace.id;

    for (const [u, role] of [
      [editor, 'editor'],
      [reviewer1, 'reviewer'],
      [reviewer2, 'reviewer'],
      [reader, 'reader'],
    ]) {
      const inv = await owner.api(`/api/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        json: { invitedEmail: u.user.email, role },
      });
      assert.equal(inv.status, 201);
      const token = inv.data.hashFragment.split('/')[1];
      const acc = await u.api('/api/invitations/accept', { method: 'POST', json: { token } });
      assert.equal(acc.status, 200);
    }

    // Fetch g/4-2-1 8 motion blocks
    const g421 = await pool.query(
      `SELECT block_id FROM provisions
       WHERE source_edition_id = 'g:2026-10-05' AND owner_num = '4-2-1' AND provision_num IS NULL AND kind = ''
       ORDER BY stream_index ASC`
    );
    assert.equal(g421.rowCount, 8);
    const motionIds = g421.rows.map((r) => r.block_id);
    const olGroup = {
      type: 'ol',
      children: motionIds,
      parent: '4-2-1',
      citation: 'parent',
      numbering: 'preserve',
    };
    const visualGroup = {
      type: 'group',
      children: motionIds.slice(0, 3),
      parent: null,
      citation: 'individual',
      numbering: 'preserve',
    };

    // Personal draft cannot be submitted
    const personalDoc = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'personal',
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        title: 'Personal Draft',
        initialGroups: [olGroup],
      },
    });
    assert.equal(personalDoc.status, 201);
    const submitPersonal = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: personalDoc.data.document.id, proposedNote: 'Should fail' },
    });
    assert.equal(submitPersonal.status, 422);

    // Create workspace draft for § 4-2-1
    const docRes = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId,
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        primaryProvisionId: '4-2-1',
        title: 'General By-Laws 4-2-1 Motions',
        initialGroups: [olGroup],
        note: 'Initial motions list',
      },
    });
    assert.equal(docRes.status, 201);
    const docId = docRes.data.document.id;

    // Reader cannot submit (403); outsider cannot submit (403); empty note rejected (422)
    const readerSubmit = await reader.api('/api/submissions', {
      method: 'POST',
      json: { documentId: docId, proposedNote: 'Reader submit' },
    });
    assert.equal(readerSubmit.status, 403);

    const outsiderSubmit = await outsider.api('/api/submissions', {
      method: 'POST',
      json: { documentId: docId, proposedNote: 'Outsider submit' },
    });
    assert.equal(outsiderSubmit.status, 403);

    const emptyNoteSubmit = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: docId, proposedNote: '   ' },
    });
    assert.equal(emptyNoteSubmit.status, 422);

    // Editor submits for review (with idempotency key)
    const sub1 = await editor.api('/api/submissions', {
      method: 'POST',
      json: {
        documentId: docId,
        proposedNote: 'Group 8 precedence motions under § 4-2-1',
        idempotencyKey: 'sub-421-v1',
      },
    });
    assert.equal(sub1.status, 201);
    const sub1Id = sub1.data.submission.id;
    assert.equal(sub1.data.submission.status, 'pending_review');
    assert.equal(sub1.data.comparison.length, 1);
    assert.equal(sub1.data.comparison[0].sectionLabel, '§ 4-2-1');
    assert.equal(sub1.data.comparison[0].provisions.length, 8);
    assert.equal(sub1.data.comparison[0].provisions[0].beforeState, 'Source block');
    assert.equal(sub1.data.comparison[0].provisions[0].afterState, 'Ordered list · § 4-2-1');

    // Idempotent retry returns 200 with same submission
    const sub1Dup = await editor.api('/api/submissions', {
      method: 'POST',
      json: {
        documentId: docId,
        proposedNote: 'Group 8 precedence motions under § 4-2-1',
        idempotencyKey: 'sub-421-v1',
      },
    });
    assert.equal(sub1Dup.status, 200);
    assert.equal(sub1Dup.data.submission.id, sub1Id);

    // Outsider cannot read submission (403)
    const outsiderRead = await outsider.api(`/api/submissions/${sub1Id}`);
    assert.equal(outsiderRead.status, 403);

    // Saving/submitting alone leaves public source_editions.published_head_sha unchanged (null)
    const seCheck1 = await pool.query(`SELECT published_head_sha FROM source_editions WHERE id = 'g:2026-10-05'`);
    assert.equal(seCheck1.rows[0].published_head_sha, null);

    // Editor cannot approve own submission (lacks approval cap + self-approval blocked)
    const editorApprove = await editor.api(`/api/submissions/${sub1Id}/approve`, {
      method: 'POST',
      json: { expectedDigest: sub1.data.submission.submissionDigest },
    });
    assert.equal(editorApprove.status, 403);

    // Reviewer1 returns submission with private decision_note
    const retRes = await reviewer1.api(`/api/submissions/${sub1Id}/return`, {
      method: 'POST',
      json: { decisionNote: 'Please also explain why item 8 stays unnumbered in the note.' },
    });
    assert.equal(retRes.status, 200);
    assert.equal(retRes.data.submission.status, 'returned');
    assert.equal(
      retRes.data.submission.decisionNote,
      'Please also explain why item 8 stays unnumbered in the note.'
    );

    // Editorial events must NOT leak private decision_note
    const evAudit = await pool.query(
      `SELECT metadata FROM editorial_events WHERE target_id = $1 AND event_category = 'submission'`,
      [sub1Id]
    );
    for (const row of evAudit.rows) {
      assert.ok(!JSON.stringify(row.metadata).includes('item 8 stays unnumbered'));
    }

    // Editor resubmits with updated note -> creates sub2
    const sub2 = await editor.api('/api/submissions', {
      method: 'POST',
      json: {
        documentId: docId,
        proposedNote: 'Group 8 precedence motions under § 4-2-1 keeping source numbering',
      },
    });
    assert.equal(sub2.status, 201);
    const sub2Id = sub2.data.submission.id;

    // Resubmitting with a different note while sub2 is pending_review auto-supersedes sub2!
    const sub3 = await editor.api('/api/submissions', {
      method: 'POST',
      json: {
        documentId: docId,
        proposedNote: 'Group 8 precedence motions under § 4-2-1 (clarified scope)',
      },
    });
    assert.equal(sub3.status, 201);
    const sub3Id = sub3.data.submission.id;

    const sub2After = await editor.api(`/api/submissions/${sub2Id}`);
    assert.equal(sub2After.data.submission.status, 'superseded');
    assert.equal(sub2After.data.submission.invalidationReason, 'resubmitted_or_note_changed');

    // Test self-approval guard even when editor is granted temporary approval capability on 'g'
    await owner.api(`/api/workspaces/${workspaceId}/members/${editor.user.id}`, {
      method: 'PATCH',
      json: { capabilities: { collections: { g: { approval: true } } } },
    });
    // Also policy approveRoles currently has ['reviewer', 'owner']; even if editor had approval cap, role allowlist or self-approval blocks
    const selfAppRes = await editor.api(`/api/submissions/${sub3Id}/approve`, {
      method: 'POST',
      json: { expectedDigest: sub3.data.submission.submissionDigest },
    });
    assert.equal(selfAppRes.status, 403);
    // Revert editor override
    await owner.api(`/api/workspaces/${workspaceId}/members/${editor.user.id}`, {
      method: 'PATCH',
      json: { capabilities: {} },
    });

    // Digest mismatch on approve -> 409
    const badDigestApprove = await reviewer1.api(`/api/submissions/${sub3Id}/approve`, {
      method: 'POST',
      json: { expectedDigest: '0'.repeat(64) },
    });
    assert.equal(badDigestApprove.status, 409);

    // Simultaneous approval race: reviewer1 and reviewer2 approve sub3 concurrently -> one 200, one 409
    const [race1, race2] = await Promise.all([
      reviewer1.api(`/api/submissions/${sub3Id}/approve`, {
        method: 'POST',
        json: { expectedDigest: sub3.data.submission.submissionDigest },
      }),
      reviewer2.api(`/api/submissions/${sub3Id}/approve`, {
        method: 'POST',
        json: { expectedDigest: sub3.data.submission.submissionDigest },
      }),
    ]);
    const raceStatuses = [race1.status, race2.status].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [200, 409]);

    // Approving alone leaves public source_editions unchanged
    const seCheck2 = await pool.query(`SELECT published_head_sha FROM source_editions WHERE id = 'g:2026-10-05'`);
    assert.equal(seCheck2.rows[0].published_head_sha, null);

    // Editing the draft invalidates the approved submission (invalidation_reason = 'draft_changed')
    const editRes = await editor.api(`/api/documents/${docId}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'edit-invalidates-sub3',
        sourceEditionId: 'g:2026-10-05',
        basePublicRevisionSha: null,
        overlayGroups: [visualGroup],
        note: 'Changed to 3-block visual group',
      },
    });
    assert.equal(editRes.status, 201);

    const sub3AfterEdit = await editor.api(`/api/submissions/${sub3Id}`);
    assert.equal(sub3AfterEdit.data.submission.status, 'invalidated');
    assert.equal(sub3AfterEdit.data.submission.invalidationReason, 'draft_changed');

    // Restoring draft revision also invalidates any active submission
    const sub4 = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: docId, proposedNote: 'Submit 3-block visual group' },
    });
    assert.equal(sub4.status, 201);
    const rev1Id = docRes.data.currentRevision.id;
    const restoreRes = await editor.api(`/api/documents/${docId}/restore`, {
      method: 'POST',
      json: {
        targetRevisionId: rev1Id,
        expectedRevision: 2,
        idempotencyKey: 'restore-invalidates-sub4',
      },
    });
    assert.equal(restoreRes.status, 201);
    const sub4AfterRestore = await editor.api(`/api/submissions/${sub4.data.submission.id}`);
    assert.equal(sub4AfterRestore.data.submission.status, 'invalidated');
    assert.equal(sub4AfterRestore.data.submission.invalidationReason, 'draft_changed');

    // Revoking reviewer1's role to 'reader' immediately blocks review/approval
    await owner.api(`/api/workspaces/${workspaceId}/members/${reviewer1.user.id}`, {
      method: 'PATCH',
      json: { role: 'reader' },
    });
    const sub5 = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: docId, proposedNote: 'Resubmit after restore' },
    });
    assert.equal(sub5.status, 201);
    const revokedApprove = await reviewer1.api(`/api/submissions/${sub5.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: sub5.data.submission.submissionDigest },
    });
    assert.equal(revokedApprove.status, 403);

    // Reviewed reversals (#15 / #18): seed 2 published_editorial events (revA -> revB where revB already reverses revA, and revC active)
    const revA = sha256('pub-event-a');
    const revB = sha256('pub-event-b');
    const revC = sha256('pub-event-c');
    await pool.query(
      `INSERT INTO editorial_events (event_category, source_edition_id, actor_label, action, target_type, target_id, metadata, revision_sha, created_at)
       VALUES
         ('published_editorial', 'g:2026-10-05', 'clerk', 'published_revision', 'source_edition', 'g:2026-10-05', $1::jsonb, $2, now() - interval '3 minutes'),
         ('published_editorial', 'g:2026-10-05', 'clerk', 'published_revision', 'source_edition', 'g:2026-10-05', $3::jsonb, $4, now() - interval '2 minutes'),
         ('published_editorial', 'g:2026-10-05', 'clerk', 'published_revision', 'source_edition', 'g:2026-10-05', $5::jsonb, $6, now() - interval '1 minute')`,
      [
        JSON.stringify({ base: null, remove: [], add: [olGroup], restore: null, note: 'Event A' }),
        revA,
        JSON.stringify({ base: revA, remove: [olGroup], add: [], restore: revA, note: 'Reversal B of A' }),
        revB,
        JSON.stringify({ base: revB, remove: [], add: [visualGroup], restore: null, note: 'Event C' }),
        revC,
      ]
    );
    await pool.query(`UPDATE source_editions SET published_head_sha = $1 WHERE id = 'g:2026-10-05'`, [revC]);

    // Stale expectedBaseSha -> 409
    const staleRev = await editor.api('/api/submissions/reverse', {
      method: 'POST',
      json: {
        workspaceId,
        collectionCode: 'g',
        targetRevisionSha: revC,
        expectedBaseSha: revB,
        proposedNote: 'Stale base reversal',
      },
    });
    assert.equal(staleRev.status, 409);

    // Already-reversed revA -> 409
    const alreadyRev = await editor.api('/api/submissions/reverse', {
      method: 'POST',
      json: {
        workspaceId,
        collectionCode: 'g',
        targetRevisionSha: revA,
        expectedBaseSha: revC,
        proposedNote: 'Already reversed',
      },
    });
    assert.equal(alreadyRev.status, 409);

    // Overlapping/conflicting event: add revD that modifies visualGroup -> reversing revC fails with 409
    const revD = sha256('pub-event-d');
    await pool.query(
      `INSERT INTO editorial_events (event_category, source_edition_id, actor_label, action, target_type, target_id, metadata, revision_sha, created_at)
       VALUES ('published_editorial', 'g:2026-10-05', 'clerk', 'published_revision', 'source_edition', 'g:2026-10-05', $1::jsonb, $2, now())`,
      [
        JSON.stringify({
          base: revC,
          remove: [visualGroup],
          add: [{ type: 'blockquote', children: motionIds.slice(0, 2), parent: null, citation: 'individual', numbering: 'preserve' }],
          restore: null,
          note: 'Event D overlaps C',
        }),
        revD,
      ]
    );
    await pool.query(`UPDATE source_editions SET published_head_sha = $1 WHERE id = 'g:2026-10-05'`, [revD]);

    const overlapRev = await editor.api('/api/submissions/reverse', {
      method: 'POST',
      json: {
        workspaceId,
        collectionCode: 'g',
        targetRevisionSha: revC,
        expectedBaseSha: revD,
        proposedNote: 'Should conflict because D modified C',
      },
    });
    assert.equal(overlapRev.status, 409);

    // Valid reversal of revD succeeds and creates pending_review submission + linked document
    const validRev = await editor.api('/api/submissions/reverse', {
      method: 'POST',
      json: {
        workspaceId,
        collectionCode: 'g',
        targetRevisionSha: revD,
        expectedBaseSha: revD,
        proposedNote: 'Restore 3-block visual group prior to D',
      },
    });
    assert.equal(validRev.status, 201);
    assert.equal(validRev.data.submission.status, 'pending_review');
    assert.equal(validRev.data.submission.restoreTargetSha, revD);
    assert.ok(validRev.data.submission.documentId);

    // Reviewer2 can approve valid reversal
    const approveRev = await reviewer2.api(`/api/submissions/${validRev.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: validRev.data.submission.submissionDigest },
    });
    assert.equal(approveRev.status, 200);
    assert.equal(approveRev.data.submission.status, 'approved');

    // Concurrent duplicate idempotencyKeys on POST /api/submissions/reverse return [200, 201] (never 500)
    const revE = sha256('pub-event-e');
    await pool.query(
      `INSERT INTO editorial_events (event_category, source_edition_id, actor_label, action, target_type, target_id, metadata, revision_sha, created_at)
       VALUES ('published_editorial', 'g:2026-10-05', 'clerk', 'published_revision', 'source_edition', 'g:2026-10-05', $1::jsonb, $2, now() + interval '1 second')`,
      [
        JSON.stringify({ base: revD, remove: [ { type: 'blockquote', children: motionIds.slice(0, 2), parent: null, citation: 'individual', numbering: 'preserve' } ], add: [olGroup], restore: null, note: 'Event E' }),
        revE,
      ]
    );
    await pool.query(`UPDATE source_editions SET published_head_sha = $1 WHERE id = 'g:2026-10-05'`, [revE]);

    const [concRev1, concRev2] = await Promise.all([
      editor.api('/api/submissions/reverse', {
        method: 'POST',
        json: {
          workspaceId,
          collectionCode: 'g',
          targetRevisionSha: revE,
          expectedBaseSha: revE,
          proposedNote: 'Concurrent idempotent reversal',
          idempotencyKey: 'conc-rev-key-1',
        },
      }),
      editor.api('/api/submissions/reverse', {
        method: 'POST',
        json: {
          workspaceId,
          collectionCode: 'g',
          targetRevisionSha: revE,
          expectedBaseSha: revE,
          proposedNote: 'Concurrent idempotent reversal',
          idempotencyKey: 'conc-rev-key-1',
        },
      }),
    ]);
    assert.deepEqual([concRev1.status, concRev2.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(concRev1.data.submission.id, concRev2.data.submission.id);

    // Collection-scoped structural_editing=false blocks POST /api/documents with 403
    await owner.api(`/api/workspaces/${workspaceId}/members/${editor.user.id}`, {
      method: 'PATCH',
      json: { capabilities: { collections: { p: { structural_editing: false } } } },
    });
    const blockedCreateDoc = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId,
        collectionCode: 'p',
        sourceEditionId: 'p:2026-11-09',
        title: 'Blocked Collection Doc',
        initialGroups: [],
      },
    });
    assert.equal(blockedCreateDoc.status, 403);
    await owner.api(`/api/workspaces/${workspaceId}/members/${editor.user.id}`, {
      method: 'PATCH',
      json: { capabilities: {} },
    });

    // Empty / @ displayName never leaks user.email into submitted_by_label or decided_by_label
    const noNameEditor = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'secret-editor-email@provincetown.test',
      displayName: '',
    });
    const emailNameReviewer = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'secret-reviewer-email@provincetown.test',
      displayName: 'secret-reviewer-email@provincetown.test',
    });
    for (const [u, role] of [[noNameEditor, 'editor'], [emailNameReviewer, 'reviewer']]) {
      const inv = await owner.api(`/api/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        json: { invitedEmail: u.user.email, role },
      });
      assert.equal(inv.status, 201);
      await u.api('/api/invitations/accept', {
        method: 'POST',
        json: { token: inv.data.hashFragment.split('/')[1] },
      });
    }
    const nnDoc = await noNameEditor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId,
        collectionCode: 'h',
        sourceEditionId: 'h:2022-05-09',
        title: 'NoName Harbor Doc',
        initialGroups: [{ type: 'p', children: ['p4-b1'] }],
      },
    });
    assert.equal(nnDoc.status, 201);
    const nnSub = await noNameEditor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: nnDoc.data.document.id, proposedNote: 'No email leak on submit' },
    });
    assert.equal(nnSub.status, 201);
    assert.equal(nnSub.data.submission.submittedByLabel, 'Town Staff');
    assert.ok(!nnSub.data.submission.submittedByLabel.includes('@'));

    const nnApprove = await emailNameReviewer.api(`/api/submissions/${nnSub.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: nnSub.data.submission.submissionDigest },
    });
    assert.equal(nnApprove.status, 200);
    assert.equal(nnApprove.data.submission.decidedByLabel, 'Town Staff');
    assert.ok(!nnApprove.data.submission.decidedByLabel.includes('@'));

    // Superseded edition rejection (409) on submitForReview, approveSubmission, and submitReversal
    const zDoc = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId,
        collectionCode: 'z',
        sourceEditionId: 'z:2026-06-30',
        title: 'Zoning Superseded Test',
        initialGroups: [{ type: 'p', children: ['p5-b1'] }],
      },
    });
    assert.equal(zDoc.status, 201);
    const zSub = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: zDoc.data.document.id, proposedNote: 'Valid before superseded' },
    });
    assert.equal(zSub.status, 201);

    await pool.query(`UPDATE public_editions SET edition_status = 'superseded' WHERE id = 'z:2026-06-30'`);
    await pool.query(`UPDATE source_editions SET is_current_public = false WHERE id = 'z:2026-06-30'`);

    const supApprove = await reviewer2.api(`/api/submissions/${zSub.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: zSub.data.submission.submissionDigest },
    });
    assert.equal(supApprove.status, 409);

    const supSubmit = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: zDoc.data.document.id, proposedNote: 'Submit on superseded edition' },
    });
    assert.equal(supSubmit.status, 409);

    const supReverse = await editor.api('/api/submissions/reverse', {
      method: 'POST',
      json: {
        workspaceId,
        collectionCode: 'z',
        targetRevisionSha: sha256('anything'),
        expectedBaseSha: null,
        proposedNote: 'Reverse on superseded edition',
      },
    });
    assert.equal(supReverse.status, 409);
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});
