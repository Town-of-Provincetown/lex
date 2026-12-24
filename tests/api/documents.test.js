'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword, canonicalDigest } = require('../../server/lib/crypto');
const { runMigrations } = require('../../server/db/migrate');
const { seedDatabase } = require('../../server/seed/seed');
const {
  validateOverlayGroups,
  validateOverlayGroupsAgainstCatalog,
} = require('../../server/lib/structure-validator');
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

async function createUserAndSignIn({ pool, baseUrl, email, displayName, isPlatformAdmin = false }) {
  const password = 'CorrectHorseBatteryStaple123!';
  const passwordHash = await hashPassword(password);
  const userRes = await pool.query(
    `INSERT INTO users (is_structure_staff, email, display_name, password_hash, is_platform_admin, status)
     VALUES (true, $1, $2, $3, $4, 'active')
     RETURNING id, email, display_name`,
    [email, displayName, passwordHash, isPlatformAdmin]
  );
  const user = userRes.rows[0];
  await pool.query(
    `INSERT INTO auth_identities (user_id, provider, provider_subject, verified_email)
     VALUES ($1, 'local', $2, $3)`,
    [user.id, user.id, user.email]
  );

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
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

test('structure-validator enforces exact parity with prototype groups.js & shared.js', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_struct');
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool });

    // 1. Valid 'ol' under g:2026-10-05 § 4-2-1
    const g421 = await pool.query(
      `SELECT block_id, provision_num, owner_num, kind, page_num, stream_index
       FROM provisions
       WHERE source_edition_id = 'g:2026-10-05' AND owner_num = '4-2-1' AND provision_num IS NULL AND kind = ''
       ORDER BY stream_index ASC`
    );
    assert.equal(g421.rowCount, 8);
    const olChildren = g421.rows.map((r) => r.block_id);

    const validOl = await validateOverlayGroups({
      pool,
      sourceEditionId: 'g:2026-10-05',
      overlayGroups: [
        {
          id: 'grp-ol-1',
          type: 'ol',
          children: olChildren,
          parent: '4-2-1',
          citation: 'parent',
          numbering: 'preserve',
        },
      ],
    });
    assert.equal(validOl.length, 1);
    assert.equal(validOl[0].parent, '4-2-1');
    assert.equal(validOl[0].citation, 'parent');

    // 2. Valid single-block types (h3, p, aside) + blockquote + group (non-list normalizes omitted parent)
    const block411 = await pool.query(
      `SELECT block_id, stream_index FROM provisions WHERE source_edition_id = 'g:2026-10-05' AND block_id = '4-1-1'`
    );
    const sIdx = block411.rows[0].stream_index;
    const seq = await pool.query(
      `SELECT block_id, owner_num, kind, page_num, stream_index
       FROM provisions
       WHERE source_edition_id = 'g:2026-10-05' AND stream_index BETWEEN $1 AND $2
       ORDER BY stream_index ASC`,
      [sIdx, sIdx + 10]
    );

    const validMixed = await validateOverlayGroups({
      pool,
      sourceEditionId: 'g:2026-10-05',
      overlayGroups: [
        { type: 'h3', children: [seq.rows[0].block_id] },
        { type: 'group', children: [seq.rows[1].block_id, seq.rows[2].block_id] },
        { type: 'p', children: [seq.rows[3].block_id], parent: null, citation: 'individual', numbering: 'preserve' },
        { type: 'aside', children: [seq.rows[4].block_id] },
      ],
    });
    assert.equal(validMixed.length, 4);
    assert.equal(validMixed[0].parent, null);
    assert.equal(validMixed[0].citation, 'individual');
    assert.equal(validMixed[0].numbering, 'preserve');

    // Valid blockquote within same passage/owner_num
    const validBq = await validateOverlayGroups({
      pool,
      sourceEditionId: 'g:2026-10-05',
      overlayGroups: [
        { type: 'blockquote', children: olChildren.slice(0, 2) },
      ],
    });
    assert.equal(validBq[0].type, 'blockquote');

    // 3. Invalid cases -> 422
    const invalidCases = [
      // Unknown type
      [{ type: 'section', children: olChildren.slice(0, 2) }],
      // Single-block type with 2 children
      [{ type: 'h3', children: olChildren.slice(0, 2) }],
      // Multi-block type with 1 child
      [{ type: 'group', children: [olChildren[0]] }],
      // Unresolved block ID
      [{ type: 'p', children: ['nonexistent-block-999'] }],
      // Overlapping children across two groups
      [
        { type: 'group', children: olChildren.slice(0, 2) },
        { type: 'group', children: olChildren.slice(1, 3) },
      ],
      // Non-contiguous blocks (gap in stream_index)
      [{ type: 'group', children: [olChildren[0], olChildren[2]] }],
      // ol with wrong parent
      [{ type: 'ol', children: olChildren.slice(0, 2), parent: '4-2-2', citation: 'parent' }],
      // ol with wrong citation
      [{ type: 'ol', children: olChildren.slice(0, 2), parent: '4-2-1', citation: 'individual' }],
      // ol including parent numbered block
      [{ type: 'ol', children: ['4-2-1', olChildren[0]], parent: '4-2-1', citation: 'parent' }],
      // non-list group with non-null parent
      [{ type: 'group', children: olChildren.slice(0, 2), parent: '4-2-1', citation: 'individual' }],
      // non-list group with citation: 'parent'
      [{ type: 'group', children: olChildren.slice(0, 2), parent: null, citation: 'parent' }],
      // invalid numbering
      [{ type: 'group', children: olChildren.slice(0, 2), numbering: 'renumber' }],
    ];

    for (const groups of invalidCases) {
      await assert.rejects(
        () => validateOverlayGroups({ pool, sourceEditionId: 'g:2026-10-05', overlayGroups: groups }),
        (err) => err.status === 422
      );
    }

    // 4. Ambiguous parent rejection & blockquote cross-owner rejection
    const catalogMap = new Map([
      ['amb-parent', { block_id: 'amb-parent', provision_num: '99-1', owner_num: '99-1', kind: '', page_num: 10, stream_index: 0 }],
      ['amb-c1', { block_id: 'amb-c1', provision_num: null, owner_num: '99-1', kind: '', page_num: 10, stream_index: 1 }],
      ['amb-c2', { block_id: 'amb-c2', provision_num: null, owner_num: '99-1', kind: '', page_num: 10, stream_index: 2 }],
      ['other-b', { block_id: 'other-b', provision_num: null, owner_num: '99-2', kind: '', page_num: 10, stream_index: 3 }],
    ]);
    assert.throws(
      () =>
        validateOverlayGroupsAgainstCatalog(
          [{ type: 'ul', children: ['amb-c1', 'amb-c2'], parent: '99-1', citation: 'parent' }],
          catalogMap,
          new Set(['99-1']),
          'g'
        ),
      (err) => err.status === 422
    );
    assert.throws(
      () =>
        validateOverlayGroupsAgainstCatalog(
          [{ type: 'blockquote', children: ['amb-c2', 'other-b'] }],
          catalogMap,
          new Set(),
          'g'
        ),
      (err) => err.status === 422
    );
  } finally {
    await cleanup();
  }
});

