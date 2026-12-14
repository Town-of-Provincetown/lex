'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { assertNoPrivateData } = require('./git-archive-service');

const ALLOWED_ARCHIVE_PATH_RE =
  /^jurisdictions\/provincetown\/[a-z0-9-]+\/(manifest\.json|structure\/(chapter-\d+|collection)\.json|history\/[0-9a-f]{64}\.json|editions\/\d{4}-\d{2}-\d{2}\/(edition\.json|provisions-index\.json|provisions\.json)|amendments\/[0-9a-f-]+\.json)$/;

function publisherError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function getCapabilities(config) {
  const pub = (config && config.publish) || {};
  if (!pub.configured || pub.mode === 'disabled') {
    return {
      configured: false,
      mode: 'disabled',
      reason: 'Public release channel credentials are not configured on this server.',
    };
  }
  return {
    configured: true,
    mode: pub.mode,
    reason: null,
  };
}

function assertAllowedArchivePath(relPath) {
  if (
    typeof relPath !== 'string' ||
    relPath.includes('\0') ||
    relPath.includes('\\') ||
    relPath.includes('..') ||
    relPath.startsWith('/') ||
    !ALLOWED_ARCHIVE_PATH_RE.test(relPath)
  ) {
    throw publisherError(400, 'INVALID_ARCHIVE_PATH', `Disallowed publication path: ${relPath}`);
  }
  return relPath;
}

function validateCommitFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw publisherError(400, 'EMPTY_COMMIT', 'At least one archive file is required to publish');
  }
  const seen = new Set();
  const clean = [];
  for (const file of files) {
    if (!file || typeof file !== 'object' || typeof file.content !== 'string') {
      throw publisherError(400, 'INVALID_COMMIT_FILE', 'Each commit file must include path and string content');
    }
    const relPath = assertAllowedArchivePath(file.path);
    if (seen.has(relPath)) {
      throw publisherError(400, 'DUPLICATE_ARCHIVE_PATH', `Duplicate publication path: ${relPath}`);
    }
    seen.add(relPath);
    let parsed;
    try {
      parsed = JSON.parse(file.content);
    } catch {
      throw publisherError(400, 'INVALID_ARCHIVE_JSON', `Invalid JSON content for ${relPath}`);
    }
    assertNoPrivateData(parsed, relPath);
    clean.push({ path: relPath, content: file.content });
  }
  return clean;
}

function base64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64url');
}

function normalizePrivateKey(rawKey) {
  return String(rawKey || '').replace(/\\n/g, '\n').trim();
}

function createGithubAppJwt({ appId, privateKey, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!appId || !privateKey) {
    throw publisherError(503, 'PUBLISH_CREDENTIALS_ERROR', 'Public release channel credentials are incomplete');
  }
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: String(appId),
    })
  );
  const signingInput = `${header}.${payload}`;
  try {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign(normalizePrivateKey(privateKey));
    return `${signingInput}.${base64url(signature)}`;
  } catch {
    throw publisherError(503, 'PUBLISH_CREDENTIALS_ERROR', 'Unable to sign GitHub App authentication token');
  }
}

