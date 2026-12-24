'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runMigrations, getMigrationStatus } = require('../../server/db/migrate');
const { createEphemeralDb } = require('./test-helper');

const MIGRATIONS_DIR = path.resolve(__dirname, '../../server/db/migrations');

test('clean-DB migrations create schema, enforce constraints, and are idempotent', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_mig_clean');
  try {
    const first = await runMigrations({ pool });
    assert.deepEqual(first.applied, [
      '0001_initial.sql',
      '0002_milestone2_post_review.sql',
      '0003_milestone3_publication.sql',
      '0004_structure_staff.sql',
    ]);
    assert.equal(first.latestVersion, 4);

    const status = await getMigrationStatus({ pool });
    assert.equal(status.upToDate, true);
    assert.equal(status.appliedLatest, 4);

    const second = await runMigrations({ pool });
    assert.deepEqual(second.applied, []);

    const tablesRes = await pool.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    );
    const tables = tablesRes.rows.map((r) => r.tablename);
    for (const expected of [
      'amendment_collab_ops',
      'amendment_comments',
      'amendment_drafts',
      'amendment_review_cursors',
      'amendment_revisions',
      'amendment_suggestions',
      'amendment_threads',
      'auth_identities',
      'auth_recovery_tokens',
      'baseline_corrections',
      'baseline_editions',
      'baseline_provisions',
      'document_revisions',
      'documents',
      'draft_imports',
      'editorial_events',
      'enacted_amendments',
      'export_packages',
      'provisions',
      'public_editions',
      'public_provision_versions',
      'publication_jobs',
      'revision_approvals',
      'rule_lab_assessments',
      'rule_lab_scenarios',
      'schema_migrations',
      'sessions',
      'source_editions',
      'structure_submissions',
      'user_preferences',
      'users',
      'verification_flags',
      'workspace_invitations',
      'workspace_memberships',
      'workspaces',
    ]) {
      assert.ok(tables.includes(expected), `Missing table ${expected}`);
    }

    // Verify editorial_events accepts M1, M2, and M3 event_category values
    for (const cat of [
      'membership',
      'baseline',
      'amendment',
      'review',
      'rule_lab',
      'export',
      'submission',
      'publication',
      'legislative_enactment',
      'verification',
    ]) {
      await pool.query(
        `INSERT INTO editorial_events (event_category, actor_label, action) VALUES ($1, 'Tester', 'test_action')`,
        [cat]
      );
    }
    await assert.rejects(
      pool.query(
        `INSERT INTO editorial_events (event_category, actor_label, action) VALUES ('invalid_cat', 'Tester', 'bad')`
      ),
      (err) => err.code === '23514'
    );

    // Verify case-insensitive unique email index
    await pool.query(
      `INSERT INTO users (email, display_name) VALUES ('Alice@Example.com', 'Alice')`
    );
    await assert.rejects(
      pool.query(`INSERT INTO users (email, display_name) VALUES ('alice@example.com', 'Alice 2')`),
      (err) => err.code === '23505'
    );
  } finally {
    await cleanup();
  }
});

test('incremental 0002 migration upgrade preserves existing seeded/fixture rows and rejects checksum drift', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_mig_upg');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-mig-'));
  try {
    fs.copyFileSync(
      path.join(MIGRATIONS_DIR, '0001_initial.sql'),
      path.join(tmpDir, '0001_initial.sql')
    );

    await runMigrations({ pool, migrationsDir: tmpDir });

    // Insert fixture rows across users, workspaces, source_editions, provisions, documents, document_revisions
    const userRes = await pool.query(
      `INSERT INTO users (email, display_name, status) VALUES ('editor@provincetown.test', 'Editor', 'active') RETURNING id`
    );
    const userId = userRes.rows[0].id;

    const wsRes = await pool.query(
      `INSERT INTO workspaces (slug, name, kind, owner_user_id) VALUES ('team-a', 'Team A', 'team', $1) RETURNING id`,
      [userId]
    );
    const wsId = wsRes.rows[0].id;

    await pool.query(
      `INSERT INTO source_editions (id, collection_code, folder, title, edition_date, pdf_filename, pdf_sha256, fingerprint)
       VALUES ('g:2026-10-05', 'g', 'general-bylaws', 'General By-Laws', '2026-10-05', 'g.pdf', 'abc', 'def')`
    );

    const docRes = await pool.query(
      `INSERT INTO documents (scope_type, workspace_id, owner_user_id, collection_code, source_edition_id, primary_provision_id, title)
       VALUES ('workspace', $1, $2, 'g', 'g:2026-10-05', '4-2-1', 'Fixture Draft') RETURNING id`,
      [wsId, userId]
    );
    const docId = docRes.rows[0].id;

    const revRes = await pool.query(
      `INSERT INTO document_revisions (document_id, revision_number, source_edition_id, actor_user_id, actor_label, operation, overlay_groups, content_digest)
       VALUES ($1, 1, 'g:2026-10-05', $2, 'Editor', 'create', '[]'::jsonb, 'digest1') RETURNING id`,
      [docId, userId]
    );
    await pool.query(
      `UPDATE documents SET current_revision_id = $2, current_revision_number = 1 WHERE id = $1`,
      [docId, revRes.rows[0].id]
    );

    // Add incremental 0002 fixture migration
    fs.writeFileSync(
      path.join(tmpDir, '0002_add_notes_col.sql'),
      `ALTER TABLE documents ADD COLUMN summary_note TEXT NOT NULL DEFAULT '';\n`
    );

    const upgrade = await runMigrations({ pool, migrationsDir: tmpDir });
    assert.deepEqual(upgrade.applied, ['0002_add_notes_col.sql']);
    assert.equal(upgrade.latestVersion, 2);

    const docCheck = await pool.query(
      'SELECT title, current_revision_number, summary_note FROM documents WHERE id = $1',
      [docId]
    );
    assert.equal(docCheck.rowCount, 1);
    assert.equal(docCheck.rows[0].title, 'Fixture Draft');
    assert.equal(docCheck.rows[0].current_revision_number, 1);
    assert.equal(docCheck.rows[0].summary_note, '');

    // Verify checksum mismatch throws
    fs.appendFileSync(path.join(tmpDir, '0001_initial.sql'), '\n-- tampered\n');
    await assert.rejects(
      runMigrations({ pool, migrationsDir: tmpDir }),
      /Migration checksum mismatch/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await cleanup();
  }
});

