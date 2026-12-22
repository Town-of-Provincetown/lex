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
  assert.equal(fs.existsSync(path.join(ROOT_DIR, '.github/workflows/editorial.yml')), false);

  const ci = readRepoFile('.github/workflows/ci.yml');
  assert.match(ci, /name:\s*Lex CI & Deploy/);
  assert.match(ci, /npm run build:reader/);
  assert.match(ci, /npm run test:reader/);
  assert.match(ci, /npm test/);
  assert.match(ci, /npm run test:e2e/);
  assert.doesNotMatch(ci, /editorial\.yml/);

  const alpha = readRepoFile('.github/workflows/alpha.yml');
  assert.match(alpha, /name:\s*Deploy Lex alpha/);
  assert.match(ci, /branches:\s*\[production\]/);
  assert.match(ci, /deploy-production:\s+needs: reader-and-server-tests/);
  assert.match(ci, /name: Alpha production checks/);
  assert.match(ci, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/production'/);
  assert.match(ci, /PREVIOUS_SHA: .*github\.event\.before/);
  assert.doesNotMatch(ci, /deploy-staging:|deploy-development:/);
  assert.match(alpha, /workflow_run:[\s\S]*workflows: \[Lex CI & Deploy\][\s\S]*branches: \[production\]/);
  assert.match(alpha, /workflow_run\.conclusion == 'success'/);
  assert.match(alpha, /workflow_run\.head_sha == github\.sha/);
  assert.match(alpha, /refs\/heads\/production/);
  assert.match(alpha, /\.revision == \$sha/);
  assert.match(alpha, /workflow_dispatch \]\]; then\s+bash scripts\/verify-pages\.sh 1/);
  assert.match(alpha, /actions\/upload-pages-artifact@/);
  assert.match(alpha, /actions\/deploy-pages@/);
  assert.match(alpha, /id-token: write/);
  assert.match(alpha, /bash scripts\/verify-pages\.sh 36/);
  assert.doesNotMatch(alpha, /gh-pages|design\/structure-mode|contents: write|git push/);
  assert.doesNotMatch(alpha, /^  push:/m);
  assert.match(alpha, /test-shared/);
  assert.match(alpha, /publish\.cjs --verify/);
  assert.doesNotMatch(alpha, /editorial\.yml/);
});

test('Pages root preserves reader search parameters and deep links', () => {
  const redirect = readRepoFile('prototype/src/pages-index.html');
  assert.match(redirect, /location\.replace\('Lex\.html'\+location\.search\+location\.hash\)/);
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
