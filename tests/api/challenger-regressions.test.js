'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const JSZip = require('jszip');

const crdt = require('../../server/lib/collab-crdt');
const docxExporter = require('../../server/lib/docx-exporter');
const {
  isDisallowedIp,
  validateAndFetchOfficialPdf,
} = require('../../server/services/baseline-service');
const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword } = require('../../server/lib/crypto');
const { runMigrations } = require('../../server/db/migrate');
const { seedDatabase } = require('../../server/seed/seed');
const gitPublisher = require('../../server/services/git-publisher');
const publicationService = require('../../server/services/publication-service');
const { createEphemeralDb } = require('../db/test-helper');
const { getFixtureV1PdfBuffer } = require('../fixtures/post-555-cmr-3-fixture');

const ROOT_DIR = path.resolve(__dirname, '../..');

test('SSRF guard blocks expanded IPv6 loopback, unspecified, and IPv4-mapped/compatible addresses', async () => {
  const disallowedIpv6Forms = [
    '0:0:0:0:0:0:0:1',
    '0000:0000:0000:0000:0000:0000:0000:0001',
    '0:0:0:0:0:0:0:0',
    '0:0:0:0:0:ffff:127.0.0.1',
    '0000:0000:0000:0000:0000:ffff:7f00:0001',
    '::127.0.0.1',
  ];

  for (const ip of disallowedIpv6Forms) {
    assert.equal(
      isDisallowedIp(ip),
      true,
      `Expected expanded/mapped IPv6 address ${ip} to be disallowed`
    );
  }

  for (const ip of ['0:0:0:0:0:0:0:1', '0:0:0:0:0:ffff:127.0.0.1']) {
    let fetchCalled = false;
    await assert.rejects(
      validateAndFetchOfficialPdf(
        'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        {
          dnsLookup: async () => [{ address: ip, family: 6 }],
          fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('fetchImpl must not be called for disallowed IP');
          },
        }
      ),
      (err) => err && err.status === 422 && /disallowed/i.test(err.message)
    );
    assert.equal(fetchCalled, false, `fetchImpl was invoked for ${ip}`);
  }
});

test('CRDT converges under concurrent overlapping delete+insert, delete+edit, and interleaved undo', () => {
  const baseProvs = [
    {
      provisionUid: 'p1',
      baselineAnchorKey: '3.04(1)',
      sectionNum: '3.04',
      label: '(1)',
      text: 'The quick brown fox',
      status: 'unchanged',
    },
  ];

  const sA = crdt.createCrdtStateFromProvisions(baseProvs, 0);
  const sB = crdt.createCrdtStateFromProvisions(baseProvs, 0);
  const opsA = crdt.buildTextEditOps(sA, {
    provisionUid: 'p1',
    newText: 'The fox',
    clientId: 'cA',
    userId: 'uA',
    actorLabel: 'Alice',
  });
  const opsB = crdt.buildTextEditOps(sB, {
    provisionUid: 'p1',
    newText: 'The quick very brown fox',
    clientId: 'cB',
    userId: 'uB',
    actorLabel: 'Bob',
  });

  const r1 = crdt.createCrdtStateFromProvisions(baseProvs, 0);
  const r2 = crdt.createCrdtStateFromProvisions(baseProvs, 0);
  crdt.applyOps(r1, [...opsA, ...opsB, ...opsA]);
  crdt.applyOps(r2, [...opsB, ...opsA, ...opsB]);

  assert.equal(crdt.materializeProvisionText(r1.provisions.p1), 'The very fox');
  assert.equal(crdt.materializeProvisionText(r2.provisions.p1), 'The very fox');
  assert.ok(r1.provisions.p1.conflictFlags.includes('concurrent_overlap'));
  assert.ok(r2.provisions.p1.conflictFlags.includes('concurrent_overlap'));
});

