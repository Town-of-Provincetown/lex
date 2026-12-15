'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { loadConfig } = require('../../server/config');
const { createApp, createErrorHandler } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { runMigrations } = require('../../server/db/migrate');
const { createEphemeralDb } = require('../db/test-helper');

function listenApp(app) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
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

async function seedFourDummyEditions(pool) {
  const rows = [
    ['g:2026-10-05', 'g', 'general-bylaws', 'General By-Laws', '2026-10-05', 'g.pdf', 'sha-g', 'fp-g'],
    ['p:2026-11-09', 'p', 'parking-and-traffic', 'Parking and Traffic', '2026-11-09', 'p.pdf', 'sha-p', 'fp-p'],
    ['h:2022-05-09', 'h', 'harbor', 'Pier, Mooring and Harbor', '2022-05-09', 'h.pdf', 'sha-h', 'fp-h'],
    ['z:2026-06-30', 'z', 'zoning', 'Zoning By-Laws', '2026-06-30', 'z.pdf', 'sha-z', 'fp-z'],
  ];
  for (const r of rows) {
    await pool.query(
      `INSERT INTO source_editions (id, collection_code, folder, title, edition_date, pdf_filename, pdf_sha256, fingerprint)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      r
    );
  }
}

test('smoke HTTP routes: healthz, readyz, static assets, traversal rejection, API headers, 1MB limit, PG redaction', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_smoke');
  let srv;
  try {
    await runMigrations({ pool });

    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });

    // Mount a test-only route BEFORE starting? Note: createApp already mounts 404 on /api;
    // so test PG redaction via a direct app with a fake pool for readyz/PG error and via express router on a separate mini app.
    srv = await listenApp(app);

    // 1. /healthz
    const health = await fetch(`${srv.baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, status: 'alive' });

    // 2. /readyz before seeding -> 503
    const notReady = await fetch(`${srv.baseUrl}/readyz`);
    assert.equal(notReady.status, 503);
    const notReadyBody = await notReady.json();
    assert.equal(notReadyBody.ok, false);

    // Seed 4 source_editions -> /readyz becomes 200 (artifacts exist from prototype build)
    await seedFourDummyEditions(pool);
    const hasArtifacts =
      fs.existsSync(path.join(config.prototypeDir, 'index.html')) &&
      fs.existsSync(path.join(config.prototypeDir, 'Lex.html'));
    if (hasArtifacts) {
      const ready = await fetch(`${srv.baseUrl}/readyz`);
      assert.equal(ready.status, 200);
      assert.deepEqual(await ready.json(), {
        ok: true,
        status: 'ready',
        revision: process.env.LEX_TEST_RELEASE || null,
        migrationVersion: 3,
        sourceEditions: 4,
        collectionsSeeded: 4,
      });

      // Adding a 5th source_edition (new enacted edition for collection 'g') keeps /readyz healthy
      await pool.query(
        `INSERT INTO source_editions (id, collection_code, folder, title, edition_date, pdf_filename, pdf_sha256, fingerprint)
         VALUES ('g:2026-12-01', 'g', 'general-bylaws', 'General By-Laws', '2026-12-01', 'g2.pdf', 'sha-g2', 'fp-g2')`
      );
      const readyMulti = await fetch(`${srv.baseUrl}/readyz`);
      assert.equal(readyMulti.status, 200);
      assert.deepEqual(await readyMulti.json(), {
        ok: true,
        status: 'ready',
        revision: process.env.LEX_TEST_RELEASE || null,
        migrationVersion: 3,
        sourceEditions: 5,
        collectionsSeeded: 4,
      });

      // 3. Static HTML routes
      const rootRes = await fetch(`${srv.baseUrl}/`);
      assert.equal(rootRes.status, 200);
      assert.equal(rootRes.headers.get('cache-control'), 'public, max-age=60, must-revalidate');
      assert.match(await rootRes.text(), /Town of Provincetown/);

      const lexRes = await fetch(`${srv.baseUrl}/Lex.html`);
      assert.equal(lexRes.status, 200);
      assert.equal(lexRes.headers.get('cache-control'), 'public, max-age=60, must-revalidate');

      const figRes = await fetch(`${srv.baseUrl}/figures/h55.webp`);
      assert.equal(figRes.status, 200);
      assert.equal(figRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    }

    // 4. Path traversal & invalid figure filename rejection
    for (const bad of [
      '/figures/..%2F..%2Fserver%2Fconfig.js',
      '/figures/..%5C..%5Cpackage.json',
      '/figures/config.js',
      '/figures/.env',
    ]) {
      const res = await fetch(`${srv.baseUrl}${bad}`);
      assert.equal(res.status, 400, `Expected 400 for ${bad}, got ${res.status}`);
    }

    // 5. /api/* Cache-Control & Vary headers (both 501 stub and 404)
    for (const apiPath of ['/api/auth/session', '/api/documents', '/api/unknown-endpoint']) {
      const res = await fetch(`${srv.baseUrl}${apiPath}`);
      assert.equal(res.headers.get('cache-control'), 'no-store, private');
      assert.match(res.headers.get('vary') || '', /\bCookie\b/i);
    }

    // 6. 1MB body limit and invalid JSON
    const huge = JSON.stringify({ data: 'x'.repeat(1048600) });
    const tooBig = await fetch(`${srv.baseUrl}/api/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: huge,
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.headers.get('cache-control'), 'no-store, private');

    const badJson = await fetch(`${srv.baseUrl}/api/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"broken": ',
    });
    assert.equal(badJson.status, 400);
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});

test('smoke app redacts PostgreSQL error internals in HTTP responses', async () => {
  const brokenPool = {
    query: async () => {
      throw Object.assign(new Error('password authentication failed for user "lex"'), {
        code: '28P01',
        severity: 'FATAL',
        detail: 'Connection string postgresql://lex:secret@host/db failed',
        hint: 'Check pg_hba.conf',
        where: 'auth.c',
        parameters: ['secret'],
      });
    },
  };
  const config = loadConfig({ ...process.env, NODE_ENV: 'production', LEX_ORIGIN: 'https://lex.example.com', LEX_SIGN_KEY: '0123456789abcdef0123456789abcdef' });
  const logger = createLogger({ silent: true });
  const app = createApp({ pool: brokenPool, config, logger });
  const srv = await listenApp(app);
  try {
    const res = await fetch(`${srv.baseUrl}/readyz`);
    assert.equal(res.status, 503);
    const text = await res.text();
    assert.ok(!text.includes('secret'));
    assert.ok(!text.includes('pg_hba'));
    assert.ok(!text.includes('28P01'));
  } finally {
    await srv.close();
  }

  // Also test createErrorHandler directly on an Express API route throwing a PG DatabaseError
  const miniApp = express();
  miniApp.get('/api/boom', (_req, _res, next) => {
    next(
      Object.assign(new Error('insert or update on table "documents" violates foreign key constraint'), {
        code: '23503',
        severity: 'ERROR',
        detail: 'Key (workspace_id)=(secret-uuid) is not present in table "workspaces".',
        hint: 'Check workspace_id',
        where: 'SQL statement',
        parameters: ['secret-uuid'],
      })
    );
  });
  miniApp.use(createErrorHandler(logger));
  const miniSrv = await listenApp(miniApp);
  try {
    const res = await fetch(`${miniSrv.baseUrl}/api/boom`);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get('cache-control'), 'no-store, private');
    const body = await res.json();
    assert.deepEqual(body, { error: 'Database error' });
  } finally {
    await miniSrv.close();
  }
});