test('upgrading from 0001_initial.sql to real 0002_milestone2_post_review.sql preserves M1 data and expands editorial_events', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_mig_0002');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-mig2-'));
  try {
    fs.copyFileSync(
      path.join(MIGRATIONS_DIR, '0001_initial.sql'),
      path.join(tmpDir, '0001_initial.sql')
    );
    await runMigrations({ pool, migrationsDir: tmpDir });

    await pool.query(
      `INSERT INTO editorial_events (event_category, actor_label, action) VALUES ('membership', 'Admin', 'seeded')`
    );

    fs.copyFileSync(
      path.join(MIGRATIONS_DIR, '0002_milestone2_post_review.sql'),
      path.join(tmpDir, '0002_milestone2_post_review.sql')
    );
    const upg = await runMigrations({ pool, migrationsDir: tmpDir });
    assert.deepEqual(upg.applied, ['0002_milestone2_post_review.sql']);
    assert.equal(upg.latestVersion, 2);

    const m1Row = await pool.query(`SELECT event_category, action FROM editorial_events`);
    assert.equal(m1Row.rowCount, 1);
    assert.equal(m1Row.rows[0].event_category, 'membership');

    await pool.query(
      `INSERT INTO editorial_events (event_category, actor_label, action) VALUES ('baseline', 'Reviewer', 'imported')`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await cleanup();
  }
});

test('upgrading from 0002 to 0003_milestone3_publication.sql preserves existing data and backfills provisions.text_sha256', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_mig_0003');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-mig3-'));
  try {
    fs.copyFileSync(
      path.join(MIGRATIONS_DIR, '0001_initial.sql'),
      path.join(tmpDir, '0001_initial.sql')
    );
    fs.copyFileSync(
      path.join(MIGRATIONS_DIR, '0002_milestone2_post_review.sql'),
      path.join(tmpDir, '0002_milestone2_post_review.sql')
    );
    await runMigrations({ pool, migrationsDir: tmpDir });

    await pool.query(
      `INSERT INTO source_editions (id, collection_code, folder, title, edition_date, pdf_filename, pdf_sha256, fingerprint)
       VALUES ('g:2026-10-05', 'g', 'general-bylaws', 'General By-Laws', '2026-10-05', 'g.pdf', 'abc', 'def')`
    );
    await pool.query(
      `INSERT INTO provisions (source_edition_id, collection_code, block_id, provision_num, owner_num, kind, page_num, stream_index, text_content, original_tuple_json)
       VALUES ('g:2026-10-05', 'g', '1-1-1', '1-1-1', '1-1-1', '', 8, 0, 'Sample provision text', '[]'::jsonb)`
    );

    fs.copyFileSync(
      path.join(MIGRATIONS_DIR, '0003_milestone3_publication.sql'),
      path.join(tmpDir, '0003_milestone3_publication.sql')
    );
    const upg = await runMigrations({ pool, migrationsDir: tmpDir });
    assert.deepEqual(upg.applied, ['0003_milestone3_publication.sql']);
    assert.equal(upg.latestVersion, 3);

    const provCheck = await pool.query(
      `SELECT text_sha256 FROM provisions WHERE source_edition_id = 'g:2026-10-05' AND block_id = '1-1-1'`
    );
    assert.equal(provCheck.rowCount, 1);
    assert.match(provCheck.rows[0].text_sha256, /^[0-9a-f]{64}$/);

    const vfColCheck = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'verification_flags' AND column_name = 'workspace_id'`
    );
    assert.equal(vfColCheck.rowCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await cleanup();
  }
});
