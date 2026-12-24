'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword } = require('../../server/lib/crypto');
const { runMigrations } = require('../../server/db/migrate');
const { seedDatabase } = require('../../server/seed/seed');
const gitPublisher = require('../../server/services/git-publisher');
const publicationService = require('../../server/services/publication-service');
const { createEphemeralDb } = require('../db/test-helper');

const ROOT_DIR = path.resolve(__dirname, '../..');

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
  const password = 'StrongPublishPassword123!';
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
    async api(reqPath, { method = 'GET', json, includeCsrf = true } = {}) {
      const headers = { cookie };
      if (json !== undefined) headers['content-type'] = 'application/json';
      if (includeCsrf && method !== 'GET') headers['x-csrf-token'] = body.csrfToken;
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

async function addMember({ owner, workspaceId, email, role, capabilities }) {
  const inv = await owner.api(`/api/workspaces/${workspaceId}/invitations`, {
    method: 'POST',
    json: { email, role, ...(capabilities ? { capabilities } : {}) },
  });
  assert.equal(inv.status, 201);
  return inv.data;
}

function initBareRepoWithJurisdiction(bareDir, seedDir) {
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', bareDir]);
  const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-seed-wt-'));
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
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpWt, encoding: 'utf8' }).trim();
  } finally {
    fs.rmSync(tmpWt, { recursive: true, force: true });
  }
}