async function githubJson(fetchImpl, url, { method = 'GET', token, body } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'lex-server-publisher',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw publisherError(503, 'GITHUB_UNREACHABLE', `Public repository service unreachable: ${err.message}`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  return { status: res.status, data };
}

async function getGithubToken(config, fetchImpl = globalThis.fetch) {
  const pub = config.publish;
  if (pub.mode === 'github_token') {
    if (!pub.githubToken) {
      throw publisherError(503, 'PUBLISH_CREDENTIALS_ERROR', 'Public release channel credentials are not configured');
    }
    return pub.githubToken;
  }
  if (pub.mode === 'github_app') {
    const jwt = createGithubAppJwt({
      appId: pub.githubAppId,
      privateKey: pub.githubAppPrivateKey,
    });
    const url = `${pub.githubApiUrl}/app/installations/${encodeURIComponent(pub.githubInstallationId)}/access_tokens`;
    const { status, data } = await githubJson(fetchImpl, url, {
      method: 'POST',
      token: jwt,
    });
    if (status < 200 || status >= 300 || !data || !data.token) {
      throw publisherError(503, 'PUBLISH_CREDENTIALS_ERROR', 'Public release channel authentication failed');
    }
    return data.token;
  }
  throw publisherError(503, 'PUBLISH_CREDENTIALS_ERROR', 'Unsupported GitHub publisher mode');
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function getLocalBranchRef(localGitDir, branch) {
  if (!localGitDir || !fs.existsSync(localGitDir)) {
    throw publisherError(503, 'LOCAL_GIT_UNAVAILABLE', 'Local publication repository is not available');
  }
  try {
    const sha = runGit(['rev-parse', '--verify', `refs/heads/${branch}`], localGitDir);
    return sha || null;
  } catch (err) {
    const stderr = String(err.stderr || err.message || '');
    if (/not a git repository/i.test(stderr)) {
      throw publisherError(503, 'LOCAL_GIT_UNAVAILABLE', 'Configured publication path is not a valid Git repository');
    }
    return null;
  }
}

async function getHeadCommit(config, { fetchImpl = globalThis.fetch } = {}) {
  const caps = getCapabilities(config);
  if (!caps.configured) {
    return null;
  }
  const pub = config.publish;
  if (pub.mode === 'local_git') {
    return getLocalBranchRef(pub.localGitDir, pub.githubBranch);
  }
  const token = await getGithubToken(config, fetchImpl);
  const url = `${pub.githubApiUrl}/repos/${pub.githubRepo}/git/ref/heads/${encodeURIComponent(pub.githubBranch)}`;
  const { status, data } = await githubJson(fetchImpl, url, { token });
  if (status === 401 || status === 403) {
    throw publisherError(503, 'PUBLISH_CREDENTIALS_ERROR', 'Public release channel credentials rejected');
  }
  if (status < 200 || status >= 300 || !data || !data.object || !data.object.sha) {
    throw publisherError(503, 'GITHUB_REF_ERROR', 'Unable to inspect public repository branch head');
  }
  return data.object.sha;
}

async function commitLocalGit({
  config,
  expectedGitCommit,
  files,
  commitMessage,
  authorName,
  authorEmail,
  seedJurisdictionDir,
}) {
  const pub = config.publish;
  const branch = pub.githubBranch;
  const currentHead = getLocalBranchRef(pub.localGitDir, branch);

  if (expectedGitCommit !== undefined && expectedGitCommit !== null && expectedGitCommit !== currentHead) {
    throw publisherError(
      409,
      'GIT_HEAD_CONFLICT',
      'Public repository head commit has advanced; reload before publishing'
    );
  }

  const tmpWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-pub-wt-'));
  try {
    if (currentHead) {
      execFileSync(
        'git',
        ['clone', '--quiet', '--branch', branch, '--single-branch', pub.localGitDir, tmpWorktree],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      const clonedHead = runGit(['rev-parse', 'HEAD'], tmpWorktree);
      if (expectedGitCommit !== undefined && expectedGitCommit !== null && clonedHead !== expectedGitCommit) {
        throw publisherError(
          409,
          'GIT_HEAD_CONFLICT',
          'Public repository head commit changed before commit'
        );
      }
    } else {
      runGit(['init', '--quiet', '-b', branch], tmpWorktree);
      runGit(['remote', 'add', 'origin', pub.localGitDir], tmpWorktree);
      const sourceJurisdiction = seedJurisdictionDir || config.jurisdictionsDir;
      if (sourceJurisdiction && fs.existsSync(sourceJurisdiction)) {
        const destJurisdiction = path.join(tmpWorktree, 'jurisdictions', 'provincetown');
        fs.mkdirSync(path.dirname(destJurisdiction), { recursive: true });
        fs.cpSync(sourceJurisdiction, destJurisdiction, { recursive: true });
      }
    }

    for (const file of files) {
      const targetPath = path.join(tmpWorktree, file.path);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, file.content, 'utf8');
    }

    runGit(['config', '--local', 'user.name', authorName || 'Lex Publisher'], tmpWorktree);
    runGit(['config', '--local', 'user.email', authorEmail || 'lex-publisher@provincetown.local'], tmpWorktree);
    runGit(['add', '--all', 'jurisdictions/provincetown'], tmpWorktree);

    const staged = runGit(['diff', '--cached', '--name-only'], tmpWorktree)
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stagedPath of staged) {
      assertAllowedArchivePath(stagedPath);
    }

    if (staged.length === 0) {
      // Allow clean commit only if bootstrapping an empty repository with identical baseline; otherwise conflict
      if (!currentHead) {
        runGit(['commit', '--quiet', '--allow-empty', '-m', commitMessage], tmpWorktree);
      } else {
        throw publisherError(409, 'NO_ARCHIVE_CHANGES', 'No archive changes to commit');
      }
    } else {
      runGit(['commit', '--quiet', '-m', commitMessage], tmpWorktree);
    }

    try {
      runGit(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], tmpWorktree);
    } catch (err) {
      const msg = String(err.stderr || err.message || '');
      if (/non-fast-forward|fetch first|rejected/i.test(msg)) {
        throw publisherError(409, 'GIT_PUSH_CONFLICT', 'Concurrent publication updated the repository; retry after reconciling');
      }
      throw publisherError(503, 'GIT_PUSH_FAILED', 'Failed to push publication commit');
    }

    const commitSha = runGit(['rev-parse', 'HEAD'], tmpWorktree);
    return {
      commitSha,
      branch,
      mode: 'local_git',
    };
  } finally {
    fs.rmSync(tmpWorktree, { recursive: true, force: true });
  }
}

