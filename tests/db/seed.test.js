'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../../server/config');
const { hashPassword, sha256 } = require('../../server/lib/crypto');
const { runMigrations } = require('../../server/db/migrate');
const { loadAndExtract } = require('../../server/seed/extract-streams');
const { loadManifests, seedDatabase } = require('../../server/seed/seed');
const { createEphemeralDb } = require('./test-helper');

const ROOT_DIR = path.resolve(__dirname, '../..');

test('extractStreams matches manifest.json ids, aliases, and SHA-256 fingerprints across all 4 collections', () => {
  const { collections } = loadAndExtract({ rootDir: ROOT_DIR });
  const manifests = loadManifests(ROOT_DIR);
  for (const c of ['g', 'z', 'p', 'h']) {
    const ex = collections[c];
    const m = manifests[c].manifest;
    assert.equal(ex.edition, m.edition);
    assert.equal(ex.checksum, m.checksum);
    assert.deepEqual(ex.ids, m.ids, `ids mismatch for ${c}`);
    assert.deepEqual(ex.aliases, m.aliases, `aliases mismatch for ${c}`);
    assert.equal(ex.fingerprint, m.fingerprint, `fingerprint mismatch for ${c}`);
  }
});

test('seedDatabase is idempotent, creates bootstrap admin once, and rejects tampered source_editions', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_seed');
  try {
    await runMigrations({ pool });

    const bootstrapHash = await hashPassword('BootstrapAdminPass!123');
    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LEX_BOOTSTRAP_EMAIL: 'admin@provincetown.test',
      LEX_BOOTSTRAP_HASH: bootstrapHash,
    });

    const first = await seedDatabase({ pool, rootDir: ROOT_DIR, config });
    assert.equal(first.sourceEditions, 4);
    assert.equal(first.provisionsInserted, 1274 + 1821 + 1099 + 604);
    assert.equal(first.bootstrapAdminCreated, true);

    const counts1 = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM source_editions) AS editions,
        (SELECT count(*)::int FROM provisions) AS provisions,
        (SELECT count(*)::int FROM users WHERE is_platform_admin = true) AS admins,
        (SELECT count(*)::int FROM workspaces WHERE kind = 'personal') AS workspaces
    `);
    assert.deepEqual(counts1.rows[0], {
      editions: 4,
      provisions: 4798,
      admins: 1,
      workspaces: 1,
    });

    // Second run is strictly idempotent
    const second = await seedDatabase({ pool, rootDir: ROOT_DIR, config });
    assert.equal(second.sourceEditions, 4);
    assert.equal(second.provisionsInserted, 0);
    assert.equal(second.historyEventsInserted, 0);
    assert.equal(second.bootstrapAdminCreated, false);

    // Tamper detection
    await pool.query(
      `UPDATE source_editions SET fingerprint = 'tampered' WHERE id = 'g:2026-10-05'`
    );
    await assert.rejects(
      seedDatabase({ pool, rootDir: ROOT_DIR, config }),
      /integrity mismatch/
    );
  } finally {
    await cleanup();
  }
});

test('seedDatabase imports published history events idempotently keyed by revision_sha', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_seed_hist');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-seed-hist-'));
  try {
    await runMigrations({ pool });

    fs.mkdirSync(path.join(tmpRoot, 'prototype', 'src'), { recursive: true });
    fs.copyFileSync(
      path.join(ROOT_DIR, 'prototype/src/SHA256SUMS'),
      path.join(tmpRoot, 'prototype/src/SHA256SUMS')
    );
    fs.copyFileSync(
      path.join(ROOT_DIR, 'prototype/src/pages.json'),
      path.join(tmpRoot, 'prototype/src/pages.json')
    );
    fs.cpSync(
      path.join(ROOT_DIR, 'jurisdictions'),
      path.join(tmpRoot, 'jurisdictions'),
      { recursive: true }
    );

    const harborDir = path.join(tmpRoot, 'jurisdictions/provincetown/harbor');
    const manifestPath = path.join(harborDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const historyEvent = {
      collection: 'h',
      base: manifest.head,
      edition: manifest.edition,
      checksum: manifest.checksum,
      fingerprint: manifest.fingerprint,
      note: 'Test published history event',
      remove: [],
      add: [],
      restore: null,
      actor: 'test-publisher',
      approval: 'approved',
      time: '2026-12-14T12:00:00.000Z',
      run: '42',
    };
    const rawEvent = JSON.stringify(historyEvent, null, 2) + '\n';
    const revSha = sha256(rawEvent);
    fs.mkdirSync(path.join(harborDir, 'history'), { recursive: true });
    fs.writeFileSync(path.join(harborDir, 'history', `${revSha}.json`), rawEvent);
    manifest.head = revSha;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const first = await seedDatabase({ pool, rootDir: tmpRoot, config });
    assert.equal(first.historyEventsInserted, 1);

    const second = await seedDatabase({ pool, rootDir: tmpRoot, config });
    assert.equal(second.historyEventsInserted, 0);

    const evRes = await pool.query(
      `SELECT event_category, source_edition_id, actor_label, revision_sha
       FROM editorial_events WHERE revision_sha = $1`,
      [revSha]
    );
    assert.equal(evRes.rowCount, 1);
    assert.equal(evRes.rows[0].event_category, 'published_editorial');
    assert.equal(evRes.rows[0].source_edition_id, 'h:2022-05-09');
    assert.equal(evRes.rows[0].actor_label, 'test-publisher');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await cleanup();
  }
});
