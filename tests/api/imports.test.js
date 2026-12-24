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
  const password = 'CorrectHorseBatteryStaple123!';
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
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const body = await loginRes.json();
  return {
    user: body.user,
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
      return { status: res.status, data };
    },
  };
}

function buildExportEnvelope(collections, ownerLabel = 'Alice') {
  const body = {
    schema: 'lex-draft-export/v1',
    origin: 'https://town-of-provincetown.github.io',
    exportedAt: '2026-12-14T18:00:00.000Z',
    ownerLabel,
    collections,
  };
  return {
    ...body,
    exportDigest: canonicalDigest(body),
  };
}

function toOriginalTuple(row) {
  return JSON.stringify([
    row.block_id,
    row.owner_num ?? null,
    row.provision_num ?? '',
    row.text_content,
  ]);
}

test('imports API: preview zero-writes, multi-collection commit, stale rebase, unsupported edition, duplicate 409, malformed 400/422', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_imports_api');
  let srv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool });

    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);
    app.locals.config = loadConfig({ ...process.env, NODE_ENV: 'test', LEX_ORIGIN: srv.baseUrl });

    const alice = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'alice-imp@provincetown.example',
      displayName: 'Alice Importer',
    });
    const bob = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'bob-imp@provincetown.example',
      displayName: 'Bob Importer',
    });

    // Fetch source edition metadata and real provisions for g & p
    const edsRes = await pool.query('SELECT id, collection_code, edition_date, pdf_sha256, published_head_sha FROM source_editions');
    const editions = Object.fromEntries(edsRes.rows.map((r) => [r.collection_code, r]));

    const gProv = await pool.query(
      `SELECT block_id, provision_num, owner_num, text_content
       FROM provisions
       WHERE source_edition_id = 'g:2026-10-05' AND owner_num = '4-2-1' AND provision_num IS NULL AND kind = ''
       ORDER BY stream_index ASC`
    );
    const gParts = gProv.rows.map(toOriginalTuple);

    const pProv = await pool.query(
      `SELECT p1.block_id, p1.provision_num, p1.owner_num, p1.text_content, p1.stream_index
       FROM provisions p1
       JOIN provisions p2
         ON p2.source_edition_id = p1.source_edition_id
        AND p2.stream_index = p1.stream_index + 1
       WHERE p1.source_edition_id = 'p:2026-11-09'
       ORDER BY p1.stream_index ASC
       LIMIT 1`
    );
    const pStartIdx = pProv.rows[0].stream_index;
    const pPair = await pool.query(
      `SELECT block_id, provision_num, owner_num, text_content
       FROM provisions
       WHERE source_edition_id = 'p:2026-11-09' AND stream_index IN ($1, $2)
       ORDER BY stream_index ASC`,
      [pStartIdx, pStartIdx + 1]
    );
    const pParts = pPair.rows.map(toOriginalTuple);

    const validPayload = buildExportEnvelope({
      g: {
        edition: '2026-10-05',
        checksum: editions.g.pdf_sha256,
        base: editions.g.published_head_sha,
        events: [
          { time: 1700000000000, parts: gParts, type: 'ol', before: null },
        ],
      },
      p: {
        edition: '2026-11-09',
        checksum: editions.p.pdf_sha256,
        base: editions.p.published_head_sha,
        events: [
          { time: 1700000001000, parts: pParts, type: 'group', before: null },
        ],
      },
    });

    // 1. Preview performs ZERO DB writes
    const preview1 = await alice.api('/api/imports/preview', {
      method: 'POST',
      json: { payload: validPayload, originLabel: 'gh-pages' },
    });
    assert.equal(preview1.status, 200);
    assert.equal(preview1.data.importDigest, validPayload.exportDigest);
    assert.equal(preview1.data.collections.g.unsupportedEdition, false);
    assert.equal(preview1.data.collections.g.alreadyImported, false);
    assert.deepEqual(preview1.data.collections.g.staleCitations, []);
    assert.equal(preview1.data.collections.g.validGroupCount, 1);
    assert.equal(preview1.data.collections.p.validGroupCount, 1);

    const docsBefore = await pool.query('SELECT count(*)::int AS cnt FROM documents');
    const importsBefore = await pool.query('SELECT count(*)::int AS cnt FROM draft_imports');
    assert.equal(docsBefore.rows[0].cnt, 0);
    assert.equal(importsBefore.rows[0].cnt, 0);

    // 2. Commit valid multi-collection export -> 201
    const commit1 = await alice.api('/api/imports/commit', {
      method: 'POST',
      json: {
        payload: validPayload,
        targetScope: 'personal',
        title: 'Legacy Alpha Drafts',
        originLabel: 'gh-pages',
      },
    });
    assert.equal(commit1.status, 201);
    assert.equal(commit1.data.imported.length, 2);
    assert.equal(commit1.data.imported[0].currentRevision.operation, 'import');

    // Preview now flags alreadyImported: true
    const previewAfter = await alice.api('/api/imports/preview', {
      method: 'POST',
      json: { payload: validPayload },
    });
    assert.equal(previewAfter.status, 200);
    assert.equal(previewAfter.data.collections.g.alreadyImported, true);
    assert.equal(previewAfter.data.collections.p.alreadyImported, true);

    // Duplicate commit by same user -> 409 Conflict
    const dupCommit = await alice.api('/api/imports/commit', {
      method: 'POST',
      json: { payload: validPayload, targetScope: 'personal' },
    });
    assert.equal(dupCommit.status, 409);

    // Different user (Bob) CAN import the same export digest independently
    const bobCommit = await bob.api('/api/imports/commit', {
      method: 'POST',
      json: { payload: validPayload, targetScope: 'personal' },
    });
    assert.equal(bobCommit.status, 201);

    // 3. Stale citations: mix 1 valid group + 1 missing block event
    const stalePayload = buildExportEnvelope({
      g: {
        edition: '2026-10-05',
        checksum: editions.g.pdf_sha256,
        base: editions.g.published_head_sha,
        events: [
          { time: 1700000002000, parts: gParts, type: 'ol', before: null },
          {
            time: 1700000003000,
            parts: [JSON.stringify(['missing-block-99', null, '', 'Old deleted text']), gParts[0]],
            type: 'group',
            before: null,
          },
        ],
      },
    });

    const stalePreview = await alice.api('/api/imports/preview', {
      method: 'POST',
      json: { payload: stalePayload },
    });
    assert.equal(stalePreview.status, 200);
    assert.equal(stalePreview.data.collections.g.staleCitations.length, 1);
    assert.equal(stalePreview.data.collections.g.validGroupCount, 1);

    // Without allowStaleRebase -> 422
    const staleReject = await alice.api('/api/imports/commit', {
      method: 'POST',
      json: { payload: stalePayload, targetScope: 'personal', allowStaleRebase: false },
    });
    assert.equal(staleReject.status, 422);

    // With allowStaleRebase: true -> 201, valid group committed & full 2-event history preserved
    const staleRebase = await alice.api('/api/imports/commit', {
      method: 'POST',
      json: { payload: stalePayload, targetScope: 'personal', allowStaleRebase: true },
    });
    assert.equal(staleRebase.status, 201);
    assert.equal(staleRebase.data.imported[0].rebased, true);
    assert.equal(staleRebase.data.imported[0].currentRevision.overlayGroups.length, 1);
    assert.equal(staleRebase.data.imported[0].currentRevision.editorialEvents.length, 2);

    const impAudit = await pool.query(
      `SELECT metadata FROM editorial_events WHERE document_id = $1 AND event_category = 'import'`,
      [staleRebase.data.imported[0].document.id]
    );
    assert.equal(impAudit.rowCount, 1);
    assert.equal(impAudit.rows[0].metadata.importedEvents.length, 2);

    // 4. Unsupported edition -> preview flags unsupportedEdition: true, commit -> 422
    const unsupportedPayload = buildExportEnvelope({
      g: {
        edition: '1999-01-01',
        checksum: 'deadbeef'.repeat(8),
        base: null,
        events: [],
      },
    });
    const unsupPreview = await alice.api('/api/imports/preview', {
      method: 'POST',
      json: { payload: unsupportedPayload },
    });
    assert.equal(unsupPreview.status, 200);
    assert.equal(unsupPreview.data.collections.g.unsupportedEdition, true);

    const unsupCommit = await alice.api('/api/imports/commit', {
      method: 'POST',
      json: { payload: unsupportedPayload, targetScope: 'personal' },
    });
    assert.equal(unsupCommit.status, 422);

    // 5. Malformed / tampered payloads -> 400 / 422
    const tampered = { ...validPayload, ownerLabel: 'Tampered' };
    const tamperedRes = await alice.api('/api/imports/preview', {
      method: 'POST',
      json: { payload: tampered },
    });
    assert.equal(tamperedRes.status, 422);

    const badTuplePayload = buildExportEnvelope({
      g: {
        edition: '2026-10-05',
        checksum: editions.g.pdf_sha256,
        base: editions.g.published_head_sha,
        events: [{ time: 1700000004000, parts: ['not-json'], type: 'p', before: null }],
      },
    });
    const badTupleRes = await alice.api('/api/imports/preview', {
      method: 'POST',
      json: { payload: badTuplePayload },
    });
    assert.equal(badTupleRes.status, 422);

    const missingPayloadRes = await alice.api('/api/imports/preview', {
      method: 'POST',
      json: {},
    });
    assert.equal(missingPayloadRes.status, 400);

    // 6. Workspace RBAC for import + concurrent duplicate commit -> one 201, one 409
    const wsRes = await bob.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Import Workspace' },
    });
    const wsId = wsRes.data.workspace.id;
    const invRes = await bob.api(`/api/workspaces/${wsId}/invitations`, {
      method: 'POST',
      json: { invitedEmail: alice.user.email, role: 'reader' },
    });
    await alice.api('/api/invitations/accept', {
      method: 'POST',
      json: { token: invRes.data.hashFragment.split('/')[1] },
    });

    const racePayload = buildExportEnvelope({
      h: {
        edition: '2022-05-09',
        checksum: editions.h.pdf_sha256,
        base: editions.h.published_head_sha,
        events: [],
      },
    });

    const aliceWsDenied = await alice.api('/api/imports/commit', {
      method: 'POST',
      json: { payload: racePayload, targetScope: 'workspace', workspaceId: wsId },
    });
    assert.equal(aliceWsDenied.status, 403);

    const [c1, c2] = await Promise.all([
      bob.api('/api/imports/commit', {
        method: 'POST',
        json: { payload: racePayload, targetScope: 'workspace', workspaceId: wsId },
      }),
      bob.api('/api/imports/commit', {
        method: 'POST',
        json: { payload: racePayload, targetScope: 'workspace', workspaceId: wsId },
      }),
    ]);
    assert.deepEqual([c1.status, c2.status].sort((a, b) => a - b), [201, 409]);
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});