async function commitGithub({
  config,
  expectedGitCommit,
  files,
  commitMessage,
  fetchImpl = globalThis.fetch,
}) {
  const pub = config.publish;
  const branch = pub.githubBranch;
  const token = await getGithubToken(config, fetchImpl);

  const refUrl = `${pub.githubApiUrl}/repos/${pub.githubRepo}/git/ref/heads/${encodeURIComponent(branch)}`;
  const refRes = await githubJson(fetchImpl, refUrl, { token });
  if (refRes.status === 401 || refRes.status === 403) {
    throw publisherError(503, 'PUBLISH_CREDENTIALS_ERROR', 'Public release channel credentials rejected');
  }
  if (refRes.status < 200 || refRes.status >= 300 || !refRes.data?.object?.sha) {
    throw publisherError(503, 'GITHUB_REF_ERROR', 'Unable to read public repository branch reference');
  }
  const headSha = refRes.data.object.sha;

  if (expectedGitCommit !== undefined && expectedGitCommit !== null && headSha !== expectedGitCommit) {
    throw publisherError(
      409,
      'GIT_HEAD_CONFLICT',
      'Public repository head commit has advanced; reload before publishing'
    );
  }

  const commitUrl = `${pub.githubApiUrl}/repos/${pub.githubRepo}/git/commits/${encodeURIComponent(headSha)}`;
  const commitRes = await githubJson(fetchImpl, commitUrl, { token });
  if (commitRes.status < 200 || commitRes.status >= 300 || !commitRes.data?.tree?.sha) {
    throw publisherError(503, 'GITHUB_COMMIT_READ_ERROR', 'Unable to read base tree from public repository');
  }
  const baseTreeSha = commitRes.data.tree.sha;

  const treeUrl = `${pub.githubApiUrl}/repos/${pub.githubRepo}/git/trees`;
  const treeRes = await githubJson(fetchImpl, treeUrl, {
    method: 'POST',
    token,
    body: {
      base_tree: baseTreeSha,
      tree: files.map((f) => ({
        path: f.path,
        mode: '100644',
        type: 'blob',
        content: f.content,
      })),
    },
  });
  if (treeRes.status === 401 || treeRes.status === 403) {
    throw publisherError(503, 'PUBLISH_CREDENTIALS_ERROR', 'Public release channel lacks write permission');
  }
  if (treeRes.status < 200 || treeRes.status >= 300 || !treeRes.data?.sha) {
    throw publisherError(503, 'GITHUB_TREE_ERROR', 'Failed to create publication archive tree');
  }

  const newCommitUrl = `${pub.githubApiUrl}/repos/${pub.githubRepo}/git/commits`;
  const newCommitRes = await githubJson(fetchImpl, newCommitUrl, {
    method: 'POST',
    token,
    body: {
      message: commitMessage,
      tree: treeRes.data.sha,
      parents: [headSha],
    },
  });
  if (newCommitRes.status < 200 || newCommitRes.status >= 300 || !newCommitRes.data?.sha) {
    throw publisherError(503, 'GITHUB_COMMIT_ERROR', 'Failed to create publication commit');
  }
  const newCommitSha = newCommitRes.data.sha;

  const patchRefUrl = `${pub.githubApiUrl}/repos/${pub.githubRepo}/git/refs/heads/${encodeURIComponent(branch)}`;
  const patchRefRes = await githubJson(fetchImpl, patchRefUrl, {
    method: 'PATCH',
    token,
    body: {
      sha: newCommitSha,
      force: false,
    },
  });
  if (patchRefRes.status === 409 || patchRefRes.status === 422) {
    throw publisherError(409, 'GIT_PUSH_CONFLICT', 'Concurrent publication updated the repository; retry after reconciling');
  }
  if (patchRefRes.status === 401 || patchRefRes.status === 403) {
    throw publisherError(503, 'PUBLISH_CREDENTIALS_ERROR', 'Public release channel credentials rejected on branch update');
  }
  if (patchRefRes.status < 200 || patchRefRes.status >= 300) {
    throw publisherError(503, 'GITHUB_REF_UPDATE_ERROR', 'Failed to advance public repository branch');
  }

  return {
    commitSha: newCommitSha,
    branch,
    mode: pub.mode,
  };
}

