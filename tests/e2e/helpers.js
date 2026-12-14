'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { attachCollabServer } = require('../../server/realtime/collab-ws');
const { createLogger } = require('../../server/lib/logger');
const { canonicalDigest } = require('../../server/lib/crypto');

const ROOT_DIR = path.resolve(__dirname, '../..');
const LEX_HTML_PATH = path.join(ROOT_DIR, 'prototype', 'Lex.html');
const INDEX_HTML_PATH = path.join(ROOT_DIR, 'prototype', 'index.html');

function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_PATH) {
    candidates.push(process.env.PLAYWRIGHT_PATH);
  }
  candidates.push(
    'playwright',
    '/opt/homebrew/lib/node_modules/playwright',
    '/usr/local/lib/node_modules/playwright',
    '/tmp/pw/node_modules/playwright',
    path.join(os.homedir(), 'node_modules', 'playwright')
  );

  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (err) {
      if (err && err.code !== 'MODULE_NOT_FOUND') {
        throw err;
      }
    }
  }

  throw new Error(
    'Playwright package not found. Install playwright or set PLAYWRIGHT_PATH to its module path.'
  );
}

function findMacPlaywrightChromium() {
  const cacheDir = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (!fs.existsSync(cacheDir)) return null;
  const entries = fs
    .readdirSync(cacheDir)
    .filter((name) => name.startsWith('chromium-'))
    .sort()
    .reverse();

  for (const entry of entries) {
    const candidates = [
      path.join(
        cacheDir,
        entry,
        'chrome-mac-arm64',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing'
      ),
      path.join(
        cacheDir,
        entry,
        'chrome-mac',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing'
      ),
      path.join(
        cacheDir,
        entry,
        'chrome-mac',
        'Chromium.app',
        'Contents',
        'MacOS',
        'Chromium'
      ),
    ];
    for (const bin of candidates) {
      if (fs.existsSync(bin)) return bin;
    }
  }
  return null;
}

function resolveChromiumExecutable() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) {
    return process.env.CHROMIUM_PATH;
  }
  if (fs.existsSync('/usr/bin/chromium')) {
    return '/usr/bin/chromium';
  }
  const macPw = findMacPlaywrightChromium();
  if (macPw) return macPw;

  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (fs.existsSync(macChrome)) return macChrome;

  return undefined;
}

async function launchChromium() {
  const { chromium } = loadPlaywright();
  const executablePath = resolveChromiumExecutable();
  return chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}

async function startTestServer({
  pool,
  databaseUrl,
  outboxFile,
  port = 0,
  bootstrapEmail = '',
  bootstrapHash = '',
} = {}) {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const boundPort = server.address().port;
  const origin = `http://127.0.0.1:${boundPort}`;
  const config = loadConfig({
    ...process.env,
    NODE_ENV: 'test',
    PORT: String(boundPort),
    DATABASE_URL: databaseUrl,
    LEX_ORIGIN: origin,
    LEX_SIGN_KEY:
      process.env.LEX_SIGN_KEY || 'lex-e2e-test-sign-key-32-bytes-minimum-length',
    LEX_MAILER_MODE: 'outbox',
    LEX_RECOVERY_OUTBOX_FILE: outboxFile,
    LEX_AUTO_MIGRATE: '0',
    LEX_BOOTSTRAP_EMAIL: bootstrapEmail,
    LEX_BOOTSTRAP_HASH: bootstrapHash,
  });

  const logger = createLogger({ silent: true });
  const app = createApp({ pool, config, logger });
  const collabHub = attachCollabServer(server, { pool, config, logger, app });
  server.on('request', app);

  return {
    server,
    app,
    collabHub,
    config,
    port: boundPort,
    baseUrl: origin,
    async close() {
      await collabHub.close().catch(() => {});
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function readOutboxRecords(outboxFile) {
  if (!outboxFile || !fs.existsSync(outboxFile)) return [];
  const raw = fs.readFileSync(outboxFile, 'utf8').trim();
  if (!raw) return [];
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitForCondition(fn, { timeoutMs = 10000, intervalMs = 50, message = 'Condition timed out' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  if (lastErr) throw lastErr;
  throw new Error(message);
}

async function waitForOutboxRecord(outboxFile, predicate, opts = {}) {
  return waitForCondition(
    () => {
      const records = readOutboxRecords(outboxFile);
      return records.find(predicate) || null;
    },
    { message: 'Timed out waiting for outbox email record', ...opts }
  );
}

function extractHashFromUrl(urlStr) {
  const parsed = new URL(urlStr);
  return parsed.hash;
}

async function mountStaticLexOrigin(context, htmlPath = LEX_HTML_PATH) {
  await context.route('http://lex.local/**', (route) => {
    const req = route.request();
    if (req.resourceType() === 'document') {
      return route.fulfill({ path: htmlPath });
    }
    return route.abort();
  });
}

async function signInViaUi(page, baseUrl, { email, password }) {
  const targetUrl = `${baseUrl}/#account`;
  if (page.url() === targetUrl) {
    await page.reload();
  } else {
    await page.goto(targetUrl);
  }
  await page.waitForSelector('#login-email');
  await page.fill('#login-email', email);
  await page.fill('#login-pass', password);
  await page.click('#login-submit');
  await page.waitForSelector('#header-account');
}

async function signOutViaUi(page) {
  await page.click('#header-signout');
  await page.waitForSelector('#login-email');
}

async function waitForSyncSaved(page, expectedRev = null) {
  await page.waitForSelector('#sync-status [data-sync-state="saved"]');
  if (expectedRev !== null) {
    await page.waitForFunction(
      (rev) => {
        const el = document.querySelector('#sync-status [data-sync-state="saved"]');
        return el && el.textContent.includes(`rev ${rev}`);
      },
      expectedRev
    );
  }
}

async function selectMotions421AndApply(page) {
  const allBtn = page.locator('#all');
  if ((await allBtn.count()) === 0) {
    await page.waitForSelector('#example');
    await page.click('#example');
  }
  await page.waitForSelector('#all');
  await page.click('#all');
  await page.click('#group');
  await page.waitForSelector('dialog.groupdialog #apply');
  await page.click('dialog.groupdialog #apply');
  await page.waitForSelector('#undo');
}

function buildSignedExportPayload({
  origin = 'http://lex.local',
  ownerLabel = 'Legacy Editor',
  collections,
  exportedAt = new Date().toISOString(),
}) {
  const body = {
    schema: 'lex-draft-export/v1',
    origin,
    exportedAt,
    ownerLabel,
    collections,
  };
  return {
    ...body,
    exportDigest: canonicalDigest(body),
  };
}

function createOutboxTempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-e2e-outbox-'));
  return {
    dir,
    outboxFile: path.join(dir, 'outbox.jsonl'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function assertNoPageErrors(page, label = 'page') {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`${label} pageerror: ${err.message}`));
  return errors;
}

module.exports = {
  ROOT_DIR,
  LEX_HTML_PATH,
  INDEX_HTML_PATH,
  launchChromium,
  startTestServer,
  readOutboxRecords,
  waitForCondition,
  waitForOutboxRecord,
  extractHashFromUrl,
  mountStaticLexOrigin,
  signInViaUi,
  signOutViaUi,
  waitForSyncSaved,
  selectMotions421AndApply,
  buildSignedExportPayload,
  createOutboxTempFile,
  assertNoPageErrors,
  randomNonce: () => crypto.randomBytes(6).toString('hex'),
};
