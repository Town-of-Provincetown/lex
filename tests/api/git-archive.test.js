'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sha256 } = require('../../server/lib/crypto');
const { runMigrations } = require('../../server/db/migrate');
const { seedDatabase } = require('../../server/seed/seed');
const { collectionMeta } = require('../../server/seed/topics');
const gitArchiveService = require('../../server/services/git-archive-service');
const { createEphemeralDb } = require('../db/test-helper');

const ROOT_DIR = path.resolve(__dirname, '../..');
const PROVINCETOWN_DIR = path.join(ROOT_DIR, 'jurisdictions', 'provincetown');
const SYNTHETIC_DIR = path.join(ROOT_DIR, 'tests', 'fixtures', 'synthetic-jurisdiction');

test('Provincetown edition archives enforce pending_review prose exclusion and match PostgreSQL digests', async () => {
  for (const c of ['g', 'p', 'h', 'z']) {
    const folder = collectionMeta[c].folder;
    const manifestPath = path.join(PROVINCETOWN_DIR, folder, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.redistributionStatus, 'pending_review');
    assert.equal(manifest.activeEdition, manifest.edition);
    assert.ok(Array.isArray(manifest.editions) && manifest.editions.includes(manifest.edition));

    const editionDir = path.join(PROVINCETOWN_DIR, folder, 'editions', manifest.edition);
    assert.ok(fs.existsSync(path.join(editionDir, 'edition.json')));
    assert.ok(fs.existsSync(path.join(editionDir, 'provisions-index.json')));
    assert.equal(
      fs.existsSync(path.join(editionDir, 'provisions.json')),
      false,
      `provisions.json must not exist for pending_review collection ${folder}`
    );

    const validated = gitArchiveService.validateEditionArchive({
      jurisdictionDir: PROVINCETOWN_DIR,
      collectionFolder: folder,
      editionDate: manifest.edition,
    });
    assert.equal(validated.provisions, null);
    assert.equal(validated.provisionsIndex.length, manifest.ids.length);
  }

  // Reconcile into ephemeral PostgreSQL via seedDatabase and verify public_editions & public_provision_versions
  const { pool, cleanup } = await createEphemeralDb('lex_git_archive_db');
  try {
    await runMigrations({ pool });
    const summary = await seedDatabase({ pool, rootDir: ROOT_DIR });
    assert.equal(summary.publicEditionsReconciled, 4);
    assert.equal(summary.publicProvisionVersionsInserted, 4798);

    const check = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM public_editions WHERE edition_status = 'effective' AND redistribution_status = 'pending_review') AS pub_eds,
        (SELECT COUNT(*)::int FROM public_provision_versions WHERE text_content IS NULL) AS pub_vers_no_prose,
        (SELECT COUNT(*)::int FROM provisions p
         JOIN public_provision_versions pv ON pv.provision_id = p.id
         WHERE p.text_sha256 = pv.text_sha256) AS matched_hashes
    `);
    assert.deepEqual(check.rows[0], {
      pub_eds: 4,
      pub_vers_no_prose: 4798,
      matched_hashes: 4798,
    });
  } finally {
    await cleanup();
  }
});

test('git-archive-service rejects unreviewed prose, tampered SHA-256, duplicate/missing IDs, and private keys', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-archive-guard-'));
  try {
    // 1. Reject provisions.json when redistributionStatus is pending_review
    fs.cpSync(path.join(PROVINCETOWN_DIR, 'harbor'), path.join(tmpDir, 'harbor'), { recursive: true });
    const harborEdDir = path.join(tmpDir, 'harbor', 'editions', '2022-05-09');
    fs.writeFileSync(path.join(harborEdDir, 'provisions.json'), '[{"blockId":"p1-b1","text":"leaked"}]', 'utf8');
    assert.throws(
      () =>
        gitArchiveService.validateEditionArchive({
          jurisdictionDir: tmpDir,
          collectionFolder: 'harbor',
          editionDate: '2022-05-09',
        }),
      /provisions\.json must not exist/
    );
    fs.unlinkSync(path.join(harborEdDir, 'provisions.json'));

    // 2. Reject missing/duplicate IDs
    const edPath = path.join(harborEdDir, 'edition.json');
    const edOriginal = fs.readFileSync(edPath, 'utf8');
    const edMutated = JSON.parse(edOriginal);
    edMutated.ids[1] = edMutated.ids[0];
    fs.writeFileSync(edPath, JSON.stringify(edMutated, null, 2), 'utf8');
    assert.throws(
      () =>
        gitArchiveService.validateEditionArchive({
          jurisdictionDir: tmpDir,
          collectionFolder: 'harbor',
          editionDate: '2022-05-09',
        }),
      /Duplicate blockId/
    );
    fs.writeFileSync(edPath, edOriginal, 'utf8');

    // 3. Reject private fields (decisionNote, email, privateKey)
    assert.throws(
      () => gitArchiveService.assertNoPrivateData({ note: 'ok', nested: { decision_note: 'secret' } }),
      /Forbidden private/
    );

    // 4. Reject tampered SHA-256 in synthetic fixture
    fs.cpSync(SYNTHETIC_DIR, path.join(tmpDir, 'synthetic'), { recursive: true });
    const synProsePath = path.join(tmpDir, 'synthetic', 'general-bylaws', 'editions', '2026-06-01', 'provisions.json');
    const prose = JSON.parse(fs.readFileSync(synProsePath, 'utf8'));
    prose[0].text += ' TAMPERED';
    fs.writeFileSync(synProsePath, JSON.stringify(prose, null, 2), 'utf8');
    assert.throws(
      () =>
        gitArchiveService.validateEditionArchive({
          jurisdictionDir: path.join(tmpDir, 'synthetic'),
          collectionFolder: 'general-bylaws',
          editionDate: '2026-06-01',
        }),
      /SHA-256 mismatch/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('two-version synthetic archive verifies exact wording, renumbering aliases, old links, and Structure-only invariance', () => {
  const verified = gitArchiveService.verifyTwoVersionArchive({
    jurisdictionDir: SYNTHETIC_DIR,
    collectionFolder: 'general-bylaws',
    oldEditionDate: '2026-01-01',
    newEditionDate: '2026-06-01',
  });
  assert.equal(verified.oldEdition.editionDate, '2026-01-01');
  assert.equal(verified.newEdition.editionDate, '2026-06-01');
  assert.equal(verified.historyCount, 1);
  assert.equal(verified.activeGroupCount, 1);
  assert.equal(verified.renumberAliases['1-2-1'], '1-3-1');
  assert.equal(Object.keys(verified.priorLinks).length, 1);

  // Confirm Structure-only batch on 1-1-2 did not alter source text, numbering, or legislative dates
  assert.equal(verified.newEdition.approvalDate, '2026-05-12');
  assert.equal(verified.newEdition.effectiveDate, '2026-06-01');
  const motion1 = verified.provisionSnapshots.find((p) => p.blockId === 'p1-b3');
  assert.ok(motion1);
  assert.equal(motion1.textSha256, sha256('1. Motion to adjourn.'));
});

test('reconcileCollectionHistory reconciles existing commits without rewriting history and rejects detached/edited events', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-git-hist-'));
  try {
    fs.cpSync(SYNTHETIC_DIR, tmpRepo, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: tmpRepo });
    execFileSync('git', ['add', '.'], { cwd: tmpRepo });
    execFileSync(
      'git',
      ['-c', 'user.name=Lex Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Initial synthetic'],
      { cwd: tmpRepo }
    );
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8' }).trim();

    const folderPath = path.join(tmpRepo, 'general-bylaws');
    const reconciled = gitArchiveService.reconcileCollectionHistory({ folderPath, rootDir: tmpRepo });
    assert.equal(reconciled.history.length, 1);
    assert.equal(reconciled.history[0].commit, headBefore);
    assert.equal(
      execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8' }).trim(),
      headBefore,
      'History reconciliation must never rewrite commits'
    );

    // Detached history file -> error
    fs.writeFileSync(path.join(folderPath, 'history', `${'a'.repeat(64)}.json`), '{}', 'utf8');
    assert.throws(
      () => gitArchiveService.reconcileCollectionHistory({ folderPath, rootDir: tmpRepo }),
      /Detached history/
    );
    fs.unlinkSync(path.join(folderPath, 'history', `${'a'.repeat(64)}.json`));

    // Edited history file -> error
    const histFiles = fs.readdirSync(path.join(folderPath, 'history'));
    fs.appendFileSync(path.join(folderPath, 'history', histFiles[0]), ' ');
    assert.throws(
      () => gitArchiveService.reconcileCollectionHistory({ folderPath, rootDir: tmpRepo }),
      /Edited history event/
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('prototype repository.py and build.py support --out-dir and --jurisdiction-dir and emit additive editions metadata', () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-build-out-'));
  const pythonBin = fs.existsSync('/opt/homebrew/bin/python3') ? '/opt/homebrew/bin/python3' : 'python3';
  try {
    execFileSync(
      pythonBin,
      [
        path.join(ROOT_DIR, 'prototype', 'src', 'build.py'),
        '--out-dir',
        tmpOut,
        '--jurisdiction-dir',
        PROVINCETOWN_DIR,
      ],
      { cwd: path.join(ROOT_DIR, 'prototype'), encoding: 'utf8' }
    );
    assert.ok(fs.existsSync(path.join(tmpOut, 'index.html')));
    assert.ok(fs.existsSync(path.join(tmpOut, 'Lex.html')));
    assert.ok(fs.existsSync(path.join(tmpOut, 'figures', 'h55.webp')));

    const lexHtml = fs.readFileSync(path.join(tmpOut, 'Lex.html'), 'utf8');
    assert.ok(lexHtml.includes('"redistributionStatus":"pending_review"'));
    assert.ok(lexHtml.includes('"activeEdition":"2026-10-05"'));
    assert.ok(lexHtml.includes('"editions":{"2026-10-05"'));
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