test('OOXML DOCX export round-trips combined insert/delete/modify/reorder with special XML chars and zero PII/comment leaks', async () => {
  const baseline = [
    { anchorKey: '3.01', textContent: '3.01: Scope & Purpose <Initial> "A" \'B\'\nLine 2' },
    { anchorKey: '3.02', textContent: '3.02: Definitions — to be deleted & archived.' },
    { anchorKey: '3.03', textContent: '3.03: Jurisdiction remains unchanged.' },
    { anchorKey: '3.05', textContent: '3.05: Reporting duties' },
  ];
  const draftProvisions = [
    {
      provisionUid: 'uid-305',
      baselineAnchorKey: '3.05',
      sectionNum: '3.05',
      label: '3.05',
      ordinal: 0,
      text: '3.05: Reporting & Filing duties <Revised> "14 days"',
      status: 'modified',
      flags: { reordered: true, renumbered: false, referenceChanged: false, affectedRefs: [] },
      rationale: 'Moved & clarified <reporting>',
      authorityRefs: [{ citation: 'M.G.L. c. 6E, § 1' }],
    },
    {
      provisionUid: 'uid-301',
      baselineAnchorKey: '3.01',
      sectionNum: '3.01',
      label: '3.01',
      ordinal: 1,
      text: '3.01: Scope & Purpose <Updated> "A" \'B\'\nLine 2 & 3',
      status: 'modified',
      flags: { reordered: false, renumbered: false, referenceChanged: false, affectedRefs: [] },
      rationale: 'Updated scope',
      authorityRefs: [],
    },
    {
      provisionUid: 'uid-302',
      baselineAnchorKey: '3.02',
      sectionNum: '3.02',
      label: '3.02',
      ordinal: 2,
      text: '3.02: Definitions — to be deleted & archived.',
      status: 'deleted',
      flags: { reordered: false, renumbered: false, referenceChanged: false, affectedRefs: [] },
      rationale: 'Removed',
      authorityRefs: [],
    },
    {
      provisionUid: 'uid-ins',
      baselineAnchorKey: null,
      sectionNum: '3.02A',
      label: '3.02A',
      ordinal: 3,
      text: '3.02A: Inserted Rule & "Safe" <Harbor> \'Test\'\nSub-line',
      status: 'inserted',
      flags: { reordered: false, renumbered: false, referenceChanged: false, affectedRefs: [] },
      rationale: 'Added',
      authorityRefs: [],
    },
    {
      provisionUid: 'uid-303',
      baselineAnchorKey: '3.03',
      sectionNum: '3.03',
      label: '3.03',
      ordinal: 4,
      text: '3.03: Jurisdiction remains unchanged.',
      status: 'unchanged',
      flags: { reordered: false, renumbered: false, referenceChanged: false, affectedRefs: [] },
      rationale: '',
      authorityRefs: [],
    },
  ];

  const secretUserUuid = '11111111-2222-3333-4444-555555555555';
  const secretEmail = 'confidential.counsel@provincetown-ma.gov';
  const secretComment = 'INTERNAL_SECRET_COMMENT_DO_NOT_LEAK_XYZ987';

  const pkg = await docxExporter.buildExportPackageBuffers({
    edition: {
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      regulationCode: '555 CMR 3.00',
      officialUrl: 'https://mapostcommission.gov/test.pdf',
      retrievedAt: '2026-10-01T00:00:00.000Z',
      editionDate: '2026-09-20',
      pdfSha256: 'deadbeef'.repeat(8),
    },
    draft: { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'Combined Edge Draft' },
    revision: {
      id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      revisionNumber: 3,
      contentDigest: 'cafebabe'.repeat(8),
      actorLabel: secretEmail,
      createdAt: '2026-10-02T12:00:00.000Z',
    },
    approval: {
      id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      status: 'active',
      approvedBy: secretUserUuid,
      approvedByLabel: secretUserUuid,
      approvedAt: '2026-10-02T13:00:00.000Z',
      approvalNote: 'Approved for counsel',
    },
    baselineProvisions: baseline,
    draftProvisions,
    includeInternalComments: false,
    reviewThreads: [
      {
        threadStatus: 'open',
        anchorStatus: 'attached',
        quoteText: 'Scope',
        comments: [{ authorLabel: 'Reviewer', body: secretComment }],
      },
    ],
    authorLabel: secretEmail,
  });

  const sim = await docxExporter.simulateAcceptAllAndRejectAll(pkg.redlineDocxBytes);
  const cleanParagraphs = await docxExporter.extractPlainParagraphsFromDocx(pkg.cleanDocxBytes);
  assert.equal(sim.hasTrackRevisions, true);
  assert.deepEqual(sim.acceptAllParagraphs, cleanParagraphs);
  assert.deepEqual(
    sim.rejectAllParagraphs,
    baseline.map((b) => b.textContent)
  );

  for (const [label, buf] of [
    ['redline.docx', pkg.redlineDocxBytes],
    ['clean.docx', pkg.cleanDocxBytes],
    ['change-memo.docx', pkg.memoDocxBytes],
  ]) {
    const zip = await JSZip.loadAsync(buf);
    for (const [fname, entry] of Object.entries(zip.files)) {
      if (entry.dir) continue;
      const content = await entry.async('string');
      assert.ok(!content.includes(secretEmail), `Leaked email in ${label}:${fname}`);
      assert.ok(!content.includes(secretUserUuid), `Leaked user UUID in ${label}:${fname}`);
      assert.ok(!content.includes(secretComment), `Leaked comment in ${label}:${fname}`);
      const badAmp = content
        .replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, '')
        .includes('&');
      assert.equal(badAmp, false, `Unescaped & in ${label}:${fname}`);
    }
  }
});