function createMockGithubServer({ expectedAppId, publicKeyPem, initialHeadSha }) {
  const state = {
    headSha: initialHeadSha,
    commits: new Map([[initialHeadSha, { treeSha: 'tree-initial-0001' }]]),
    trees: [],
    refPatchRequests: [],
    failAuth: false,
    forceConflictOnRefPatch: false,
    issuedTokens: [],
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const jsonBody = rawBody ? JSON.parse(rawBody) : null;
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (req.method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(req.url)) {
        if (state.failAuth) return send(401, { message: 'Bad credentials' });
        const auth = req.headers.authorization || '';
        const jwt = auth.replace(/^Bearer\s+/i, '');
        const [hdrB64, payB64, sigB64] = jwt.split('.');
        if (!hdrB64 || !payB64 || !sigB64) return send(401, { message: 'Invalid JWT' });
        const verifier = crypto.createVerify('RSA-SHA256');
        verifier.update(`${hdrB64}.${payB64}`);
        verifier.end();
        if (!verifier.verify(publicKeyPem, Buffer.from(sigB64, 'base64url'))) {
          return send(401, { message: 'Invalid JWT signature' });
        }
        const payload = JSON.parse(Buffer.from(payB64, 'base64url').toString('utf8'));
        if (String(payload.iss) !== String(expectedAppId)) {
          return send(401, { message: 'Wrong app iss' });
        }
        const tok = `ghs_mock_${crypto.randomBytes(8).toString('hex')}`;
        state.issuedTokens.push(tok);
        return send(201, { token: tok });
      }

      const auth = req.headers.authorization || '';
      if (state.failAuth || !auth.startsWith('Bearer ')) {
        return send(401, { message: 'Unauthorized' });
      }

      if (req.method === 'GET' && req.url === '/repos/Town-of-Provincetown/lex/git/ref/heads/production') {
        return send(200, { object: { sha: state.headSha } });
      }

      const commitMatch = req.url.match(/^\/repos\/Town-of-Provincetown\/lex\/git\/commits\/([^/]+)$/);
      if (req.method === 'GET' && commitMatch) {
        const entry = state.commits.get(commitMatch[1]);
        if (!entry) return send(404, { message: 'Commit not found' });
        return send(200, { sha: commitMatch[1], tree: { sha: entry.treeSha } });
      }

      if (req.method === 'POST' && req.url === '/repos/Town-of-Provincetown/lex/git/trees') {
        const treeSha = `tree_${crypto.randomBytes(8).toString('hex')}`;
        state.trees.push({ treeSha, tree: jsonBody.tree });
        return send(201, { sha: treeSha });
      }

      if (req.method === 'POST' && req.url === '/repos/Town-of-Provincetown/lex/git/commits') {
        const commitSha = crypto.createHash('sha1').update(JSON.stringify(jsonBody) + Date.now()).digest('hex');
        state.commits.set(commitSha, { treeSha: jsonBody.tree, parents: jsonBody.parents });
        return send(201, { sha: commitSha });
      }

      if (req.method === 'PATCH' && req.url === '/repos/Town-of-Provincetown/lex/git/refs/heads/production') {
        state.refPatchRequests.push(jsonBody);
        if (jsonBody.force !== false) {
          return send(422, { message: 'Force updates prohibited' });
        }
        if (state.forceConflictOnRefPatch) {
          return send(422, { message: 'Update is not a fast forward' });
        }
        state.headSha = jsonBody.sha;
        return send(200, { object: { sha: state.headSha } });
      }

      return send(404, { message: `Unhandled ${req.method} ${req.url}` });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        state,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('config publish mode resolution and disabled capabilities guard', () => {
  const disabled = loadConfig({ NODE_ENV: 'test' });
  assert.equal(disabled.publish.mode, 'disabled');
  assert.equal(disabled.publish.configured, false);
  assert.deepEqual(gitPublisher.getCapabilities(disabled), {
    configured: false,
    mode: 'disabled',
    reason: 'Public release channel credentials are not configured on this server.',
  });

  const localCfg = loadConfig({
    NODE_ENV: 'test',
    LEX_PUBLISH_GIT_DIR: '/tmp/lex-bare.git',
  });
  assert.equal(localCfg.publish.mode, 'local_git');
  assert.equal(localCfg.publish.configured, true);
  assert.equal(localCfg.publish.githubBranch, 'main');

  const tokenCfg = loadConfig({
    NODE_ENV: 'test',
    LEX_GITHUB_TOKEN: 'ghp_test_token',
    GITHUB_REPO: 'Town-of-Provincetown/lex',
    LEX_PUBLISH_GIT_DIR: '/tmp/lex-bare.git',
  });
  assert.equal(tokenCfg.publish.mode, 'github_token');
  assert.equal(tokenCfg.publish.githubBranch, 'production');

  const appCfg = loadConfig({
    NODE_ENV: 'test',
    GITHUB_APP_ID: '12345',
    GITHUB_APP_PRIVATE_KEY: 'pem',
    GITHUB_INSTALLATION_ID: '67890',
    GITHUB_REPO: 'Town-of-Provincetown/lex',
    LEX_GITHUB_TOKEN: 'ghp_test_token',
  });
  assert.equal(appCfg.publish.mode, 'github_app');
  assert.equal(appCfg.publish.githubBranch, 'production');
  assert.equal(loadConfig({ GITHUB_BRANCH: ' staging ' }).publish.githubBranch, 'staging');

  assert.throws(
    () => loadConfig({ NODE_ENV: 'test', LEX_PUBLISH_MODE: 'bogus_mode' }),
    /Invalid LEX_PUBLISH_MODE/
  );
  assert.throws(
    () => gitPublisher.assertAllowedArchivePath('server/index.js'),
    /Disallowed publication path/
  );
  assert.throws(
    () => gitPublisher.assertAllowedArchivePath('jurisdictions/provincetown/../secret.json'),
    /Disallowed publication path/
  );
});

test('publications (#17): pre-commit guards, local_git publish, fresh-reader verification, public history, and verification flag reverification', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_publications_local');
  const tmpProtoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-proto-out-'));
  const bareRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-bare-repo-'));
  let srv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool });

    const initialGitSha = initBareRepoWithJurisdiction(
      bareRepoDir,
      path.join(ROOT_DIR, 'jurisdictions', 'provincetown')
    );

    // Copy initial built reader into isolated temp prototype directory
    fs.cpSync(path.join(ROOT_DIR, 'prototype', 'figures'), path.join(tmpProtoDir, 'figures'), {
      recursive: true,
    });
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'index.html'), path.join(tmpProtoDir, 'index.html'));
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'Lex.html'), path.join(tmpProtoDir, 'Lex.html'));

    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LEX_PROTOTYPE_DIR: tmpProtoDir,
      LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
      LEX_PUBLISH_MODE: 'local_git',
      LEX_PUBLISH_GIT_DIR: bareRepoDir,
    });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);
    app.locals.config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LEX_ORIGIN: srv.baseUrl,
      LEX_PROTOTYPE_DIR: tmpProtoDir,
      LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
      LEX_PUBLISH_MODE: 'local_git',
      LEX_PUBLISH_GIT_DIR: bareRepoDir,
    });

    const owner = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'pub-owner@provincetown.test',
      displayName: 'Clerk Owner',
    });
    const editor = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'pub-editor@provincetown.test',
      displayName: 'Alex Editor',
    });
    const reviewer = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'pub-reviewer@provincetown.test',
      displayName: 'Morgan Reviewer',
    });
    const publisher = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'pub-publisher@provincetown.test',
      displayName: 'Taylor Publisher',
    });

    const wsRes = await owner.api('/api/workspaces', {
      method: 'POST',
      json: {
        name: 'Publication Test Team',
        releasePolicy: {
          allowSelfApproval: false,
          requireSeparatePublisher: true,
          requireSeparateAmendmentCertifier: true,
        },
      },
    });
    assert.equal(wsRes.status, 201);
    const workspaceId = wsRes.data.workspace.id;

    const acceptToken = async (memberUser, inviteUrl) => {
      const token = inviteUrl.split('#invite/')[1];
      const res = await memberUser.api('/api/invitations/accept', { method: 'POST', json: { token } });
      assert.equal(res.status, 200);
    };
    const ws2Res = await owner.api('/api/workspaces', {
      method: 'POST',
      json: {
        name: 'Live Publication Team',
        releasePolicy: { allowSelfApproval: false, requireSeparatePublisher: true },
      },
    });
    const liveWsId = ws2Res.data.workspace.id;
    const invEd = await addMember({ owner, workspaceId: liveWsId, email: editor.user.email, role: 'editor' });
    const invRev = await addMember({ owner, workspaceId: liveWsId, email: reviewer.user.email, role: 'reviewer' });
    const invPub = await addMember({
      owner,
      workspaceId: liveWsId,
      email: publisher.user.email,
      role: 'reviewer',
      capabilities: { public_release: true, publish_amendment: true },
    });
    await acceptToken(editor, invEd.inviteUrl);
    await acceptToken(reviewer, invRev.inviteUrl);
    await acceptToken(publisher, invPub.inviteUrl);

    // Check capabilities endpoint
    const capRes = await publisher.api('/api/publications/capabilities');
    assert.equal(capRes.status, 200);
    assert.deepEqual(capRes.data, { configured: true, mode: 'local_git', reason: null });

    // Create two workspace Structure documents on collection 'g' using real g/4-2-1 motion blocks
    const motionBlocksRes = await pool.query(
      `SELECT block_id, stream_index FROM provisions
       WHERE source_edition_id = 'g:2026-10-05' AND owner_num = '4-2-1' AND provision_num IS NULL
       ORDER BY stream_index ASC
       LIMIT 8`
    );
    assert.equal(motionBlocksRes.rowCount, 8);
    const motionIds = motionBlocksRes.rows.map((r) => r.block_id);

    const doc1Res = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId: liveWsId,
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        title: 'PRIVATE-DRAFT-TITLE-4-2-1-MOTIONS',
        initialGroups: [
          {
            type: 'ol',
            children: motionIds,
            parent: '4-2-1',
            numbering: 'preserve',
            citation: 'parent',
          },
        ],
        note: 'Initial draft',
      },
    });
    assert.equal(doc1Res.status, 201);
    const doc1Id = doc1Res.data.document.id;

    // Second draft on 'g' to verify cross-document base_advanced invalidation on publish
    const p2BlocksRes = await pool.query(
      `SELECT block_id, stream_index FROM provisions
       WHERE source_edition_id = 'g:2026-10-05' AND (owner_num IS NULL OR owner_num <> '4-2-1') AND kind = ''
       ORDER BY stream_index ASC
       LIMIT 40`
    );
    let gAdjPair = null;
    for (let i = 0; i < p2BlocksRes.rows.length - 1; i += 1) {
      if (p2BlocksRes.rows[i + 1].stream_index === p2BlocksRes.rows[i].stream_index + 1) {
        gAdjPair = [p2BlocksRes.rows[i].block_id, p2BlocksRes.rows[i + 1].block_id];
        break;
      }
    }
    assert.ok(gAdjPair);
    const doc2Res = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId: liveWsId,
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        title: 'PRIVATE-OTHER-DRAFT-4-3-1',
        initialGroups: [
          {
            type: 'group',
            children: gAdjPair,
            parent: null,
            numbering: 'preserve',
            citation: 'individual',
          },
        ],
        note: 'Second draft',
      },
    });
    assert.equal(doc2Res.status, 201);
    const sub2Res = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: doc2Res.data.document.id, proposedNote: 'Pending second draft' },
    });
    assert.equal(sub2Res.status, 201);

    // Submit doc1 for review
    const sub1Res = await editor.api('/api/submissions', {
      method: 'POST',
      json: {
        documentId: doc1Id,
        proposedNote: 'Group Town Meeting motions under 4-2-1 as ordered list',
        idempotencyKey: 'sub-421-1',
      },
    });
    assert.equal(sub1Res.status, 201);
    const sub1Id = sub1Res.data.submission.id;

    // Cannot publish unapproved submission (409)
    const unapprovedPub = await publisher.api('/api/publications', {
      method: 'POST',
      json: {
        submissionId: sub1Id,
        idempotencyKey: 'pub-unapproved',
      },
    });
    assert.equal(unapprovedPub.status, 409);
    assert.equal(
      execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: bareRepoDir, encoding: 'utf8' }).trim(),
      initialGitSha
    );

    // Approve doc1 submission with private decisionNote
    const app1Res = await reviewer.api(`/api/submissions/${sub1Id}/approve`, {
      method: 'POST',
      json: {
        expectedDigest: sub1Res.data.submission.submissionDigest,
        decisionNote: 'SECRET-DECISION-NOTE-DO-NOT-LEAK',
      },
    });
    assert.equal(app1Res.status, 200);

    // Separation-of-duties: approver (reviewer) cannot publish even if given public_release? Give owner vs reviewer check:
    const sepPub = await editor.api('/api/publications', {
      method: 'POST',
      json: { submissionId: sub1Id, idempotencyKey: 'pub-sep-editor' },
    });
    assert.equal(sepPub.status, 403);

    // Give reviewer temporary public_release to verify separation from decided_by
    await owner.api(`/api/workspaces/${liveWsId}/members/${reviewer.user.id}`, {
      method: 'PATCH',
      json: { capabilities: { public_release: true } },
    });
    const approverPub = await reviewer.api('/api/publications', {
      method: 'POST',
      json: { submissionId: sub1Id, idempotencyKey: 'pub-sep-approver' },
    });
    assert.equal(approverPub.status, 403);

    // Stale expectedGitCommit rejected BEFORE git write (409)
    const staleGitPub = await publisher.api('/api/publications', {
      method: 'POST',
      json: {
        submissionId: sub1Id,
        expectedBaseSha: null,
        expectedGitCommit: '0000000000000000000000000000000000000000',
        idempotencyKey: 'pub-stale-git',
      },
    });
    assert.equal(staleGitPub.status, 409);

    // Publish cleanly via separate publisher
    const pubRes = await publisher.api('/api/publications', {
      method: 'POST',
      json: {
        submissionId: sub1Id,
        expectedBaseSha: null,
        expectedGitCommit: initialGitSha,
        idempotencyKey: 'pub-421-live',
      },
    });
    assert.equal(pubRes.status, 201);
    const job = pubRes.data.job;
    assert.equal(job.status, 'verified');
    assert.equal(job.committedUnverified, false);
    assert.ok(job.resultRevisionSha);
    assert.ok(job.resultGitCommit && job.resultGitCommit !== initialGitSha);
    assert.ok(job.verifiedUrl && job.verifiedUrl.includes('/Lex.html'));

    // Idempotent replay returns 200 with same job without second commit
    const replayRes = await publisher.api('/api/publications', {
      method: 'POST',
      json: {
        submissionId: sub1Id,
        idempotencyKey: 'pub-421-live',
      },
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.data.job.id, job.id);

    // Verify bare repo commit touched ONLY jurisdictions/provincetown/** and leaked zero private fields
    const changedFiles = execFileSync(
      'git',
      ['diff-tree', '--no-commit-id', '--name-only', '-r', job.resultGitCommit],
      { cwd: bareRepoDir, encoding: 'utf8' }
    )
      .trim()
      .split(/\r?\n/);
    assert.ok(changedFiles.length >= 3);
    for (const f of changedFiles) {
      assert.match(f, /^jurisdictions\/provincetown\/general-bylaws\//);
    }

    // Verify fresh anonymous Lex.html contains updated head and zero private leaks
    const anonHtmlRes = await fetch(`${srv.baseUrl}/Lex.html`);
    assert.equal(anonHtmlRes.status, 200);
    const anonHtml = await anonHtmlRes.text();
    const sharedData = publicationService.extractSharedDataFromHtml(anonHtml);
    assert.equal(sharedData.g.head, job.resultRevisionSha);
    assert.equal(sharedData.g.chapters['chapter-04'].length, 1);
    assert.equal(sharedData.g.chapters['chapter-04'][0].children.length, 8);
    assert.equal(anonHtml.includes('PRIVATE-DRAFT-TITLE-4-2-1-MOTIONS'), false);
    assert.equal(anonHtml.includes('SECRET-DECISION-NOTE-DO-NOT-LEAK'), false);
    assert.equal(anonHtml.includes(editor.user.email), false);

    // Verify other pending submission on 'g' was invalidated (base_advanced)
    const sub2Check = await editor.api(`/api/submissions/${sub2Res.data.submission.id}`);
    assert.equal(sub2Check.status, 200);
    assert.equal(sub2Check.data.submission.status, 'invalidated');
    assert.equal(sub2Check.data.submission.invalidationReason, 'base_advanced');

    // Verify anonymous public history endpoint + cache headers + zero private fields
    const histRes = await fetch(`${srv.baseUrl}/api/public/history?collectionCode=g`);
    assert.equal(histRes.status, 200);
    assert.equal(histRes.headers.get('cache-control'), 'public, max-age=30, must-revalidate');
    const histData = await histRes.json();
    assert.ok(histData.editorialEvents.some((e) => e.revisionSha === job.resultRevisionSha));
    assert.ok(histData.verificationFlags.length >= 1);
    const histRaw = JSON.stringify(histData);
    assert.equal(histRaw.includes('SECRET-DECISION-NOTE-DO-NOT-LEAK'), false);
    assert.equal(histRaw.includes('scenarioId'), false);
    assert.equal(histRaw.includes('assessmentId'), false);
    assert.equal(histRaw.includes(editor.user.email), false);

    // Reverify flag requires auth + CSRF + review/approval capability in the owning non-personal workspace
    const flagId = histData.verificationFlags[0].id;
    const unauthFlag = await fetch(`${srv.baseUrl}/api/verification-flags/${flagId}/reverify`, {
      method: 'POST',
    });
    assert.equal(unauthFlag.status, 401);

    // Editor, reader, outsider, and unrelated team workspace reviewer all get 403 even when omitting workspaceId!
    const readerUser = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'pub-reader@provincetown.test',
      displayName: 'Sam Reader',
    });
    const invReader = await addMember({ owner, workspaceId: liveWsId, email: readerUser.user.email, role: 'reader' });
    await acceptToken(readerUser, invReader.inviteUrl);

    const outsiderUser = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'pub-outsider@provincetown.test',
      displayName: 'Outsider Reviewer',
    });
    // Give outsider their own unrelated team workspace where they are owner/reviewer!
    const unrelatedWs = await outsiderUser.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Unrelated Team Workspace' },
    });
    assert.equal(unrelatedWs.status, 201);

    const edFlag = await editor.api(`/api/verification-flags/${flagId}/reverify`, {
      method: 'POST',
      json: { workspaceId: liveWsId },
    });
    assert.equal(edFlag.status, 403);

    const edFlagOmit = await editor.api(`/api/verification-flags/${flagId}/reverify`, {
      method: 'POST',
      json: {},
    });
    assert.equal(edFlagOmit.status, 403);

    const readerFlagOmit = await readerUser.api(`/api/verification-flags/${flagId}/reverify`, {
      method: 'POST',
      json: {},
    });
    assert.equal(readerFlagOmit.status, 403);

    const outsiderFlagOmit = await outsiderUser.api(`/api/verification-flags/${flagId}/reverify`, {
      method: 'POST',
      json: {},
    });
    assert.equal(outsiderFlagOmit.status, 403);

    const wrongWsFlag = await reviewer.api(`/api/verification-flags/${flagId}/reverify`, {
      method: 'POST',
      json: { workspaceId: workspaceId },
    });
    assert.equal(wrongWsFlag.status, 403);

    const revFlag = await reviewer.api(`/api/verification-flags/${flagId}/reverify`, {
      method: 'POST',
      json: { workspaceId: liveWsId },
    });
    assert.equal(revFlag.status, 200);
    assert.equal(revFlag.data.flag.status, 'reverified');

    // Also test disabled mode returns 503 on POST /api/publications without leaking env var names
    app.locals.config = loadConfig({ ...process.env, NODE_ENV: 'test', LEX_ORIGIN: srv.baseUrl });
    const disCap = await publisher.api('/api/publications/capabilities');
    assert.equal(disCap.status, 200);
    assert.deepEqual(disCap.data, {
      configured: false,
      mode: 'disabled',
      reason: 'Public release channel credentials are not configured on this server.',
    });
    const disPub = await publisher.api('/api/publications', {
      method: 'POST',
      json: { submissionId: sub1Id, idempotencyKey: 'pub-disabled-check' },
    });
    assert.equal(disPub.status, 503);
    assert.equal(disPub.data.error.includes('GITHUB_'), false);

    // Restore local_git config and verify boot sync
    app.locals.config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LEX_ORIGIN: srv.baseUrl,
      LEX_PROTOTYPE_DIR: tmpProtoDir,
      LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
      LEX_PUBLISH_MODE: 'local_git',
      LEX_PUBLISH_GIT_DIR: bareRepoDir,
    });

    // Boot sync: corrupt tmpProtoDir Lex.html with baseline, verify syncPublicReaderOnBoot restores published head
    fs.unlinkSync(path.join(tmpProtoDir, 'Lex.html'));
    const syncRes = await publicationService.syncPublicReaderOnBoot({ pool, config, outDir: tmpProtoDir });
    assert.equal(syncRes.rebuilt, true);
    const restoredShared = publicationService.extractSharedDataFromHtml(
      fs.readFileSync(path.join(tmpProtoDir, 'Lex.html'), 'utf8')
    );
    assert.equal(restoredShared.g.head, job.resultRevisionSha);

    // Local_git post-commit verification failure preserves last-good reader and retries cleanly without a second commit
    const zBlocksRes = await pool.query(
      `SELECT block_id, stream_index FROM provisions
       WHERE source_edition_id = 'z:2026-06-30' AND kind = ''
       ORDER BY stream_index ASC
       LIMIT 40`
    );
    let zAdjPair = null;
    for (let i = 0; i < zBlocksRes.rows.length - 1; i += 1) {
      if (zBlocksRes.rows[i + 1].stream_index === zBlocksRes.rows[i].stream_index + 1) {
        zAdjPair = [zBlocksRes.rows[i].block_id, zBlocksRes.rows[i + 1].block_id];
        break;
      }
    }
    assert.ok(zAdjPair);
    const zDocRes = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId: liveWsId,
        collectionCode: 'z',
        sourceEditionId: 'z:2026-06-30',
        title: 'Zoning retry test draft',
        initialGroups: [
          {
            type: 'group',
            children: zAdjPair,
            parent: null,
            numbering: 'preserve',
            citation: 'individual',
          },
        ],
        note: 'Group zoning blocks for local_git retry test',
      },
    });
    assert.equal(zDocRes.status, 201);
    const zSubRes = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: zDocRes.data.document.id, proposedNote: 'Group zoning blocks for local_git retry test' },
    });
    assert.equal(zSubRes.status, 201);
    const zAppRes = await reviewer.api(`/api/submissions/${zSubRes.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: zSubRes.data.submission.submissionDigest },
    });
    assert.equal(zAppRes.status, 200);

    const badLocalVerifySrv = await listenApp((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('Simulated reader outage');
    });
    try {
      app.locals.config = loadConfig({
        ...process.env,
        NODE_ENV: 'test',
        LEX_ORIGIN: srv.baseUrl,
        LEX_PROTOTYPE_DIR: tmpProtoDir,
        LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
        LEX_PUBLISH_MODE: 'local_git',
        LEX_PUBLISH_GIT_DIR: bareRepoDir,
        LEX_PUBLIC_VERIFY_URL: badLocalVerifySrv.baseUrl,
      });

      const zFailPub = await publisher.api('/api/publications', {
        method: 'POST',
        json: {
          submissionId: zSubRes.data.submission.id,
          idempotencyKey: 'pub-z-local-retry',
        },
      });
      assert.equal(zFailPub.status, 201);
      assert.equal(zFailPub.data.job.status, 'failed');
      assert.equal(zFailPub.data.job.committedUnverified, true);
      assert.ok(zFailPub.data.job.resultRevisionSha);
      assert.ok(zFailPub.data.job.resultGitCommit);

      const commitsBeforeRetry = Number(
        execFileSync('git', ['rev-list', '--count', 'refs/heads/main'], {
          cwd: bareRepoDir,
          encoding: 'utf8',
        }).trim()
      );
      const stillLiveZ = publicationService.extractSharedDataFromHtml(
        fs.readFileSync(path.join(tmpProtoDir, 'Lex.html'), 'utf8')
      );
      assert.equal(stillLiveZ.z.head, null);

      app.locals.config = loadConfig({
        ...process.env,
        NODE_ENV: 'test',
        LEX_ORIGIN: srv.baseUrl,
        LEX_PROTOTYPE_DIR: tmpProtoDir,
        LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
        LEX_PUBLISH_MODE: 'local_git',
        LEX_PUBLISH_GIT_DIR: bareRepoDir,
      });

      const zRetryRes = await publisher.api(`/api/publications/${zFailPub.data.job.id}/retry`, {
        method: 'POST',
        json: {},
      });
      assert.equal(zRetryRes.status, 200);
      assert.equal(zRetryRes.data.job.status, 'verified');
      assert.equal(zRetryRes.data.job.committedUnverified, false);
      assert.equal(zRetryRes.data.job.resultRevisionSha, zFailPub.data.job.resultRevisionSha);
      assert.equal(zRetryRes.data.job.resultGitCommit, zFailPub.data.job.resultGitCommit);
      assert.equal(zRetryRes.data.job.attempts, 2);

      const commitsAfterRetry = Number(
        execFileSync('git', ['rev-list', '--count', 'refs/heads/main'], {
          cwd: bareRepoDir,
          encoding: 'utf8',
        }).trim()
      );
      assert.equal(commitsAfterRetry, commitsBeforeRetry, 'local_git retry must not create a second commit');

      const verifiedZ = publicationService.extractSharedDataFromHtml(
        fs.readFileSync(path.join(tmpProtoDir, 'Lex.html'), 'utf8')
      );
      assert.equal(verifiedZ.z.head, zFailPub.data.job.resultRevisionSha);
    } finally {
      await badLocalVerifySrv.close();
    }
  } finally {
    if (srv) await srv.close();
    fs.rmSync(tmpProtoDir, { recursive: true, force: true });
    fs.rmSync(bareRepoDir, { recursive: true, force: true });
    await cleanup();
  }
});

test('publications (#17): github_app adapter, post-commit verification failure preserves last-good reader, retry without duplicate commit, and startup orphan recovery', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_publications_gh');
  const tmpProtoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-proto-gh-'));
  let srv;
  let mockGh;
  let badVerifySrv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool });

    fs.cpSync(path.join(ROOT_DIR, 'prototype', 'figures'), path.join(tmpProtoDir, 'figures'), {
      recursive: true,
    });
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'index.html'), path.join(tmpProtoDir, 'index.html'));
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'Lex.html'), path.join(tmpProtoDir, 'Lex.html'));

    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    mockGh = await createMockGithubServer({
      expectedAppId: '98765',
      publicKeyPem: publicKey,
      initialHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });

    // Mock broken public CDN returning HTTP 500 for fresh-reader verification failure test
    badVerifySrv = await listenApp((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('Upstream stale/error');
    });

    const baseEnv = {
      ...process.env,
      NODE_ENV: 'test',
      LEX_PROTOTYPE_DIR: tmpProtoDir,
      LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
      LEX_PUBLISH_MODE: 'github_app',
      GITHUB_APP_ID: '98765',
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_INSTALLATION_ID: '445566',
      GITHUB_REPO: 'Town-of-Provincetown/lex',
      GITHUB_API_URL: mockGh.url,
      LEX_PUBLIC_VERIFY_URL: badVerifySrv.baseUrl,
    };

    const config = loadConfig(baseEnv);
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);
    app.locals.config = loadConfig({ ...baseEnv, LEX_ORIGIN: srv.baseUrl });

    const owner = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'gh-owner@provincetown.test',
      displayName: 'GH Owner',
    });
    const editor = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'gh-editor@provincetown.test',
      displayName: 'GH Editor',
    });
    const publisher = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'gh-publisher@provincetown.test',
      displayName: 'GH Publisher',
    });

    const wsRes = await owner.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'GH Publication Team' },
    });
    const wsId = wsRes.data.workspace.id;
    const invEd = await addMember({ owner, workspaceId: wsId, email: editor.user.email, role: 'editor' });
    const invPub = await addMember({
      owner,
      workspaceId: wsId,
      email: publisher.user.email,
      role: 'reviewer',
      capabilities: { public_release: true },
    });
    await editor.api('/api/invitations/accept', {
      method: 'POST',
      json: { token: invEd.inviteUrl.split('#invite/')[1] },
    });
    await publisher.api('/api/invitations/accept', {
      method: 'POST',
      json: { token: invPub.inviteUrl.split('#invite/')[1] },
    });

    // Draft a structural change on 'p'
    const pBlocksRes = await pool.query(
      `SELECT block_id, stream_index FROM provisions
       WHERE source_edition_id = 'p:2026-11-09' AND kind = ''
       ORDER BY stream_index ASC
       LIMIT 40`
    );
    let adjPair = null;
    for (let i = 0; i < pBlocksRes.rows.length - 1; i += 1) {
      if (pBlocksRes.rows[i + 1].stream_index === pBlocksRes.rows[i].stream_index + 1) {
        adjPair = [pBlocksRes.rows[i].block_id, pBlocksRes.rows[i + 1].block_id];
        break;
      }
    }
    assert.ok(adjPair);
    const docRes = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId: wsId,
        collectionCode: 'p',
        sourceEditionId: 'p:2026-11-09',
        title: 'Parking group draft',
        initialGroups: [
          {
            type: 'group',
            children: adjPair,
            parent: null,
            numbering: 'preserve',
            citation: 'individual',
          },
        ],
        note: 'Group adjacent parking blocks',
      },
    });
    assert.equal(docRes.status, 201);
    const subRes = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: docRes.data.document.id, proposedNote: 'Group adjacent parking blocks' },
    });
    assert.equal(subRes.status, 201);
    const subId = subRes.data.submission.id;
    const appRes = await owner.api(`/api/submissions/${subId}/approve`, {
      method: 'POST',
      json: { expectedDigest: subRes.data.submission.submissionDigest },
    });
    assert.equal(appRes.status, 200);

    // 1. Credential failure returns 503 before commit
    mockGh.state.failAuth = true;
    const credFail = await publisher.api('/api/publications', {
      method: 'POST',
      json: { submissionId: subId, idempotencyKey: 'gh-cred-fail' },
    });
    assert.equal(credFail.status, 503);
    assert.equal(mockGh.state.refPatchRequests.length, 0);
    mockGh.state.failAuth = false;

    // 2. Post-commit verification failure against badVerifySrv:
    //    - Returns 202 Accepted initially, background deploy fails verification
    //    - Previous verified Lex.html (head: null for 'p') remains intact in tmpProtoDir!
    //    - Job ends in 'failed' with committedUnverified = true
    const pubFail = await publisher.api('/api/publications', {
      method: 'POST',
      json: { submissionId: subId, idempotencyKey: 'gh-verify-fail' },
    });
    assert.equal(pubFail.status, 202);
    const failJobId = pubFail.data.job.id;
    await publicationService.getBackgroundJobPromise(failJobId);

    const jobAfterFail = await publisher.api(`/api/publications/${failJobId}`);
    assert.equal(jobAfterFail.status, 200);
    assert.equal(jobAfterFail.data.job.status, 'failed');
    assert.equal(jobAfterFail.data.job.committedUnverified, true);
    assert.ok(jobAfterFail.data.job.resultGitCommit);
    assert.equal(mockGh.state.refPatchRequests.length, 1);

    // Previous verified reader remained intact!
    const stillLiveShared = publicationService.extractSharedDataFromHtml(
      fs.readFileSync(path.join(tmpProtoDir, 'Lex.html'), 'utf8')
    );
    assert.equal(stillLiveShared.p.head, null);

    // 3. Fix verify URL to point to live test server and retry:
    //    MUST NOT create a second git commit or duplicate editorial_events!
    app.locals.config = loadConfig({ ...baseEnv, LEX_ORIGIN: srv.baseUrl, LEX_PUBLIC_VERIFY_URL: '' });
    const retryRes = await publisher.api(`/api/publications/${failJobId}/retry?wait=true`, {
      method: 'POST',
      json: {},
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.data.job.status, 'verified');
    assert.equal(retryRes.data.job.committedUnverified, false);
    assert.equal(retryRes.data.job.attempts, 2);
    assert.equal(mockGh.state.refPatchRequests.length, 1, 'Retry must not create a second Git commit');

    const evCount = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM editorial_events
       WHERE event_category = 'published_editorial' AND revision_sha = $1`,
      [retryRes.data.job.resultRevisionSha]
    );
    assert.equal(evCount.rows[0].cnt, 1);

    // 4. Startup orphan job recovery marks queued/deploying jobs failed with SERVER_RESTARTED
    //    while preserving committed_unverified and result_git_commit
    const orphanRes = await pool.query(
      `INSERT INTO publication_jobs (
         workspace_id, collection_code, source_edition_id, target_type,
         submission_id, actor_user_id, actor_label, idempotency_key,
         target_digest, status, committed_unverified, result_git_commit
       ) VALUES (
         $1, 'h', 'h:2022-05-09', 'structure',
         $2, $3, 'Crash Test', 'orphan-test-key',
         'digest-1', 'deploying', true, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
       ) RETURNING id`,
      [wsId, subId, publisher.user.id]
    );
    const orphanId = orphanRes.rows[0].id;
    const rec = await publicationService.recoverOrphanedJobs({ pool });
    assert.equal(rec.recoveredCount, 1);
    const orphanRow = (await pool.query('SELECT * FROM publication_jobs WHERE id = $1', [orphanId])).rows[0];
    assert.equal(orphanRow.status, 'failed');
    assert.equal(orphanRow.error_code, 'SERVER_RESTARTED');
    assert.equal(orphanRow.committed_unverified, true);
    assert.equal(orphanRow.result_git_commit, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');

    // 5. Pre-commit retry validation: a failed job with committed_unverified=false must recheck
    //    submission status before committing and reject (409) if the submission was returned/invalidated
    const hBlocksRes = await pool.query(
      `SELECT block_id, stream_index FROM provisions
       WHERE source_edition_id = 'h:2022-05-09' AND kind = ''
       ORDER BY stream_index ASC LIMIT 40`
    );
    let hPair = null;
    for (let i = 0; i < hBlocksRes.rows.length - 1; i += 1) {
      if (hBlocksRes.rows[i + 1].stream_index === hBlocksRes.rows[i].stream_index + 1) {
        hPair = [hBlocksRes.rows[i].block_id, hBlocksRes.rows[i + 1].block_id];
        break;
      }
    }
    assert.ok(hPair);
    const hDoc = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId: wsId,
        collectionCode: 'h',
        sourceEditionId: 'h:2022-05-09',
        title: 'Harbor pre-commit retry doc',
        initialGroups: [{ type: 'group', children: hPair, parent: null, numbering: 'preserve', citation: 'individual' }],
        note: 'Harbor test',
      },
    });
    assert.equal(hDoc.status, 201);
    const hSub = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: hDoc.data.document.id, proposedNote: 'Harbor pre-commit retry test' },
    });
    assert.equal(hSub.status, 201);
    await owner.api(`/api/submissions/${hSub.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: hSub.data.submission.submissionDigest },
    });

    // Simulate pre-commit ref conflict failure -> creates failed job with committedUnverified=false
    mockGh.state.forceConflictOnRefPatch = true;
    const hFail = await publisher.api('/api/publications', {
      method: 'POST',
      json: { submissionId: hSub.data.submission.id, idempotencyKey: 'h-precommit-fail' },
    });
    assert.equal(hFail.status, 409);
    mockGh.state.forceConflictOnRefPatch = false;

    const hJobs = await publisher.api(`/api/publications?workspaceId=${wsId}&collectionCode=h`);
    const hPreJob = hJobs.data.jobs.find((j) => j.idempotencyKey === 'h-precommit-fail');
    assert.ok(hPreJob);
    assert.equal(hPreJob.status, 'failed');
    assert.equal(hPreJob.committedUnverified, false);

    // Return the submission so it is no longer approved -> pre-commit retry must reject with 409!
    const retH = await owner.api(`/api/submissions/${hSub.data.submission.id}/return`, {
      method: 'POST',
      json: { decisionNote: 'Returned before retry' },
    });
    assert.equal(retH.status, 200);
    const retryReturned = await publisher.api(`/api/publications/${hPreJob.id}/retry?wait=true`, {
      method: 'POST',
      json: {},
    });
    assert.equal(retryReturned.status, 409);
  } finally {
    if (srv) await srv.close();
    if (mockGh) await mockGh.close();
    if (badVerifySrv) await badVerifySrv.close();
    fs.rmSync(tmpProtoDir, { recursive: true, force: true });
    await cleanup();
  }
});
