'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '../..');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

test('M3 workflow parity (#19): manual editorial.yml workflow is retired cleanly without breaking ci.yml or alpha.yml', () => {
  const editorial = readRepoFile('.github/workflows/editorial.yml');
  assert.match(editorial, /retired/i, 'editorial.yml must include an explicit retirement notice');
  assert.match(editorial, /#publish/, 'editorial.yml retirement notice must point to in-app Lex #publish');
  assert.match(editorial, /permissions:\s*\n\s*contents:\s*read/, 'editorial.yml must have contents: read permissions');
  assert.doesNotMatch(editorial, /contents:\s*write/, 'editorial.yml must not retain contents: write');
  assert.doesNotMatch(editorial, /pages:\s*write/, 'editorial.yml must not retain pages: write');
  assert.doesNotMatch(editorial, /workflow_call/, 'editorial.yml must not call alpha.yml via workflow_call');
  assert.doesNotMatch(editorial, /uses:\s*.*alpha\.yml/, 'editorial.yml must not reference alpha.yml');

  const ci = readRepoFile('.github/workflows/ci.yml');
  assert.match(ci, /name:\s*Lex CI & Deploy/);
  assert.match(ci, /npm run build:reader/);
  assert.match(ci, /npm run test:reader/);
  assert.match(ci, /npm test/);
  assert.match(ci, /npm run test:e2e/);
  assert.doesNotMatch(ci, /editorial\.yml/);

  const alpha = readRepoFile('.github/workflows/alpha.yml');
  assert.match(alpha, /name:\s*Deploy Lex alpha/);
  assert.match(ci, /branches:\s*\[development\]/);
  assert.match(ci, /needs: deploy-production/);
  assert.match(alpha, /refs\/heads\/production/);
  assert.doesNotMatch(alpha, /^  push:/m);
  assert.match(alpha, /test-shared/);
  assert.match(alpha, /publish\.cjs --verify/);
  assert.doesNotMatch(alpha, /editorial\.yml/);
});

test('M3 reader artifacts (#18, #19): built Lex.html and index.html contain zero JSON handoff or GitHub approval strings', () => {
  const forbiddenStrings = [
    '#prepare',
    '.handoff',
    '#copyBatch',
    'Open GitHub',
    'Publishing requires GitHub approval',
    'actions/workflows/editorial.yml',
    'Migrating from GitHub Pages',
  ];

  for (const relPath of ['prototype/Lex.html', 'prototype/index.html']) {
    const absPath = path.join(ROOT_DIR, relPath);
    assert.equal(fs.existsSync(absPath), true, `${relPath} must be built before parity smoke check`);
    const html = fs.readFileSync(absPath, 'utf8');
    for (const pattern of forbiddenStrings) {
      assert.equal(
        html.includes(pattern),
        false,
        `${relPath} must not contain retired handoff/GitHub string "${pattern}"`
      );
    }
    assert.match(html, /#publish/, `${relPath} must include the in-app #publish workflow`);
  }
});

test('M3 operational docs (#19): recovery, monitoring, credential setup, workflow retirement, and prod isolation rules are documented', () => {
  const ops = readRepoFile('docs/OPERATIONS.md');
  assert.match(ops, /recoverOrphanedJobs/);
  assert.match(ops, /committed_unverified/);
  assert.match(ops, /syncPublicReaderOnBoot/);
  assert.match(ops, /collectionsSeeded/);
  assert.match(ops, /\/api\/publications\/capabilities/);
  assert.match(ops, /GITHUB_APP_ID/);
  assert.match(ops, /LEX_PUBLISH_MODE/);
  assert.match(ops, /LEX_PUBLISH_GIT_DIR/);
  assert.match(ops, /editorial\.yml[\s\S]*RETIRED/i);
  assert.match(ops, /read-only\/non-mutating/i);
  assert.match(ops, /M2 POST 555 CMR 3\.00/i);

  const runbook = readRepoFile('docs/CUTOVER_RUNBOOK.md');
  assert.match(runbook, /editorial\.yml.*retired/i);
  assert.match(runbook, /read-only \/ non-mutating/i);
  assert.match(runbook, /committed_unverified/);
  assert.match(runbook, /collectionsSeeded/);
  assert.match(runbook, /\/api\/publications\/capabilities/);

  const designLog = readRepoFile('docs/DESIGN_LOG.md');
  assert.match(designLog, /Milestone 3/);
  assert.match(designLog, /editorial\.yml/);

  const protoReadme = readRepoFile('prototype/README.md');
  assert.match(protoReadme, /#publish/);
  assert.match(protoReadme, /editorial\.yml.*retired/i);
  assert.doesNotMatch(protoReadme, /Open GitHub/);
  assert.doesNotMatch(protoReadme, /actions\/workflows\/editorial\.yml/);
});