function listenEphemeralApp(app) {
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

async function createAndSignInUser({ pool, baseUrl, email, displayName }) {
  const password = 'StrongChallengerPassword123!';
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

function initBareGitWithSeed(bareDir, seedDir) {
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', bareDir]);
  const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-wt-'));
  try {
    execFileSync('git', ['init', '--quiet', '-b', 'main', tmpWt]);
    execFileSync('git', ['remote', 'add', 'origin', bareDir], { cwd: tmpWt });
    const destJur = path.join(tmpWt, 'jurisdictions', 'provincetown');
    fs.mkdirSync(path.dirname(destJur), { recursive: true });
    fs.cpSync(seedDir, destJur, { recursive: true });
    execFileSync('git', ['config', '--local', 'user.name', 'Seed'], { cwd: tmpWt });
    execFileSync('git', ['config', '--local', 'user.email', 'seed@provincetown.local'], { cwd: tmpWt });
    execFileSync('git', ['add', '-A'], { cwd: tmpWt });
    execFileSync('git', ['commit', '--quiet', '-m', 'Initial archive'], { cwd: tmpWt });
    execFileSync('git', ['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], { cwd: tmpWt });
  } finally {
    fs.rmSync(tmpWt, { recursive: true, force: true });
  }
}

async function inviteAndAccept({ owner, workspaceId, member, role, capabilities }) {
  const inv = await owner.api(`/api/workspaces/${workspaceId}/invitations`, {
    method: 'POST',
    json: { email: member.user.email, role, ...(capabilities ? { capabilities } : {}) },
  });
  assert.equal(inv.status, 201);
  const token = inv.data.hashFragment.split('/')[1];
  const acc = await member.api('/api/invitations/accept', { method: 'POST', json: { token } });
  assert.equal(acc.status, 200);
}

async function findAdjacentPairs(pool, sourceEditionId, count = 2) {
  const rows = (
    await pool.query(
      `SELECT block_id, stream_index FROM provisions
       WHERE source_edition_id = $1 AND kind = ''
       ORDER BY stream_index ASC LIMIT 120`,
      [sourceEditionId]
    )
  ).rows;
  const pairs = [];
  for (let i = 0; i < rows.length - 1 && pairs.length < count; i += 1) {
    if (rows[i + 1].stream_index === rows[i].stream_index + 1) {
      pairs.push([rows[i].block_id, rows[i + 1].block_id]);
      i += 2;
    }
  }
  return pairs;
}

test('git-publisher rejects path traversal and non-jurisdiction paths before any Git write or HTTP request', async () => {
  const bareRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-path-'));
  try {
    initBareGitWithSeed(bareRepoDir, path.join(ROOT_DIR, 'jurisdictions', 'provincetown'));
    const commitsBefore = Number(
      execFileSync('git', ['rev-list', '--count', 'refs/heads/main'], { cwd: bareRepoDir, encoding: 'utf8' }).trim()
    );
    const localCfg = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LEX_PUBLISH_MODE: 'local_git',
      LEX_PUBLISH_GIT_DIR: bareRepoDir,
    });
    const ghCfg = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LEX_PUBLISH_MODE: 'github_token',
      LEX_GITHUB_TOKEN: 'ghp_test_unused',
      GITHUB_REPO: 'Town-of-Provincetown/lex',
    });

    const badPaths = [
      '../secret.json',
      'server/app.js',
      '.github/workflows/ci.yml',
      'jurisdictions/provincetown/general-bylaws/../../server/app.js',
      'jurisdictions/provincetown/general-bylaws/manifest.json\0.txt',
      'jurisdictions/provincetown\\general-bylaws\\manifest.json',
      '/jurisdictions/provincetown/general-bylaws/manifest.json',
      'jurisdictions/other-town/general-bylaws/manifest.json',
    ];

    for (const badPath of badPaths) {
      await assert.rejects(
        () =>
          gitPublisher.commitFiles({
            config: localCfg,
            files: [{ path: badPath, content: '{}' }],
            commitMessage: 'Should reject before git write',
          }),
        (err) => err && err.status === 400 && err.code === 'INVALID_ARCHIVE_PATH'
      );

      let fetchCalled = false;
      await assert.rejects(
        () =>
          gitPublisher.commitFiles({
            config: ghCfg,
            files: [{ path: badPath, content: '{}' }],
            commitMessage: 'Should reject before fetch',
            fetchImpl: async () => {
              fetchCalled = true;
              throw new Error('fetch must not be called for invalid archive path');
            },
          }),
        (err) => err && err.status === 400 && err.code === 'INVALID_ARCHIVE_PATH'
      );
      assert.equal(fetchCalled, false, `fetchImpl was called for ${badPath}`);
    }

    const commitsAfter = Number(
      execFileSync('git', ['rev-list', '--count', 'refs/heads/main'], { cwd: bareRepoDir, encoding: 'utf8' }).trim()
    );
    assert.equal(commitsAfter, commitsBefore);
  } finally {
    fs.rmSync(bareRepoDir, { recursive: true, force: true });
  }
});