async function commitFiles({
  config,
  expectedGitCommit,
  files,
  commitMessage,
  authorName = 'Lex Publisher',
  authorEmail = 'lex-publisher@provincetown.local',
  seedJurisdictionDir = null,
  fetchImpl = globalThis.fetch,
}) {
  const caps = getCapabilities(config);
  if (!caps.configured) {
    throw publisherError(503, 'PUBLISH_NOT_CONFIGURED', caps.reason);
  }
  const cleanFiles = validateCommitFiles(files);
  if (config.publish.mode === 'local_git') {
    return commitLocalGit({
      config,
      expectedGitCommit,
      files: cleanFiles,
      commitMessage,
      authorName,
      authorEmail,
      seedJurisdictionDir,
    });
  }
  return commitGithub({
    config,
    expectedGitCommit,
    files: cleanFiles,
    commitMessage,
    fetchImpl,
  });
}

function exportArchiveFromLocalGit({ config, commitSha = null, destRootDir }) {
  const pub = config.publish;
  const branch = pub.githubBranch;
  const ref = commitSha || getLocalBranchRef(pub.localGitDir, branch);
  if (!ref) return false;
  fs.mkdirSync(destRootDir, { recursive: true });
  const tmpClone = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-pub-export-'));
  try {
    execFileSync(
      'git',
      ['clone', '--quiet', '--branch', branch, '--single-branch', pub.localGitDir, tmpClone],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    if (commitSha) {
      runGit(['checkout', '--quiet', commitSha], tmpClone);
    }
    const srcJurisdiction = path.join(tmpClone, 'jurisdictions', 'provincetown');
    if (!fs.existsSync(srcJurisdiction)) {
      return false;
    }
    const destJurisdiction = path.join(destRootDir, 'jurisdictions', 'provincetown');
    fs.cpSync(srcJurisdiction, destJurisdiction, { recursive: true });
    return true;
  } finally {
    fs.rmSync(tmpClone, { recursive: true, force: true });
  }
}

module.exports = {
  ALLOWED_ARCHIVE_PATH_RE,
  getCapabilities,
  assertAllowedArchivePath,
  validateCommitFiles,
  createGithubAppJwt,
  getHeadCommit,
  commitFiles,
  exportArchiveFromLocalGit,
};