test('documents API: personal isolation, workspace RBAC, idempotency, concurrent 409 race, restore, and preferences', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_docs_api');
  let srv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool });

    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);

    // Fix config origin to match srv.baseUrl for login
    app.locals.config = loadConfig({ ...process.env, NODE_ENV: 'test', LEX_ORIGIN: srv.baseUrl });

    const alice = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'alice@provincetown.example',
      displayName: 'Alice Editor',
    });
    const bob = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'bob@provincetown.example',
      displayName: 'Bob Admin',
    });
    const carol = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'carol@provincetown.example',
      displayName: 'Carol Reader',
    });

    // A personal workspace (even one with owner permissions) is not a staff grant.
    assert.equal((await fetch(srv.baseUrl+'/api/structure.js')).status, 401);
    const moduleResponse = await alice.api('/api/structure.js');
    assert.equal(moduleResponse.status, 200);
    assert.match(moduleResponse.headers.get('cache-control'), /no-store/);
    assert.match(moduleResponse.data, /export function structure/);
    await pool.query('UPDATE users SET is_structure_staff=false WHERE id=$1', [carol.user.id]);
    assert.equal((await carol.api('/api/structure.js')).status, 403);
    for (const path of ['/api/documents', '/api/documents/1/revisions', '/api/documents/1/restore',
      '/api/imports/preview', '/api/imports/commit', '/api/submissions', '/api/submissions/reverse']) {
      assert.equal((await carol.api(path, {method:'POST',json:{}})).status, 403, path);
    }
    await pool.query('UPDATE users SET is_structure_staff=true WHERE id=$1', [carol.user.id]);
    assert.equal((await carol.api('/api/structure.js')).status, 200);

    // Unauthenticated & missing CSRF checks
    const anonRes = await fetch(`${srv.baseUrl}/api/documents`);
    assert.equal(anonRes.status, 401);
    const noCsrfRes = await alice.api('/api/documents', {
      method: 'POST',
      includeCsrf: false,
      json: {
        scopeType: 'personal',
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        title: 'No CSRF',
      },
    });
    assert.equal(noCsrfRes.status, 403);

    // Fetch valid g:2026-10-05 blocks for 4-2-1
    const g421 = await pool.query(
      `SELECT block_id FROM provisions
       WHERE source_edition_id = 'g:2026-10-05' AND owner_num = '4-2-1' AND provision_num IS NULL AND kind = ''
       ORDER BY stream_index ASC`
    );
    const children = g421.rows.map((r) => r.block_id);
    const groupOl = {
      type: 'ol',
      children,
      parent: '4-2-1',
      citation: 'parent',
      numbering: 'preserve',
    };
    const groupVisual = {
      type: 'group',
      children: children.slice(0, 3),
      parent: null,
      citation: 'individual',
      numbering: 'preserve',
    };

    // Bob creates a team workspace and invites Alice (editor) and Carol (reader)
    const wsRes = await bob.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Select Board Review' },
    });
    assert.equal(wsRes.status, 201);
    const workspaceId = wsRes.data.workspace.id;

    for (const [invitee, role] of [
      [alice, 'editor'],
      [carol, 'reader'],
    ]) {
      const invRes = await bob.api(`/api/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        json: { invitedEmail: invitee.user.email, role },
      });
      assert.equal(invRes.status, 201);
      const token = invRes.data.hashFragment.split('/')[1];
      const accRes = await invitee.api('/api/invitations/accept', {
        method: 'POST',
        json: { token },
      });
      assert.equal(accRes.status, 200);
    }

    // 1. Personal draft creation + idempotency + strict personal isolation (even from Bob workspace owner)
    const createPersonal1 = await alice.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'personal',
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        primaryProvisionId: '4-2-1',
        title: 'Alice Personal 4-2-1',
        initialGroups: [groupOl],
        note: 'Initial draft',
        idempotencyKey: 'create-personal-1',
      },
    });
    assert.equal(createPersonal1.status, 201);
    const personalDocId = createPersonal1.data.document.id;
    assert.equal(createPersonal1.data.currentRevision.revisionNumber, 1);

    // Idempotent retry returns 200 with same document
    const createPersonalDup = await alice.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'personal',
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        primaryProvisionId: '4-2-1',
        title: 'Alice Personal 4-2-1',
        initialGroups: [groupOl],
        note: 'Initial draft',
        idempotencyKey: 'create-personal-1',
      },
    });
    assert.equal(createPersonalDup.status, 200);
    assert.equal(createPersonalDup.data.document.id, personalDocId);

    // Bob cannot list, read, edit, or restore Alice's personal draft
    const bobList = await bob.api('/api/documents');
    assert.equal(bobList.status, 200);
    assert.ok(!bobList.data.documents.some((d) => d.id === personalDocId));

    const bobReadPersonal = await bob.api(`/api/documents/${personalDocId}`);
    assert.equal(bobReadPersonal.status, 403);
    assert.equal(bobReadPersonal.data.document, undefined);

    const bobEditPersonal = await bob.api(`/api/documents/${personalDocId}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'bob-intrude',
        sourceEditionId: 'g:2026-10-05',
        basePublicRevisionSha: null,
        overlayGroups: [],
      },
    });
    assert.equal(bobEditPersonal.status, 403);

    // 2. Workspace draft RBAC: Carol (reader) cannot create/edit; Alice (editor) can
    const carolCreateWs = await carol.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId,
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        title: 'Carol Denied',
        initialGroups: [],
      },
    });
    assert.equal(carolCreateWs.status, 403);

    const aliceCreateWs = await alice.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId,
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        primaryProvisionId: '4-2-1',
        title: 'Shared 4-2-1 Structure',
        initialGroups: [groupOl],
        note: 'Workspace rev 1',
      },
    });
    assert.equal(aliceCreateWs.status, 201);
    const wsDocId = aliceCreateWs.data.document.id;
    const rev1Id = aliceCreateWs.data.currentRevision.id;

    // Carol (reader) can read and list revisions, cannot commit revision or restore
    const carolGet = await carol.api(`/api/documents/${wsDocId}`);
    assert.equal(carolGet.status, 200);
    assert.equal(carolGet.data.currentRevision.revisionNumber, 1);

    const carolEdit = await carol.api(`/api/documents/${wsDocId}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'carol-edit',
        sourceEditionId: 'g:2026-10-05',
        basePublicRevisionSha: null,
        overlayGroups: [groupVisual],
      },
    });
    assert.equal(carolEdit.status, 403);

    // Validation bounds: note > 500 -> 422, editorialEvents > 5000 -> 422, invalid overlayGroups -> 422
    const longNote = await alice.api(`/api/documents/${wsDocId}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'long-note',
        sourceEditionId: 'g:2026-10-05',
        basePublicRevisionSha: null,
        overlayGroups: [groupVisual],
        note: 'x'.repeat(501),
      },
    });
    assert.equal(longNote.status, 422);

    const badGroup = await alice.api(`/api/documents/${wsDocId}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'bad-group',
        sourceEditionId: 'g:2026-10-05',
        basePublicRevisionSha: null,
        overlayGroups: [{ type: 'ol', children: ['not-a-block'], parent: '4-2-1', citation: 'parent' }],
      },
    });
    assert.equal(badGroup.status, 422);

    // 3. Concurrent optimistic concurrency race against expectedRevision = 1
    const [raceA, raceB] = await Promise.all([
      alice.api(`/api/documents/${wsDocId}/revisions`, {
        method: 'POST',
        json: {
          expectedRevision: 1,
          idempotencyKey: 'race-alice',
          sourceEditionId: 'g:2026-10-05',
          basePublicRevisionSha: null,
          overlayGroups: [groupVisual],
          note: 'Alice edit',
        },
      }),
      bob.api(`/api/documents/${wsDocId}/revisions`, {
        method: 'POST',
        json: {
          expectedRevision: 1,
          idempotencyKey: 'race-bob',
          sourceEditionId: 'g:2026-10-05',
          basePublicRevisionSha: null,
          overlayGroups: [{ type: 'blockquote', children: children.slice(0, 2) }],
          note: 'Bob edit',
        },
      }),
    ]);

    const statuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409]);
    const winner = raceA.status === 201 ? raceA : raceB;
    const loser = raceA.status === 409 ? raceA : raceB;
    assert.equal(winner.data.revision.revisionNumber, 2);
    assert.equal(loser.data.error, 'Revision conflict');
    assert.equal(loser.data.expectedRevision, 1);
    assert.equal(loser.data.currentRevision.revisionNumber, 2);
    assert.equal(loser.data.currentRevision.id, winner.data.revision.id);

    // Idempotency retry of winner returns 200 with same revision
    const winnerKey = raceA.status === 201 ? 'race-alice' : 'race-bob';
    const winnerActor = raceA.status === 201 ? alice : bob;
    const retryRes = await winnerActor.api(`/api/documents/${wsDocId}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: winnerKey,
        sourceEditionId: 'g:2026-10-05',
        basePublicRevisionSha: null,
        overlayGroups: winner.data.revision.overlayGroups,
      },
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.data.revision.id, winner.data.revision.id);
    assert.equal(retryRes.data.revision.revisionNumber, 2);

    // 4. History list & non-destructive restore
    const hist1 = await carol.api(`/api/documents/${wsDocId}/revisions`);
    assert.equal(hist1.status, 200);
    assert.equal(hist1.data.revisions.length, 2);
    assert.deepEqual(
      hist1.data.revisions.map((r) => r.revisionNumber),
      [2, 1]
    );

    // Restore with stale expectedRevision -> 409
    const staleRestore = await alice.api(`/api/documents/${wsDocId}/restore`, {
      method: 'POST',
      json: {
        targetRevisionId: rev1Id,
        expectedRevision: 1,
        idempotencyKey: 'restore-stale',
      },
    });
    assert.equal(staleRestore.status, 409);

    const restoreRes = await alice.api(`/api/documents/${wsDocId}/restore`, {
      method: 'POST',
      json: {
        targetRevisionId: rev1Id,
        expectedRevision: 2,
        idempotencyKey: 'restore-rev1',
        note: 'Revert back to OL',
      },
    });
    assert.equal(restoreRes.status, 201);
    assert.equal(restoreRes.data.revision.revisionNumber, 3);
    assert.equal(restoreRes.data.revision.operation, 'restore');
    assert.equal(restoreRes.data.revision.restoredFromRevisionId, rev1Id);
    assert.deepEqual(restoreRes.data.revision.overlayGroups, [groupOl]);

    const hist2 = await alice.api(`/api/documents/${wsDocId}/revisions`);
    assert.equal(hist2.data.revisions.length, 3);

    // Verify editorial_events audit rows do not leak overlayGroups
    const auditRows = await pool.query(
      `SELECT action, metadata FROM editorial_events
       WHERE document_id = $1 AND event_category = 'document_lifecycle'`,
      [wsDocId]
    );
    assert.equal(auditRows.rowCount, 3);
    for (const row of auditRows.rows) {
      assert.equal(row.metadata.overlayGroups, undefined);
      assert.equal(row.metadata.editorialEvents, undefined);
    }

    // 5. Preferences GET / PUT + revoked workspace cleanup
    const prefDefault = await alice.api('/api/preferences');
    assert.equal(prefDefault.status, 200);
    assert.equal(prefDefault.data.activeWorkspaceId, null);

    // Non-member cannot set activeWorkspaceId
    const bobPrivateWs = await bob.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Bob Only' },
    });
    const forbiddenPref = await alice.api('/api/preferences', {
      method: 'PUT',
      json: { activeWorkspaceId: bobPrivateWs.data.workspace.id },
    });
    assert.equal(forbiddenPref.status, 403);

    const putPref = await alice.api('/api/preferences', {
      method: 'PUT',
      json: {
        lastCollection: 'g',
        lastTopicSlug: 'town-boards',
        lastBlockId: '4-2-1',
        lastScrollY: 420,
        lastHash: '#code/2026-10-05/g/4-2-1',
        activeWorkspaceId: workspaceId,
        uiPreferences: { fontSize: 'large' },
      },
    });
    assert.equal(putPref.status, 200);
    assert.equal(putPref.data.activeWorkspaceId, workspaceId);
    assert.equal(putPref.data.lastScrollY, 420);

    // Remove Alice from workspace -> activeWorkspaceId is cleared on GET /api/preferences and doc access denied
    const removeAlice = await bob.api(`/api/workspaces/${workspaceId}/members/${alice.user.id}`, {
      method: 'DELETE',
    });
    assert.equal(removeAlice.status, 200);

    const prefAfterRevoke = await alice.api('/api/preferences');
    assert.equal(prefAfterRevoke.status, 200);
    assert.equal(prefAfterRevoke.data.activeWorkspaceId, null);

    const aliceDocAfterRevoke = await alice.api(`/api/documents/${wsDocId}`);
    assert.equal(aliceDocAfterRevoke.status, 403);
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});