test('M3 security & privacy: cross-collection escalation blocked (403) and zero private/Rule-Lab/M2 leakage across public history, Git archive, and Lex.html', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_chal_sec_priv');
  const tmpProtoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-sec-proto-'));
  const bareRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-sec-bare-'));
  let srv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool, rootDir: ROOT_DIR });
    initBareGitWithSeed(bareRepoDir, path.join(ROOT_DIR, 'jurisdictions', 'provincetown'));
    fs.cpSync(path.join(ROOT_DIR, 'prototype', 'figures'), path.join(tmpProtoDir, 'figures'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'index.html'), path.join(tmpProtoDir, 'index.html'));
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'Lex.html'), path.join(tmpProtoDir, 'Lex.html'));

    const baseEnv = {
      ...process.env,
      NODE_ENV: 'test',
      LEX_PROTOTYPE_DIR: tmpProtoDir,
      LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
      LEX_PUBLISH_MODE: 'local_git',
      LEX_PUBLISH_GIT_DIR: bareRepoDir,
    };
    const app = createApp({ pool, config: loadConfig(baseEnv), logger: createLogger({ silent: true }) });
    srv = await listenEphemeralApp(app);
    app.locals.config = loadConfig({ ...baseEnv, LEX_ORIGIN: srv.baseUrl });

    const owner = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'sec-owner@provincetown.test', displayName: 'Clerk Owner' });
    const editor = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'sec-editor@provincetown.test', displayName: 'Draft Editor' });
    const reviewer = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'sec-rev@provincetown.test', displayName: 'Reviewer One' });
    const publisher = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'sec-pub@provincetown.test', displayName: 'Publisher One' });
    const scopedPUser = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'sec-p-only@provincetown.test', displayName: 'Scoped P Only' });

    const wsRes = await owner.api('/api/workspaces', { method: 'POST', json: { name: 'Security Probe WS' } });
    const wsId = wsRes.data.workspace.id;
    await inviteAndAccept({ owner, workspaceId: wsId, member: editor, role: 'editor' });
    await inviteAndAccept({ owner, workspaceId: wsId, member: reviewer, role: 'reviewer' });
    await inviteAndAccept({ owner, workspaceId: wsId, member: publisher, role: 'reviewer', capabilities: { public_release: true, publish_amendment: true } });
    await inviteAndAccept({
      owner,
      workspaceId: wsId,
      member: scopedPUser,
      role: 'reader',
      capabilities: {
        collections: {
          p: { approval: true, review: true, public_release: true, certify_amendment: true, publish_amendment: true },
        },
      },
    });

    const [zPair] = await findAdjacentPairs(pool, 'z:2026-06-30', 1);
    const zDoc = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId: wsId,
        collectionCode: 'z',
        sourceEditionId: 'z:2026-06-30',
        title: 'PRIVATE-Z-DRAFT-TITLE-XYZ',
        initialGroups: [{ type: 'group', children: zPair, parent: null, numbering: 'preserve', citation: 'individual' }],
        note: 'z draft',
      },
    });
    const zSub = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: zDoc.data.document.id, proposedNote: 'Public zoning grouping note' },
    });

    // Cross-collection privilege escalation on 'z' by user granted rights ONLY on 'p' -> 403
    const escApprove = await scopedPUser.api(`/api/submissions/${zSub.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: zSub.data.submission.submissionDigest },
    });
    assert.equal(escApprove.status, 403);

    const escReturn = await scopedPUser.api(`/api/submissions/${zSub.data.submission.id}/return`, {
      method: 'POST',
      json: { decisionNote: 'Unauthorized cross-collection return' },
    });
    assert.equal(escReturn.status, 403);

    await reviewer.api(`/api/submissions/${zSub.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: zSub.data.submission.submissionDigest, decisionNote: 'PRIVATE-DECISION-NOTE-Z-XYZ' },
    });

    const escPublish = await scopedPUser.api('/api/publications', {
      method: 'POST',
      json: { submissionId: zSub.data.submission.id, idempotencyKey: 'esc-pub-z' },
    });
    assert.equal(escPublish.status, 403);

    // Legitimate publisher publishes 'z'
    const zPub = await publisher.api('/api/publications', {
      method: 'POST',
      json: { submissionId: zSub.data.submission.id, idempotencyKey: 'legit-pub-z' },
    });
    assert.equal(zPub.status, 201);
    assert.equal(zPub.data.job.status, 'verified');

    // Enacted amendment + Rule Lab scenario + assessment + M2 export package privacy check
    const v1Pdf = getFixtureV1PdfBuffer();
    const imp = await owner.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId: wsId,
        regulationCode: '555 CMR 3.00',
        ruleStatus: 'proposed',
        isLatestApplicable: true,
        officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        editionDate: '2026-09-20',
        retrievedAt: '2026-09-30T16:42:44Z',
        pdfBase64: v1Pdf.toString('base64'),
      },
    });
    const baselineId = imp.data.edition.id;
    await owner.api(`/api/baselines/${baselineId}/confirm`, { method: 'POST', json: { confirmationNote: 'ok' } });

    const scenRes = await editor.api('/api/rule-lab/scenarios', {
      method: 'POST',
      json: {
        workspaceId: wsId,
        baselineEditionId: baselineId,
        title: 'PRIVATE-RULE-LAB-SCENARIO-XYZ',
        facts: { summary: 'Facts' },
        citedProvisions: [{ anchorKey: '4-1-1', citation: '4-1-1' }],
      },
    });
    const scenarioId = scenRes.data.scenario.id;

    const draftRes = await editor.api('/api/amendments', {
      method: 'POST',
      json: { workspaceId: wsId, baselineEditionId: baselineId, name: 'PRIVATE-M2-DRAFT-NAME-XYZ' },
    });
    const draft = draftRes.data.draft;
    const prov307 = draftRes.data.currentRevision.provisions.find((p) => p.baselineAnchorKey === '3.07');
    const adoptedText = '4-1-1. Annual Town Meeting. Held in April per 2027 ATM Art. 55.';
    const rev2Res = await editor.api(`/api/amendments/${draft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'sec-rev2',
        summaryNote: 'v2',
        operations: [{ type: 'replace', provisionUid: prov307.provisionUid, text: adoptedText, rationale: 'r' }],
      },
    });
    const rev2 = rev2Res.data.revision;

    const assRes = await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId,
        targetType: 'draft_revision',
        baselineEditionId: baselineId,
        draftId: draft.id,
        revisionId: rev2.id,
        assessmentState: 'assessed',
        outcomeLabel: 'Pass',
        reviewerNotes: 'PRIVATE-ASSESSMENT-NOTES-XYZ',
      },
    });
    const assessmentId = assRes.data.assessment.id;

    await reviewer.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: { revisionId: rev2.id, approvalNote: 'PRIVATE-APPROVAL-NOTE-XYZ' },
    });
    const expRes = await editor.api(`/api/amendments/${draft.id}/export`, {
      method: 'POST',
      json: { requireApproved: true },
    });
    assert.equal(expRes.status, 201);

    const eaRes = await editor.api('/api/enacted-amendments', {
      method: 'POST',
      json: {
        workspaceId: wsId,
        collectionCode: 'g',
        draftId: draft.id,
        targetEditionDate: '2027-09-01',
        approvalDate: '2027-04-10',
        effectiveDate: '2027-09-01',
        enactingAuthority: '2027 ATM Art. 55',
        voteRecord: 'Unanimous',
        sourceEvidence: { documentTitle: 'Vote Art. 55', redistributionStatus: 'confirmed_public_record' },
        adoptedProvisions: [{ operation: 'modify', provisionNum: '4-1-1', draftProvisionUid: prov307.provisionUid, text: adoptedText }],
        idempotencyKey: 'sec-ea-1',
      },
    });
    const eaId = eaRes.data.enactedAmendment.id;

    // Cross-collection escalation on certify/publish enacted amendment on 'g' -> 403
    const escCert = await scopedPUser.api(`/api/enacted-amendments/${eaId}/certify`, { method: 'POST', json: {} });
    assert.equal(escCert.status, 403);

    await reviewer.api(`/api/enacted-amendments/${eaId}/certify`, {
      method: 'POST',
      json: { certificationNote: 'PRIVATE-CERT-NOTE-XYZ' },
    });
    const escPubEa = await scopedPUser.api('/api/publications', {
      method: 'POST',
      json: { targetType: 'amendment', enactedAmendmentId: eaId, idempotencyKey: 'esc-pub-ea' },
    });
    assert.equal(escPubEa.status, 403);

    const eaPub = await publisher.api('/api/publications', {
      method: 'POST',
      json: { targetType: 'amendment', enactedAmendmentId: eaId, idempotencyKey: 'legit-pub-ea' },
    });
    assert.equal(eaPub.status, 201);
    assert.equal(eaPub.data.job.status, 'verified');

    const inspectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-sec-inspect-'));
    try {
      gitPublisher.exportArchiveFromLocalGit({
        config: app.locals.config,
        commitSha: eaPub.data.job.resultGitCommit,
        destRootDir: inspectDir,
      });
      const edJson = fs.readFileSync(path.join(inspectDir, 'jurisdictions/provincetown/general-bylaws/editions/2027-09-01/edition.json'), 'utf8');
      const idxJson = fs.readFileSync(path.join(inspectDir, 'jurisdictions/provincetown/general-bylaws/editions/2027-09-01/provisions-index.json'), 'utf8');
      const amendJson = fs.readFileSync(path.join(inspectDir, `jurisdictions/provincetown/general-bylaws/amendments/${eaId}.json`), 'utf8');
      const lexHtml = fs.readFileSync(path.join(tmpProtoDir, 'Lex.html'), 'utf8');
      const sharedDataJson = JSON.stringify(publicationService.extractSharedDataFromHtml(lexHtml));
      const pubHist = await (await fetch(`${srv.baseUrl}/api/public/history`)).text();

      const secrets = [
        'PRIVATE-Z-DRAFT-TITLE-XYZ',
        'PRIVATE-DECISION-NOTE-Z-XYZ',
        'PRIVATE-RULE-LAB-SCENARIO-XYZ',
        'PRIVATE-M2-DRAFT-NAME-XYZ',
        'PRIVATE-ASSESSMENT-NOTES-XYZ',
        'PRIVATE-APPROVAL-NOTE-XYZ',
        'PRIVATE-CERT-NOTE-XYZ',
        'sec-editor@provincetown.test',
        'sec-rev@provincetown.test',
        'sec-pub@provincetown.test',
        scenarioId,
        assessmentId,
        expRes.data.exportPackage.id,
        draft.id,
      ];

      for (const [label, blob] of [
        ['GET /api/public/history', pubHist],
        ['edition.json', edJson],
        ['provisions-index.json', idxJson],
        ['amendments/<id>.json', amendJson],
        ['Lex.html SHARED_DATA', sharedDataJson],
      ]) {
        for (const secret of secrets) {
          assert.equal(blob.includes(secret), false, `Private value "${secret}" leaked in ${label}`);
        }
        assert.equal(
          /scenarioId|assessmentId|decisionNote|decision_note|certificationNote|certification_note|exportPackage/i.test(blob),
          false,
          `Private field key leaked in ${label}`
        );
      }
    } finally {
      fs.rmSync(inspectDir, { recursive: true, force: true });
    }
  } finally {
    if (srv) await srv.close();
    fs.rmSync(tmpProtoDir, { recursive: true, force: true });
    fs.rmSync(bareRepoDir, { recursive: true, force: true });
    await cleanup();
  }
});

test('concurrency regression (#17): simultaneous duplicate idempotencyKeys on POST /api/publications must return [200, 201] for the same job, never 409 or 500', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_chal_conc_pub');
  const tmpProtoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-conc-pub-proto-'));
  const bareRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-conc-pub-bare-'));
  let srv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool, rootDir: ROOT_DIR });
    initBareGitWithSeed(bareRepoDir, path.join(ROOT_DIR, 'jurisdictions', 'provincetown'));
    fs.cpSync(path.join(ROOT_DIR, 'prototype', 'figures'), path.join(tmpProtoDir, 'figures'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'index.html'), path.join(tmpProtoDir, 'index.html'));
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'Lex.html'), path.join(tmpProtoDir, 'Lex.html'));

    const baseEnv = {
      ...process.env,
      NODE_ENV: 'test',
      LEX_PROTOTYPE_DIR: tmpProtoDir,
      LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
      LEX_PUBLISH_MODE: 'local_git',
      LEX_PUBLISH_GIT_DIR: bareRepoDir,
    };
    const app = createApp({ pool, config: loadConfig(baseEnv), logger: createLogger({ silent: true }) });
    srv = await listenEphemeralApp(app);
    app.locals.config = loadConfig({ ...baseEnv, LEX_ORIGIN: srv.baseUrl });

    const owner = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'cpub-owner@provincetown.test', displayName: 'Clerk Owner' });
    const editor = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'cpub-editor@provincetown.test', displayName: 'Draft Editor' });
    const reviewer = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'cpub-rev@provincetown.test', displayName: 'Reviewer One' });
    const pub1 = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'cpub-pub1@provincetown.test', displayName: 'Publisher One' });
    const pub2 = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'cpub-pub2@provincetown.test', displayName: 'Publisher Two' });

    const wsRes = await owner.api('/api/workspaces', { method: 'POST', json: { name: 'Conc Pub WS' } });
    const wsId = wsRes.data.workspace.id;
    await inviteAndAccept({ owner, workspaceId: wsId, member: editor, role: 'editor' });
    await inviteAndAccept({ owner, workspaceId: wsId, member: reviewer, role: 'reviewer' });
    await inviteAndAccept({ owner, workspaceId: wsId, member: pub1, role: 'reviewer', capabilities: { public_release: true } });
    await inviteAndAccept({ owner, workspaceId: wsId, member: pub2, role: 'reviewer', capabilities: { public_release: true } });

    const collections = [
      ['g', 'g:2026-10-05'],
      ['p', 'p:2026-11-09'],
      ['h', 'h:2022-05-09'],
      ['z', 'z:2026-06-30'],
    ];
    for (const [col, seId] of collections) {
      const [pair] = await findAdjacentPairs(pool, seId, 1);
      const doc = await editor.api('/api/documents', {
        method: 'POST',
        json: {
          scopeType: 'workspace',
          workspaceId: wsId,
          collectionCode: col,
          sourceEditionId: seId,
          title: `Conc Pub ${col}`,
          initialGroups: [{ type: 'group', children: pair, parent: null, numbering: 'preserve', citation: 'individual' }],
          note: col,
        },
      });
      const sub = await editor.api('/api/submissions', {
        method: 'POST',
        json: { documentId: doc.data.document.id, proposedNote: `Concurrent pub ${col}` },
      });
      await reviewer.api(`/api/submissions/${sub.data.submission.id}/approve`, {
        method: 'POST',
        json: { expectedDigest: sub.data.submission.submissionDigest },
      });

      const key = `concurrent-dup-pub-${col}`;
      const [pubA, pubB] = await Promise.all([
        pub1.api('/api/publications', {
          method: 'POST',
          json: { submissionId: sub.data.submission.id, idempotencyKey: key },
        }),
        pub2.api('/api/publications', {
          method: 'POST',
          json: { submissionId: sub.data.submission.id, idempotencyKey: key },
        }),
      ]);
      assert.deepEqual(
        [pubA.status, pubB.status].sort((a, b) => a - b),
        [200, 201],
        `Unexpected statuses for concurrent duplicate idempotencyKey on ${col}: ${pubA.status} (${JSON.stringify(pubA.data)}) vs ${pubB.status} (${JSON.stringify(pubB.data)})`
      );
      assert.equal(pubA.data.job.id, pubB.data.job.id);
    }
  } finally {
    if (srv) await srv.close();
    fs.rmSync(tmpProtoDir, { recursive: true, force: true });
    fs.rmSync(bareRepoDir, { recursive: true, force: true });
    await cleanup();
  }
});

test('concurrency regression (#15): simultaneous duplicate idempotencyKeys on POST /api/submissions/reverse must return [200, 201], never 500', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_chal_conc_rev');
  const tmpProtoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-conc-rev-proto-'));
  const bareRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-conc-rev-bare-'));
  let srv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool, rootDir: ROOT_DIR });
    initBareGitWithSeed(bareRepoDir, path.join(ROOT_DIR, 'jurisdictions', 'provincetown'));
    fs.cpSync(path.join(ROOT_DIR, 'prototype', 'figures'), path.join(tmpProtoDir, 'figures'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'index.html'), path.join(tmpProtoDir, 'index.html'));
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'Lex.html'), path.join(tmpProtoDir, 'Lex.html'));

    const baseEnv = {
      ...process.env,
      NODE_ENV: 'test',
      LEX_PROTOTYPE_DIR: tmpProtoDir,
      LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
      LEX_PUBLISH_MODE: 'local_git',
      LEX_PUBLISH_GIT_DIR: bareRepoDir,
    };
    const app = createApp({ pool, config: loadConfig(baseEnv), logger: createLogger({ silent: true }) });
    srv = await listenEphemeralApp(app);
    app.locals.config = loadConfig({ ...baseEnv, LEX_ORIGIN: srv.baseUrl });

    const owner = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'crev-owner@provincetown.test', displayName: 'Clerk Owner' });
    const editor = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'crev-editor@provincetown.test', displayName: 'Draft Editor' });
    const reviewer = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'crev-rev@provincetown.test', displayName: 'Reviewer One' });
    const pub = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'crev-pub@provincetown.test', displayName: 'Publisher One' });

    const wsRes = await owner.api('/api/workspaces', { method: 'POST', json: { name: 'Conc Rev WS' } });
    const wsId = wsRes.data.workspace.id;
    await inviteAndAccept({ owner, workspaceId: wsId, member: editor, role: 'editor' });
    await inviteAndAccept({ owner, workspaceId: wsId, member: reviewer, role: 'reviewer' });
    await inviteAndAccept({ owner, workspaceId: wsId, member: pub, role: 'reviewer', capabilities: { public_release: true } });

    const [gPair] = await findAdjacentPairs(pool, 'g:2026-10-05', 1);
    const doc = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId: wsId,
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        title: 'Rev Base Doc',
        initialGroups: [{ type: 'group', children: gPair, parent: null, numbering: 'preserve', citation: 'individual' }],
        note: 'g',
      },
    });
    const sub = await editor.api('/api/submissions', { method: 'POST', json: { documentId: doc.data.document.id, proposedNote: 'Seed rev' } });
    await reviewer.api(`/api/submissions/${sub.data.submission.id}/approve`, { method: 'POST', json: { expectedDigest: sub.data.submission.submissionDigest } });
    const pubRes = await pub.api('/api/publications', { method: 'POST', json: { submissionId: sub.data.submission.id, idempotencyKey: 'seed-rev-pub' } });
    assert.equal(pubRes.status, 201);
    const headSha = pubRes.data.job.resultRevisionSha;

    const [revA, revB] = await Promise.all([
      editor.api('/api/submissions/reverse', {
        method: 'POST',
        json: {
          workspaceId: wsId,
          collectionCode: 'g',
          targetRevisionSha: headSha,
          expectedBaseSha: headSha,
          proposedNote: 'Concurrent reversal',
          idempotencyKey: 'concurrent-dup-rev-key',
        },
      }),
      editor.api('/api/submissions/reverse', {
        method: 'POST',
        json: {
          workspaceId: wsId,
          collectionCode: 'g',
          targetRevisionSha: headSha,
          expectedBaseSha: headSha,
          proposedNote: 'Concurrent reversal',
          idempotencyKey: 'concurrent-dup-rev-key',
        },
      }),
    ]);
    assert.deepEqual([revA.status, revB.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(revA.data.submission.id, revB.data.submission.id);
  } finally {
    if (srv) await srv.close();
    fs.rmSync(tmpProtoDir, { recursive: true, force: true });
    fs.rmSync(bareRepoDir, { recursive: true, force: true });
    await cleanup();
  }
});

test('concurrency regression (#20): simultaneous duplicate idempotencyKeys on POST /api/enacted-amendments must return [200, 201], never 500', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_chal_conc_ea');
  let srv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool, rootDir: ROOT_DIR });
    const app = createApp({ pool, config: loadConfig({ ...process.env, NODE_ENV: 'test' }), logger: createLogger({ silent: true }) });
    srv = await listenEphemeralApp(app);
    app.locals.config = loadConfig({ ...process.env, NODE_ENV: 'test', LEX_ORIGIN: srv.baseUrl });

    const owner = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'cea-owner@provincetown.test', displayName: 'Clerk Owner' });
    const editor = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'cea-editor@provincetown.test', displayName: 'Draft Editor' });
    const wsRes = await owner.api('/api/workspaces', { method: 'POST', json: { name: 'Conc EA WS' } });
    const wsId = wsRes.data.workspace.id;
    await inviteAndAccept({ owner, workspaceId: wsId, member: editor, role: 'editor' });

    for (const [idx, col] of ['g', 'p', 'h', 'z'].entries()) {
      const key = `concurrent-dup-ea-key-${col}`;
      const [eaA, eaB] = await Promise.all([
        editor.api('/api/enacted-amendments', {
          method: 'POST',
          json: {
            workspaceId: wsId,
            collectionCode: col,
            targetEditionDate: `2027-05-0${idx + 1}`,
            enactingAuthority: 'Town Meeting',
            sourceEvidence: { documentTitle: 'Vote' },
            adoptedProvisions: [{ operation: 'modify', provisionNum: '1-1', text: '1-1 Updated' }],
            idempotencyKey: key,
          },
        }),
        editor.api('/api/enacted-amendments', {
          method: 'POST',
          json: {
            workspaceId: wsId,
            collectionCode: col,
            targetEditionDate: `2027-05-0${idx + 1}`,
            enactingAuthority: 'Town Meeting',
            sourceEvidence: { documentTitle: 'Vote' },
            adoptedProvisions: [{ operation: 'modify', provisionNum: '1-1', text: '1-1 Updated' }],
            idempotencyKey: key,
          },
        }),
      ]);
      assert.deepEqual(
        [eaA.status, eaB.status].sort((a, b) => a - b),
        [200, 201],
        `Unexpected statuses on ${col}: ${eaA.status} (${JSON.stringify(eaA.data)}) vs ${eaB.status} (${JSON.stringify(eaB.data)})`
      );
      assert.equal(eaA.data.enactedAmendment.id, eaB.data.enactedAmendment.id);
    }
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});

test('privacy regression: publisher with empty displayName must never commit user.email into Git history or poison reader verification', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_chal_noname_email');
  const tmpProtoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-noname-proto-'));
  const bareRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-chal-noname-bare-'));
  let srv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool, rootDir: ROOT_DIR });
    initBareGitWithSeed(bareRepoDir, path.join(ROOT_DIR, 'jurisdictions', 'provincetown'));
    fs.cpSync(path.join(ROOT_DIR, 'prototype', 'figures'), path.join(tmpProtoDir, 'figures'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'index.html'), path.join(tmpProtoDir, 'index.html'));
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'Lex.html'), path.join(tmpProtoDir, 'Lex.html'));

    const baseEnv = {
      ...process.env,
      NODE_ENV: 'test',
      LEX_PROTOTYPE_DIR: tmpProtoDir,
      LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
      LEX_PUBLISH_MODE: 'local_git',
      LEX_PUBLISH_GIT_DIR: bareRepoDir,
    };
    const app = createApp({ pool, config: loadConfig(baseEnv), logger: createLogger({ silent: true }) });
    srv = await listenEphemeralApp(app);
    app.locals.config = loadConfig({ ...baseEnv, LEX_ORIGIN: srv.baseUrl });

    const owner = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'nn-owner@provincetown.test', displayName: 'Clerk Owner' });
    const editor = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'nn-editor@provincetown.test', displayName: 'Draft Editor' });
    const noNamePub = await createAndSignInUser({ pool, baseUrl: srv.baseUrl, email: 'secret-noname@provincetown-ma.gov', displayName: '' });

    const wsRes = await owner.api('/api/workspaces', { method: 'POST', json: { name: 'NoName WS' } });
    const wsId = wsRes.data.workspace.id;
    await inviteAndAccept({ owner, workspaceId: wsId, member: editor, role: 'editor' });
    await inviteAndAccept({ owner, workspaceId: wsId, member: noNamePub, role: 'reviewer', capabilities: { public_release: true } });

    const [zPair] = await findAdjacentPairs(pool, 'z:2026-06-30', 1);
    const zDoc = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId: wsId,
        collectionCode: 'z',
        sourceEditionId: 'z:2026-06-30',
        title: 'NoName Test Doc',
        initialGroups: [{ type: 'group', children: zPair, parent: null, numbering: 'preserve', citation: 'individual' }],
        note: 'z',
      },
    });
    const zSub = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: zDoc.data.document.id, proposedNote: 'Test publication attribution' },
    });
    await owner.api(`/api/submissions/${zSub.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: zSub.data.submission.submissionDigest },
    });

    const pubRes = await noNamePub.api('/api/publications', {
      method: 'POST',
      json: { submissionId: zSub.data.submission.id, idempotencyKey: 'noname-pub-1' },
    });
    assert.equal(pubRes.status, 201);
    assert.equal(pubRes.data.job.status, 'verified');

    const gitShow = execFileSync('git', ['show', pubRes.data.job.resultGitCommit], { cwd: bareRepoDir, encoding: 'utf8' });
    assert.equal(gitShow.includes('secret-noname@provincetown-ma.gov'), false, 'User email must never be committed to Git');
  } finally {
    if (srv) await srv.close();
    fs.rmSync(tmpProtoDir, { recursive: true, force: true });
    fs.rmSync(bareRepoDir, { recursive: true, force: true });
    await cleanup();
  }
});
