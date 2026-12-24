'use strict';

const { test, suite, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { attachCollabServer } = require('../../server/realtime/collab-ws');
const { createLogger } = require('../../server/lib/logger');
const { runMigrations } = require('../../server/db/migrate');
const { seedDatabase } = require('../../server/seed/seed');
const { hashPassword } = require('../../server/lib/crypto');
const publicationService = require('../../server/services/publication-service');
const { createEphemeralDb } = require('../db/test-helper');
const { getFixtureV1PdfBuffer } = require('../fixtures/post-555-cmr-3-fixture');
const {
  ROOT_DIR,
  launchChromium,
  waitForCondition,
  waitForOutboxRecord,
  extractHashFromUrl,
  signInViaUi,
  waitForSyncSaved,
  selectMotions421AndApply,
  createOutboxTempFile,
  assertNoPageErrors,
} = require('./helpers');

function initBareRepoWithJurisdiction(bareDir, seedDir) {
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', bareDir]);
  const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-m3-e2e-wt-'));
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

async function startIsolatedM3Server({
  pool,
  databaseUrl,
  outboxFile,
  tmpProtoDir,
  bareRepoDir,
  port = 0,
  bootstrapEmail = '',
  bootstrapHash = '',
  envOverrides = {},
  runBootSync = false,
}) {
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
  const baseEnv = {
    ...process.env,
    NODE_ENV: 'test',
    PORT: String(boundPort),
    DATABASE_URL: databaseUrl,
    LEX_ORIGIN: origin,
    LEX_SIGN_KEY: process.env.LEX_SIGN_KEY || 'lex-m3-e2e-test-sign-key-32-bytes-minimum',
    LEX_MAILER_MODE: 'outbox',
    LEX_RECOVERY_OUTBOX_FILE: outboxFile,
    LEX_AUTO_MIGRATE: '0',
    LEX_BOOTSTRAP_EMAIL: bootstrapEmail,
    LEX_BOOTSTRAP_HASH: bootstrapHash,
    LEX_PROTOTYPE_DIR: tmpProtoDir,
    LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
    LEX_PUBLISH_MODE: 'local_git',
    LEX_PUBLISH_GIT_DIR: bareRepoDir,
    ...envOverrides,
  };
  const config = loadConfig(baseEnv);
  const logger = createLogger({ silent: true });

  if (runBootSync) {
    await publicationService.recoverOrphanedJobs({ pool, logger });
    await publicationService.ensureEffectiveEditionsActivated({
      pool,
      config,
      logger,
      skipRebuild: true,
    });
    await publicationService.syncPublicReaderOnBoot({ pool, config, logger });
  }

  const app = createApp({ pool, config, logger });
  const collabHub = attachCollabServer(server, { pool, config, logger, app });
  server.on('request', app);

  return {
    server,
    app,
    collabHub,
    config,
    baseEnv,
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

function createFailedVerifyServer() {
  const server = http.createServer((_req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('Simulated CDN verification failure');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function navigateFresh(page, targetUrl) {
  if (page.url() === targetUrl) {
    await page.reload();
  } else {
    await page.goto(targetUrl);
  }
}

async function selectPublishWorkspace(page, wsId) {
  await page.waitForSelector('#pub-ws-select');
  const current = await page.locator('#pub-ws-select').inputValue();
  if (current !== wsId) {
    await page.selectOption('#pub-ws-select', wsId);
    await page.waitForFunction(
      (expected) =>
        document.querySelector('#pub-ws-select')?.value === expected &&
        typeof pubState !== 'undefined' &&
        pubState.workspaceId === expected,
      wsId
    );
  }
}

async function assertZeroRetiredStrings(page, label) {
  const counts = await page.locator('#prepare, .handoff, #copyBatch').count();
  assert.equal(counts, 0, `${label}: retired JSON handoff selectors must not exist`);
  const html = await page.content();
  for (const forbidden of [
    'Open GitHub',
    'Publishing requires GitHub approval',
    'actions/workflows/editorial.yml',
    'Migrating from GitHub Pages',
  ]) {
    assert.equal(
      html.includes(forbidden),
      false,
      `${label}: page must not contain retired string "${forbidden}"`
    );
  }
  const ghLinks = await page.locator('a[href*="github.com"], a[href*="editorial.yml"]').count();
  assert.equal(ghLinks, 0, `${label}: page must not contain GitHub or editorial.yml links`);
}

suite('Milestone 3 Complete In-App Publication & Enacted Amendment Playwright E2E Suite', { timeout: 300000 }, () => {
  let db;
  let outbox;
  let tmpProtoDir;
  let bareRepoDir;
  let srv;
  let browser;

  const adminEmail = 'm3-admin@town.test';
  const adminPassword = 'M3AdminPassword123!';
  const editorEmail = 'm3-editor@town.test';
  const editorPassword = 'M3EditorPassword123!';
  const reviewerEmail = 'm3-reviewer@town.test';
  const reviewerPassword = 'M3ReviewerPass123!';
  const publisherEmail = 'm3-publisher@town.test';
  const publisherPassword = 'M3PublisherPass123!';

  let teamWsId = null;
  let editorUserId = null;
  let reviewerUserId = null;
  let publisherUserId = null;
  let gRev1Sha = null;
  let gRev2Sha = null;

  const privateDraftTitle = 'PRIVATE-M3-DRAFT-4-2-1-TITLE';
  const privateReturnNote = 'PRIVATE-RETURN-REASON: confirm motion 8 wording matches Town Meeting minutes';
  const privateApprovalNote = 'PRIVATE-APPROVAL-NOTE: verified by counsel';
  const publicNoteInitial = 'Group 8 Town Meeting motions under § 4-2-1 as an ordered list (initial)';
  const publicNoteRevised = 'Group 8 Town Meeting motions under § 4-2-1 as an ordered list (verified)';
  const publicNoteReversal = 'Reverse § 4-2-1 list grouping after layout review';
  const privateCertNote = 'PRIVATE-CERT-NOTE: verified against Town Clerk certified roll call';
  const privateM2DraftName = 'PRIVATE-M3-M2-POST-DRAFT';

  before(async () => {
    db = await createEphemeralDb('lex_m3_e2e');
    outbox = createOutboxTempFile();
    tmpProtoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-m3-e2e-proto-'));
    bareRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-m3-e2e-git-'));

    await runMigrations({ pool: db.pool });
    const bootstrapHash = await hashPassword(adminPassword);
    await seedDatabase({
      pool: db.pool,
      config: {
        bootstrapEmail: adminEmail,
        bootstrapHash,
      },
    });

    initBareRepoWithJurisdiction(bareRepoDir, path.join(ROOT_DIR, 'jurisdictions', 'provincetown'));
    fs.cpSync(path.join(ROOT_DIR, 'prototype', 'figures'), path.join(tmpProtoDir, 'figures'), {
      recursive: true,
    });
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'index.html'), path.join(tmpProtoDir, 'index.html'));
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'Lex.html'), path.join(tmpProtoDir, 'Lex.html'));

    srv = await startIsolatedM3Server({
      pool: db.pool,
      databaseUrl: db.dbUrl,
      outboxFile: outbox.outboxFile,
      tmpProtoDir,
      bareRepoDir,
      bootstrapEmail: adminEmail,
      bootstrapHash,
    });
    browser = await launchChromium();
  });

  after(async () => {
    if (browser) await browser.close().catch(() => {});
    if (srv) await srv.close().catch(() => {});
    if (outbox) outbox.cleanup();
    if (tmpProtoDir) fs.rmSync(tmpProtoDir, { recursive: true, force: true });
    if (bareRepoDir) fs.rmSync(bareRepoDir, { recursive: true, force: true });
    if (db) await db.cleanup().catch(() => {});
  });

  test('1. Multi-browser role separation: Lex-only invite, per-collection policy, edit § 4-2-1, return, resubmit, approve, and publish (#15, #19)', async () => {
    const ctxAdmin = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxEd = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxRev = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxPub = await browser.newContext({ viewport: { width: 1360, height: 900 } });

    const pageAdmin = await ctxAdmin.newPage();
    const pageEd = await ctxEd.newPage();
    const pageRev = await ctxRev.newPage();
    const pagePub = await ctxPub.newPage();

    const errAdmin = assertNoPageErrors(pageAdmin, 'm3-admin');
    const errEd = assertNoPageErrors(pageEd, 'm3-editor');
    const errRev = assertNoPageErrors(pageRev, 'm3-reviewer');
    const errPub = assertNoPageErrors(pagePub, 'm3-publisher');

    for (const p of [pageAdmin, pageEd, pageRev, pagePub]) p.setDefaultTimeout(20000);

    try {
      // Admin signs in (Lex-only) and verifies zero GitHub onboarding requirements
      await signInViaUi(pageAdmin, srv.baseUrl, { email: adminEmail, password: adminPassword });
      await pageAdmin.waitForSelector('#account-admin h2:has-text("Platform User Administration")');
      await assertZeroRetiredStrings(pageAdmin, 'admin-account');

      for (const [email, name] of [
        [editorEmail, 'Lex Editor'],
        [reviewerEmail, 'Lex Reviewer'],
        [publisherEmail, 'Lex Publisher'],
      ]) {
        await pageAdmin.fill('#adm-email', email);
        await pageAdmin.fill('#adm-name', name);
        await pageAdmin.click('#adm-create-user');
        await pageAdmin.waitForSelector('#adm-link-out input[value*="#setup/"]');
      }

      // Create team workspace
      await pageAdmin.fill('#ws-create-name', 'Provincetown Code Publishing Team');
      await pageAdmin.click('#ws-create-btn');
      await pageAdmin.waitForSelector('h3:has-text("Provincetown Code Publishing Team")');
      teamWsId = await pageAdmin.evaluate(() => authState.activeWorkspaceId);
      assert.ok(teamWsId);

      // Configure per-collection release policy for collection 'g' in #account UI
      await pageAdmin.waitForSelector('#ws-policy-wrap');
      await pageAdmin.locator('#ws-policy-wrap details summary').click();
      await pageAdmin.selectOption('.pol-col-bool[data-col="g"][data-key="allowSelfApproval"]', 'false');
      await pageAdmin.selectOption('.pol-col-bool[data-col="g"][data-key="requireSeparatePublisher"]', 'true');
      await pageAdmin.selectOption('.pol-col-bool[data-col="g"][data-key="requireSeparateAmendmentCertifier"]', 'true');
      await pageAdmin.click('#ws-save-policy');
      await pageAdmin.waitForSelector('#ws-policy-status:has-text("Policy saved.")');

      // Each invited user activates Lex-only account via outbox setup link in their own browser context
      for (const [page, email, displayName, pass] of [
        [pageEd, editorEmail, 'Lex Editor', editorPassword],
        [pageRev, reviewerEmail, 'Lex Reviewer', reviewerPassword],
        [pagePub, publisherEmail, 'Lex Publisher', publisherPassword],
      ]) {
        const rec = await waitForOutboxRecord(
          outbox.outboxFile,
          (r) => r.to === email && r.purpose === 'account_setup'
        );
        const setupHash = extractHashFromUrl(rec.url);
        await page.goto(`${srv.baseUrl}/${setupHash}`);
        await page.waitForSelector('#setup-submit');
        await page.fill('#setup-name', displayName);
        await page.fill('#setup-pass', pass);
        await page.fill('#setup-pass2', pass);
        await page.click('#setup-submit');
        await page.waitForSelector('#header-account');
        const uid = await page.evaluate(() => authState.user.id);
        if (email === editorEmail) {
          editorUserId = uid;
          await db.pool.query('UPDATE users SET is_structure_staff = true WHERE id = $1', [uid]);
        }
        else if (email === reviewerEmail) reviewerUserId = uid;
        else if (email === publisherEmail) publisherUserId = uid;
      }

      // Admin invites editor, reviewer, and dedicated publisher (reader + public_release + publish_amendment)
      const inviteHashes = {};
      await pageAdmin.waitForSelector('#inv-email');

      // 1. Editor
      await pageAdmin.fill('#inv-email', editorEmail);
      await pageAdmin.selectOption('#inv-role', 'editor');
      await pageAdmin.click('#inv-send');
      const edLink = pageAdmin.locator('#inv-result input[aria-label="Invitation link"]');
      await edLink.waitFor({ state: 'visible' });
      inviteHashes[editorEmail] = extractHashFromUrl(await edLink.inputValue());

      // 2. Reviewer
      await pageAdmin.fill('#inv-email', reviewerEmail);
      await pageAdmin.selectOption('#inv-role', 'reviewer');
      await pageAdmin.click('#inv-send');
      const revLink = pageAdmin.locator('#inv-result input[aria-label="Invitation link"]');
      await revLink.waitFor({ state: 'visible' });
      inviteHashes[reviewerEmail] = extractHashFromUrl(await revLink.inputValue());

      // 3. Publisher (role reader + explicit public_release & publish_amendment overrides)
      await pageAdmin.fill('#inv-email', publisherEmail);
      await pageAdmin.selectOption('#inv-role', 'reader');
      await pageAdmin.locator('#inv-result').locator('xpath=..').locator('details summary:has-text("Optional capability overrides")').click();
      await pageAdmin.check('#inv-caps input[value="public_release"]');
      await pageAdmin.check('#inv-caps input[value="publish_amendment"]');
      await pageAdmin.click('#inv-send');
      const pubLink = pageAdmin.locator('#inv-result input[aria-label="Invitation link"]');
      await pubLink.waitFor({ state: 'visible' });
      inviteHashes[publisherEmail] = extractHashFromUrl(await pubLink.inputValue());

      // Each member accepts invitation in their own browser
      for (const page of [pageEd, pageRev, pagePub]) {
        const email = await page.evaluate(() => authState.user.email);
        await page.goto(`${srv.baseUrl}/${inviteHashes[email]}`);
        await page.waitForSelector('#accept-invite-btn');
        await page.click('#accept-invite-btn');
        await page.waitForSelector('h1:has-text("Account & Workspaces")');
        assert.match(await page.locator('main').innerText(), /Joined workspace Provincetown Code Publishing Team/);
      }

      // Editor creates team draft for General By-Laws § 4-2-1, groups 8 motions as ordered list with 1 parent citation
      await pageEd.goto(`${srv.baseUrl}/#drafts`);
      await pageEd.waitForSelector('#create-draft-btn');
      await pageEd.fill('#new-draft-title', privateDraftTitle);
      await pageEd.selectOption('#new-draft-col', 'g');
      await pageEd.selectOption('#new-draft-scope', teamWsId);
      await pageEd.click('#create-draft-btn');
      await pageEd.waitForSelector('#example');
      await selectMotions421AndApply(pageEd);
      await waitForSyncSaved(pageEd, 2);

      // Submit for review in dialog (zero retired GitHub/JSON handoff UI)
      await pageEd.click('#reviewDraft');
      await pageEd.waitForSelector('.groupdialog.publication #submitReview');
      await assertZeroRetiredStrings(pageEd, 'review-dialog');
      await pageEd.fill('#reason', publicNoteInitial);
      await pageEd.click('#submitReview');
      await pageEd.waitForSelector('#review-validation .checks:has-text("Submitted for workspace review")');
      await pageEd.click('#review-validation a[href="#publish"]');

      await pageEd.waitForSelector('.pub-sub-card');
      const subId1 = await pageEd.locator('.pub-sub-card').first().getAttribute('data-sub-id');
      assert.ok(subId1);

      // Verify editor CANNOT self-approve (UI hides approve button & API returns 403)
      assert.equal(await pageEd.locator(`.pub-sub-card[data-sub-id="${subId1}"] .pub-approve-btn`).count(), 0);
      const edSelfApproveStatus = await pageEd.evaluate(
        async ({ id, csrf }) => {
          const s = pubState.submissions.find((x) => x.id === id);
          const res = await fetch(`/api/submissions/${encodeURIComponent(id)}/approve`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({ expectedDigest: s.submissionDigest }),
          });
          return res.status;
        },
        { id: subId1, csrf: await pageEd.evaluate(() => authState.csrfToken) }
      );
      assert.equal(edSelfApproveStatus, 403, 'Editor must not be able to self-approve');

      // Reviewer opens #publish in independent context, inspects comparison, and returns with private decisionNote
      await navigateFresh(pageRev, `${srv.baseUrl}/#publish`);
      await selectPublishWorkspace(pageRev, teamWsId);
      await pageRev.waitForSelector(`.pub-sub-card[data-sub-id="${subId1}"] .pub-compare`);
      const cmpText = await pageRev.locator(`.pub-sub-card[data-sub-id="${subId1}"] .pub-compare`).innerText();
      assert.match(cmpText, /4-2-1/);
      assert.match(cmpText, /Ordered list/);

      await pageRev.fill(`.pub-sub-card[data-sub-id="${subId1}"] .pub-decision-note`, privateReturnNote);
      await pageRev.click(`.pub-sub-card[data-sub-id="${subId1}"] .pub-return-btn`);
      await pageRev.waitForSelector(`.pub-sub-card[data-sub-id="${subId1}"] .tag:has-text("returned")`);

      // Editor sees private return reason in #publish and re-submits with updated public note
      await navigateFresh(pageEd, `${srv.baseUrl}/#publish`);
      await selectPublishWorkspace(pageEd, teamWsId);
      await pageEd.waitForSelector(`.pub-sub-card[data-sub-id="${subId1}"] .tag:has-text("returned")`);
      assert.match(
        await pageEd.locator(`.pub-sub-card[data-sub-id="${subId1}"]`).innerText(),
        new RegExp(privateReturnNote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      );

      await pageEd.fill('#pub-sub-note', publicNoteRevised);
      await pageEd.click('#pub-sub-create');
      await pageEd.waitForSelector('.panel:has-text("Submitted draft for workspace review.")');

      const subId2 = await pageEd.evaluate(
        (oldId) => (pubState.submissions.find((s) => s.status === 'pending_review' && s.id !== oldId) || {}).id,
        subId1
      );
      assert.ok(subId2);

      // Reviewer approves resubmitted revision with private approval note
      await navigateFresh(pageRev, `${srv.baseUrl}/#publish`);
      await selectPublishWorkspace(pageRev, teamWsId);
      await pageRev.waitForSelector(`.pub-sub-card[data-sub-id="${subId2}"] .pub-approve-btn`);
      await pageRev.fill(`.pub-sub-card[data-sub-id="${subId2}"] .pub-decision-note`, privateApprovalNote);
      await pageRev.click(`.pub-sub-card[data-sub-id="${subId2}"] .pub-approve-btn`);
      await pageRev.waitForSelector(`.pub-sub-card[data-sub-id="${subId2}"] .tag:has-text("approved")`);

      // Reviewer cannot publish (lacks public_release and blocked by requireSeparatePublisher)
      assert.equal(await pageRev.locator(`.pub-sub-card[data-sub-id="${subId2}"] .pub-open-confirm`).count(), 0);

      // Publisher opens #publish in independent context, sees explicit audience confirmation, and publishes live
      await pagePub.goto(`${srv.baseUrl}/#publish`);
      await selectPublishWorkspace(pagePub, teamWsId);
      await assertZeroRetiredStrings(pagePub, 'publisher-console');
      await pagePub.waitForSelector('span.tag:has-text("Ready (local_git)")');
      await pagePub.click(`.pub-sub-card[data-sub-id="${subId2}"] .pub-open-confirm`);

      await pagePub.waitForSelector('#pub-confirm-panel');
      const confirmText = await pagePub.locator('#pub-confirm-panel').innerText();
      assert.match(confirmText, /Public municipal code — visible to all residents and anonymous visitors/);
      assert.equal(await pagePub.locator('#pub-confirm-go').isDisabled(), true);

      await pagePub.check('#pub-confirm-check');
      assert.equal(await pagePub.locator('#pub-confirm-go').isDisabled(), false);
      await pagePub.click('#pub-confirm-go');

      await pagePub.waitForSelector('#pub-live-job .tag:has-text("verified")');
      await pagePub.waitForSelector('#pub-live-job .pub-step.done:has-text("Verified live")');
      assert.ok(await pagePub.locator('#pub-live-job a:has-text("View verified public page")').isVisible());

      const jobsRes = await pagePub.evaluate(async (wsId) => {
        const res = await fetch(`/api/publications?workspaceId=${encodeURIComponent(wsId)}`);
        return res.json();
      }, teamWsId);
      const verifiedJob = jobsRes.jobs.find((j) => j.submissionId === subId2);
      assert.ok(verifiedJob && verifiedJob.resultRevisionSha);
      gRev1Sha = verifiedJob.resultRevisionSha;

      assert.deepEqual(errAdmin, []);
      assert.deepEqual(errEd, []);
      assert.deepEqual(errRev, []);
      assert.deepEqual(errPub, []);
    } finally {
      await ctxAdmin.close();
      await ctxEd.close();
      await ctxRev.close();
      await ctxPub.close();
    }
  });

  test('2. Fresh anonymous reader verification across g/4-2-1 and representative p/h/z samples (#18, #19)', async () => {
    const anonCtx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await anonCtx.newPage();
    const pageErrors = assertNoPageErrors(page, 'm3-anon-verify');
    page.setDefaultTimeout(20000);

    try {
      // 1. Verify g/4-2-1 in fresh anonymous browser
      await page.goto(`${srv.baseUrl}/#code/2026-10-05/g/4-2-1`);
      await page.waitForSelector('#block-4-2-1.focused');
      await page.waitForSelector('#law ol.motions');
      assert.equal(await page.locator('#law ol.motions li').count(), 8);
      assert.equal(await page.locator('select').count(), 0, '#library must have zero <select>');
      assert.match(await page.locator('.streammeta').innerText(), /Oct 5, 2026 edition/);
      await assertZeroRetiredStrings(page, 'anon-g-4-2-1');

      // Check History tab for public attribution, public note, public rev ref, and zero private leaks
      await page.click('.paneltabs button:has-text("History")');
      await page.waitForSelector('.timeline:not([hidden])');
      await page.locator('.timeline details.revision summary').first().click();
      const timelineText = await page.locator('.timeline').innerText();
      assert.match(timelineText, /Legislative history/);
      assert.match(timelineText, /Published editorial history/);
      assert.match(timelineText, new RegExp(`Rev g-1 · ${gRev1Sha.slice(0, 8)}`));
      assert.match(timelineText, /Lex Publisher/);
      assert.match(timelineText, /Group 8 Town Meeting motions under § 4-2-1 as an ordered list \(verified\)/);
      assert.equal(timelineText.includes(privateReturnNote), false);
      assert.equal(timelineText.includes(privateApprovalNote), false);
      assert.equal(timelineText.includes(privateDraftTitle), false);

      // Check Proofs tab shows verification alert without exposing scenario/assessment internals
      await page.click('.paneltabs button:has-text("Proofs")');
      await page.waitForSelector('.timeline .pub-flag');
      assert.match(await page.locator('.timeline').innerText(), /Needs verification/);

      // Check #read/... route for General By-Laws
      await page.goto(`${srv.baseUrl}/#read/g/town-meeting-elections`);
      await page.waitForSelector('#law ol.motions');
      assert.equal(await page.locator('#law ol.motions li').count(), 8);

      // 2. Verify representative samples of p, h, z and existing deep links
      for (const [hash, selector] of [
        ['#code/2026-11-09/p/4-10-3', '#block-4-10-3.focused'],
        ['#code/2022-05-09/h/1-3-16', '#block-1-3-16.focused'],
        ['#code/2026-06-30/z/5300', '#block-5300.focused'],
        ['#read/p/revisions', '#law .block'],
        ['#read/h/macmillan-pier', '#law .block'],
        ['#read/z/district-regulations', '#law .block'],
        ['#section3', '#law .block'],
        ['#review', '#minutes'],
        ['#lab', '#result'],
      ]) {
        await page.goto(`${srv.baseUrl}/${hash}`);
        await page.waitForSelector(selector);
      }

      // 3. Verify /api/public/history and /Lex.html strip all private data
      const [histRes, lexHtmlRes] = await Promise.all([
        fetch(`${srv.baseUrl}/api/public/history`),
        fetch(`${srv.baseUrl}/Lex.html`),
      ]);
      assert.equal(histRes.status, 200);
      assert.equal(lexHtmlRes.status, 200);
      const histText = await histRes.text();
      const lexHtml = await lexHtmlRes.text();
      const sharedPayload = JSON.stringify(publicationService.extractSharedDataFromHtml(lexHtml));
      for (const secret of [
        privateReturnNote,
        privateApprovalNote,
        privateDraftTitle,
        editorEmail,
        reviewerEmail,
        publisherEmail,
      ]) {
        assert.equal(histText.includes(secret), false, `/api/public/history leaked "${secret}"`);
        assert.equal(lexHtml.includes(secret), false, `/Lex.html leaked "${secret}"`);
      }
      for (const internalKey of ['scenarioId', 'assessmentId']) {
        assert.equal(histText.includes(internalKey), false, `/api/public/history leaked "${internalKey}"`);
        assert.equal(sharedPayload.includes(internalKey), false, `/Lex.html SHARED_DATA leaked "${internalKey}"`);
      }

      assert.deepEqual(pageErrors, []);
    } finally {
      await anonCtx.close();
    }
  });

  test('3. Reviewed reversal, overlapping/stale rejection, role revocation, interrupted publication recovery, mobile/desktop & keyboard (#15, #17, #18, #19)', async () => {
    const ctxAdmin = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxEd = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxRev = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxPub = await browser.newContext({ viewport: { width: 1360, height: 900 } });

    const pageAdmin = await ctxAdmin.newPage();
    const pageEd = await ctxEd.newPage();
    const pageRev = await ctxRev.newPage();
    const pagePub = await ctxPub.newPage();

    const errAdmin = assertNoPageErrors(pageAdmin, 't3-admin');
    const errEd = assertNoPageErrors(pageEd, 't3-ed');
    const errRev = assertNoPageErrors(pageRev, 't3-rev');
    const errPub = assertNoPageErrors(pagePub, 't3-pub');
    for (const p of [pageAdmin, pageEd, pageRev, pagePub]) p.setDefaultTimeout(20000);

    let badVerifySrv = null;

    try {
      await signInViaUi(pageAdmin, srv.baseUrl, { email: adminEmail, password: adminPassword });
      await signInViaUi(pageEd, srv.baseUrl, { email: editorEmail, password: editorPassword });
      await signInViaUi(pageRev, srv.baseUrl, { email: reviewerEmail, password: reviewerPassword });
      await signInViaUi(pagePub, srv.baseUrl, { email: publisherEmail, password: publisherPassword });

      // 3a. Propose reversal from Lex History -> review -> approve -> publish
      await pageEd.goto(`${srv.baseUrl}/#code/2026-10-05/g/4-2-1`);
      await pageEd.waitForSelector('#block-4-2-1.focused');
      await pageEd.click('.paneltabs button:has-text("History")');
      await pageEd.waitForSelector('.timeline details.revision summary');
      await pageEd.locator('.timeline details.revision summary').first().click();
      await pageEd.click(`.timeline [data-restore="${gRev1Sha}"]`);

      await pageEd.waitForSelector('.groupdialog.publication h2:has-text("Propose reversal")');
      await pageEd.fill('#reason', publicNoteReversal);
      await pageEd.click('#submitReview');
      await pageEd.waitForSelector('#review-validation .checks:has-text("Submitted for workspace review")');
      await pageEd.click('#review-validation a[href="#publish"]');
      await selectPublishWorkspace(pageEd, teamWsId);

      const revSubId = await pageEd.evaluate(
        (sha) => (pubState.submissions.find((s) => s.restoreTargetSha === sha && s.status === 'pending_review') || {}).id,
        gRev1Sha
      );
      assert.ok(revSubId);

      // Reviewer approves reversal
      await navigateFresh(pageRev, `${srv.baseUrl}/#publish`);
      await selectPublishWorkspace(pageRev, teamWsId);
      await pageRev.waitForSelector(`.pub-sub-card[data-sub-id="${revSubId}"] .pub-approve-btn`);
      await pageRev.click(`.pub-sub-card[data-sub-id="${revSubId}"] .pub-approve-btn`);
      await pageRev.waitForSelector(`.pub-sub-card[data-sub-id="${revSubId}"] .tag:has-text("approved")`);

      // Publisher publishes reversal
      await navigateFresh(pagePub, `${srv.baseUrl}/#publish`);
      await selectPublishWorkspace(pagePub, teamWsId);
      await pagePub.click(`.pub-sub-card[data-sub-id="${revSubId}"] .pub-open-confirm`);
      await pagePub.check('#pub-confirm-check');
      await pagePub.click('#pub-confirm-go');
      await pagePub.waitForSelector('#pub-live-job .tag:has-text("verified")');

      const jobs2 = await pagePub.evaluate(async (wsId) => {
        const res = await fetch(`/api/publications?workspaceId=${encodeURIComponent(wsId)}`);
        return res.json();
      }, teamWsId);
      gRev2Sha = jobs2.jobs.find((j) => j.submissionId === revSubId)?.resultRevisionSha;
      assert.ok(gRev2Sha && gRev2Sha !== gRev1Sha);

      // Fresh anonymous browser confirms reversal & preserved history
      const anonRevCtx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
      const anonRevPage = await anonRevCtx.newPage();
      try {
        await anonRevPage.goto(`${srv.baseUrl}/#code/2026-10-05/g/4-2-1`);
        await anonRevPage.waitForSelector('#block-4-2-1.focused');
        assert.equal(await anonRevPage.locator('#law ol.motions').count(), 0);
        await anonRevPage.click('.paneltabs button:has-text("History")');
        await anonRevPage.waitForSelector('.timeline details.revision');
        assert.equal(await anonRevPage.locator('.timeline details.revision').count(), 2);
        await anonRevPage.locator('.timeline details.revision summary').nth(0).click();
        await anonRevPage.locator('.timeline details.revision summary').nth(1).click();
        const tText = await anonRevPage.locator('.timeline').innerText();
        assert.match(tText, /Rev g-2/);
        assert.match(tText, /Reverses Rev g-1/);
        assert.match(tText, /Reversed/);
      } finally {
        await anonRevCtx.close();
      }

      // 3b. Reject already-reversed and stale reversal requests
      const reversalRejects = await pageEd.evaluate(
        async ({ wsId, rev1, rev2, csrf }) => {
          const rAlready = await fetch('/api/submissions/reverse', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              workspaceId: wsId,
              collectionCode: 'g',
              targetRevisionSha: rev1,
              expectedBaseSha: rev2,
              proposedNote: 'Should reject already reversed',
            }),
          });
          const rStale = await fetch('/api/submissions/reverse', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              workspaceId: wsId,
              collectionCode: 'g',
              targetRevisionSha: rev2,
              expectedBaseSha: rev1,
              proposedNote: 'Should reject stale base',
            }),
          });
          return [rAlready.status, rStale.status];
        },
        {
          wsId: teamWsId,
          rev1: gRev1Sha,
          rev2: gRev2Sha,
          csrf: await pageEd.evaluate(() => authState.csrfToken),
        }
      );
      assert.ok([409, 422].includes(reversalRejects[0]), `Already reversed status=${reversalRejects[0]}`);
      assert.equal(reversalRejects[1], 409, 'Stale reversal expectedBaseSha must return 409');

      // 3c. Stale draft invalidation on edit (collection 'p')
      await pageEd.goto(`${srv.baseUrl}/#drafts`);
      await pageEd.waitForSelector('#create-draft-btn');
      await pageEd.fill('#new-draft-title', 'PRIVATE-M3-P-STALE-TEST');
      await pageEd.selectOption('#new-draft-col', 'p');
      await pageEd.selectOption('#new-draft-scope', teamWsId);
      await pageEd.click('#create-draft-btn');
      await pageEd.waitForSelector('.pick input');
      const pIdx = await pageEd.evaluate(() => {
        const list = streams.p;
        for (let i = 0; i < list.length - 1; i += 1) {
          if (list[i].kind === '' && list[i + 1].kind === '' && list[i].n === list[i + 1].n) return i;
        }
        return 0;
      });
      await pageEd.locator('.pick input').nth(pIdx).check();
      await pageEd.locator('.pick input').nth(pIdx + 1).check();
      await pageEd.selectOption('#format', 'group');
      await pageEd.click('#group');
      await pageEd.waitForSelector('dialog.groupdialog #apply');
      await pageEd.click('dialog.groupdialog #apply');
      await waitForSyncSaved(pageEd, 2);

      await pageEd.click('#reviewDraft');
      await pageEd.waitForSelector('.groupdialog.publication #submitReview');
      await pageEd.fill('#reason', 'Group adjacent parking provisions');
      await pageEd.click('#submitReview');
      await pageEd.waitForSelector('#review-validation .checks:has-text("Submitted for workspace review")');
      await pageEd.click('.groupdialog.publication .dialogtop button');

      // Edit draft again -> invalidates pending_review submission with draft_changed
      await pageEd.click('#undo');
      await waitForSyncSaved(pageEd, 3);
      const staleSubCheck = await pageEd.evaluate(async (wsId) => {
        const res = await fetch(`/api/submissions?workspaceId=${encodeURIComponent(wsId)}&collectionCode=p`);
        const data = await res.json();
        return data.submissions.find((s) => s.documentTitle === 'PRIVATE-M3-P-STALE-TEST');
      }, teamWsId);
      assert.equal(staleSubCheck.status, 'invalidated');
      assert.equal(staleSubCheck.invalidationReason, 'draft_changed');

      // 3d. Mid-session role revocation
      await pageAdmin.goto(`${srv.baseUrl}/#account`);
      await pageAdmin.waitForSelector('#ws-active-select');
      if ((await pageAdmin.locator('#ws-active-select').inputValue()) !== teamWsId) {
        await pageAdmin.selectOption('#ws-active-select', teamWsId);
      }
      await pageAdmin.waitForSelector(`.ws-remove-member[data-user-id="${editorUserId}"]`);
      await pageAdmin.click(`.ws-remove-member[data-user-id="${editorUserId}"]`);
      await pageAdmin.waitForFunction(
        (uid) => !document.querySelector(`.ws-remove-member[data-user-id="${uid}"]`),
        editorUserId
      );

      // Editor's next write in #structure is immediately denied (403 / Access denied)
      await pageEd.click('#redo');
      await pageEd.waitForSelector('#sync-status [data-sync-state="offline"]');
      assert.match(await pageEd.locator('#sync-status').innerText(), /Access denied/i);

      // Re-invite & accept editor so Test 4 can reuse the workspace cleanly
      await pageAdmin.fill('#inv-email', editorEmail);
      await pageAdmin.selectOption('#inv-role', 'editor');
      await pageAdmin.click('#inv-send');
      const reInvLink = pageAdmin.locator('#inv-result input[aria-label="Invitation link"]');
      await reInvLink.waitFor({ state: 'visible' });
      const reInvHash = extractHashFromUrl(await reInvLink.inputValue());
      await pageEd.goto(`${srv.baseUrl}/${reInvHash}`);
      await pageEd.waitForSelector('#accept-invite-btn');
      await pageEd.click('#accept-invite-btn');
      await pageEd.waitForSelector('h1:has-text("Account & Workspaces")');

      // 3e. Interrupted publication (startup orphan recovery) & post-commit verification failure + retry
      // Prepare an approved Harbor ('h') submission
      const hPair = (
        await db.pool.query(
          `SELECT block_id, stream_index FROM provisions
           WHERE source_edition_id = 'h:2022-05-09' AND kind = ''
           ORDER BY stream_index ASC LIMIT 40`
        )
      ).rows;
      let hAdj = null;
      for (let i = 0; i < hPair.length - 1; i += 1) {
        if (hPair[i + 1].stream_index === hPair[i].stream_index + 1) {
          hAdj = [hPair[i].block_id, hPair[i + 1].block_id];
          break;
        }
      }
      assert.ok(hAdj);

      const hSubId = await pageEd.evaluate(
        async ({ wsId, pair, csrf }) => {
          const dRes = await fetch('/api/documents', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              scopeType: 'workspace',
              workspaceId: wsId,
              collectionCode: 'h',
              sourceEditionId: 'h:2022-05-09',
              title: 'PRIVATE-M3-H-RECOVERY-DRAFT',
              initialGroups: [{ type: 'group', children: pair, parent: null, numbering: 'preserve', citation: 'individual' }],
              note: 'Harbor recovery test',
            }),
          });
          const d = await dRes.json();
          const sRes = await fetch('/api/submissions', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              documentId: d.document.id,
              proposedNote: 'Harbor adjacent block grouping for recovery check',
            }),
          });
          const s = await sRes.json();
          return s.submission.id;
        },
        { wsId: teamWsId, pair: hAdj, csrf: await pageEd.evaluate(() => authState.csrfToken) }
      );

      await navigateFresh(pageRev, `${srv.baseUrl}/#publish`);
      await selectPublishWorkspace(pageRev, teamWsId);
      await pageRev.waitForSelector(`.pub-sub-card[data-sub-id="${hSubId}"] .pub-approve-btn`);
      await pageRev.click(`.pub-sub-card[data-sub-id="${hSubId}"] .pub-approve-btn`);
      await pageRev.waitForSelector(`.pub-sub-card[data-sub-id="${hSubId}"] .tag:has-text("approved")`);

      // Simulate an orphaned 'deploying' job interrupted by server restart, then restart server cleanly
      await db.pool.query(
        `INSERT INTO publication_jobs (
           workspace_id, collection_code, source_edition_id, target_type,
           submission_id, actor_user_id, actor_label, idempotency_key,
           target_digest, status
         ) VALUES (
           $1, 'h', 'h:2022-05-09', 'structure',
           $2, $3, 'Crash Sim', 'm3-e2e-orphan-key',
           'digest-orphan', 'deploying'
         )`,
        [teamWsId, hSubId, publisherUserId]
      );
      const prevPort = srv.port;
      await srv.close();
      srv = await startIsolatedM3Server({
        pool: db.pool,
        databaseUrl: db.dbUrl,
        outboxFile: outbox.outboxFile,
        tmpProtoDir,
        bareRepoDir,
        port: prevPort,
        runBootSync: true,
      });

      const orphanRow = (
        await db.pool.query(`SELECT status, error_code FROM publication_jobs WHERE idempotency_key = 'm3-e2e-orphan-key'`)
      ).rows[0];
      assert.equal(orphanRow.status, 'failed');
      assert.equal(orphanRow.error_code, 'SERVER_RESTARTED');

      // Now simulate post-commit verification failure on Harbor publication
      badVerifySrv = await createFailedVerifyServer();
      srv.app.locals.config = loadConfig({
        ...srv.baseEnv,
        LEX_PUBLIC_VERIFY_URL: badVerifySrv.baseUrl,
      });

      await navigateFresh(pagePub, `${srv.baseUrl}/#publish`);
      await selectPublishWorkspace(pagePub, teamWsId);
      await pagePub.click(`.pub-sub-card[data-sub-id="${hSubId}"] .pub-open-confirm`);
      await pagePub.check('#pub-confirm-check');
      await pagePub.click('#pub-confirm-go');

      // Job lands in failed with Retry button while committed_unverified = true
      await pagePub.waitForSelector('#pub-live-job .tag:has-text("failed")');
      await pagePub.waitForSelector('#pub-live-job .pub-retry-job');

      const failedJobRow = (
        await db.pool.query(
          `SELECT id, committed_unverified, result_git_commit, result_revision_sha
           FROM publication_jobs WHERE submission_id = $1 AND idempotency_key <> 'm3-e2e-orphan-key'
           ORDER BY created_at DESC LIMIT 1`,
          [hSubId]
        )
      ).rows[0];
      assert.equal(failedJobRow.committed_unverified, true);
      assert.ok(failedJobRow.result_git_commit);

      // Verify last-good reader & old Harbor deep link still work cleanly during failure!
      const anonFailCtx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
      const anonFailPage = await anonFailCtx.newPage();
      try {
        await anonFailPage.goto(`${srv.baseUrl}/#code/2022-05-09/h/1-3-16`);
        await anonFailPage.waitForSelector('#block-1-3-16.focused');
        assert.equal(await anonFailPage.evaluate(() => shared.h.head), null);
      } finally {
        await anonFailCtx.close();
      }

      // Restore valid verification URL and retry in UI -> verifies without duplicate Git commit or duplicate editorial_events
      srv.app.locals.config = loadConfig({
        ...srv.baseEnv,
        LEX_PUBLIC_VERIFY_URL: '',
      });
      await pagePub.click('#pub-live-job .pub-retry-job');
      await pagePub.waitForSelector('#pub-live-job .tag:has-text("verified")');

      const retriedRow = (
        await db.pool.query('SELECT status, committed_unverified, attempts, result_git_commit FROM publication_jobs WHERE id = $1', [
          failedJobRow.id,
        ])
      ).rows[0];
      assert.equal(retriedRow.status, 'verified');
      assert.equal(retriedRow.committed_unverified, false);
      assert.equal(retriedRow.attempts, 2);
      assert.equal(retriedRow.result_git_commit, failedJobRow.result_git_commit);

      const evCnt = (
        await db.pool.query(
          `SELECT COUNT(*)::int AS cnt FROM editorial_events
           WHERE event_category = 'published_editorial' AND revision_sha = $1`,
          [failedJobRow.result_revision_sha]
        )
      ).rows[0].cnt;
      assert.equal(evCnt, 1);

      // 3f. Desktop (1360px), Mobile (390px), Keyboard navigation, zero <select> in #library
      for (const [width, height] of [
        [1360, 900],
        [390, 844],
      ]) {
        const vpCtx = await browser.newContext({ viewport: { width, height } });
        const vpPage = await vpCtx.newPage();
        const vpErr = assertNoPageErrors(vpPage, `vp-${width}`);
        try {
          for (const route of ['#library', '#code/2026-10-05/g/4-2-1', '#structure/g/4-2-1']) {
            await vpPage.goto(`${srv.baseUrl}/${route}`);
            await vpPage.waitForSelector('main');
            const metrics = await vpPage.evaluate(() => ({
              scrollWidth: document.body.scrollWidth,
              docScrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              selectCount: document.querySelectorAll('select').length,
            }));
            assert.ok(
              metrics.scrollWidth <= metrics.innerWidth && metrics.docScrollWidth <= metrics.innerWidth,
              `Horizontal overflow at ${width}px on ${route}: scrollWidth=${metrics.scrollWidth}, innerWidth=${metrics.innerWidth}`
            );
            if (!route.startsWith('#structure')) {
              assert.equal(metrics.selectCount, 0, `#library must have zero <select> at ${width}px`);
            }
            await assertZeroRetiredStrings(vpPage, `vp-${width}-${route}`);
          }

          // Keyboard navigation: Tab, Enter on xref preview dialog, Escape to close
          await vpPage.goto(`${srv.baseUrl}/#code/2022-05-09/h/1-3-16`);
          await vpPage.waitForSelector('#block-1-3-16.focused');
          await vpPage.keyboard.press('Tab');
          const xref = vpPage.locator('#law a.xref').first();
          if ((await xref.count()) > 0) {
            await xref.focus();
            await vpPage.keyboard.press('Enter');
            await vpPage.waitForSelector('dialog[open]');
            await vpPage.keyboard.press('Escape');
            await vpPage.waitForFunction(() => !document.querySelector('dialog[open]'));
          }
          assert.deepEqual(vpErr, []);
        } finally {
          await vpCtx.close();
        }
      }

      assert.deepEqual(errAdmin, []);
      assert.deepEqual(errEd, []);
      assert.deepEqual(errRev, []);
      assert.deepEqual(errPub, []);
    } finally {
      if (badVerifySrv) await badVerifySrv.close().catch(() => {});
      await ctxAdmin.close();
      await ctxEd.close();
      await ctxRev.close();
      await ctxPub.close();
    }
  });

  test('4. Enacted amendment lifecycle (#20): discrepancy blocking & reconciliation, separate certifier/publisher, future effective date, activation & invariance', async () => {
    const ctxEd = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxCert = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxPub = await browser.newContext({ viewport: { width: 1360, height: 900 } });

    const pageEd = await ctxEd.newPage();
    const pageCert = await ctxCert.newPage();
    const pagePub = await ctxPub.newPage();

    const errEd = assertNoPageErrors(pageEd, 't4-ed');
    const errCert = assertNoPageErrors(pageCert, 't4-cert');
    const errPub = assertNoPageErrors(pagePub, 't4-pub');
    for (const p of [pageEd, pageCert, pagePub]) p.setDefaultTimeout(20000);

    const adoptedText =
      '4-1-1. Annual Town Meeting. The Annual Town Meeting shall convene on the first Monday in April at 6:00 p.m. as amended by 2027 ATM Art. 14.';

    try {
      await signInViaUi(pageEd, srv.baseUrl, { email: editorEmail, password: editorPassword });
      await signInViaUi(pageCert, srv.baseUrl, { email: reviewerEmail, password: reviewerPassword });
      await signInViaUi(pagePub, srv.baseUrl, { email: publisherEmail, password: publisherPassword });

      // 4a. Import & confirm V1 baseline (reviewer), create M2 draft (editor), export DOCX
      const v1PdfBase64 = getFixtureV1PdfBuffer().toString('base64');
      const baselineId = await pageCert.evaluate(
        async ({ wsId, pdfBase64, csrf }) => {
          const impRes = await fetch('/api/baselines/import', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              workspaceId: wsId,
              regulationCode: '555 CMR 3.00',
              ruleStatus: 'proposed',
              isLatestApplicable: true,
              officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
              editionDate: '2026-09-20',
              retrievedAt: '2026-09-30T16:42:44Z',
              pdfBase64,
            }),
          });
          if (!impRes.ok) throw new Error(`Baseline import failed: ${impRes.status} ${await impRes.text()}`);
          const imp = await impRes.json();
          const confRes = await fetch(`/api/baselines/${encodeURIComponent(imp.edition.id)}/confirm`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({ confirmationNote: 'Confirmed for M3 E2E' }),
          });
          if (!confRes.ok) throw new Error(`Baseline confirm failed: ${confRes.status}`);
          return imp.edition.id;
        },
        { wsId: teamWsId, pdfBase64: v1PdfBase64, csrf: await pageCert.evaluate(() => authState.csrfToken) }
      );

      const { draftId, prov307Uid } = await pageEd.evaluate(
        async ({ wsId, edId, draftName, csrf }) => {
          const dRes = await fetch('/api/amendments', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              workspaceId: wsId,
              baselineEditionId: edId,
              name: draftName,
            }),
          });
          if (!dRes.ok) throw new Error(`Create draft failed: ${dRes.status} ${await dRes.text()}`);
          const d = await dRes.json();
          const p307 = d.currentRevision.provisions.find((p) => p.baselineAnchorKey === '3.07');
          const rRes = await fetch(`/api/amendments/${encodeURIComponent(d.draft.id)}/revisions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              expectedRevision: 1,
              idempotencyKey: 'm3-e2e-enact-rev2',
              summaryNote: 'Initial draft wording (pre-reconciliation)',
              operations: [
                {
                  type: 'replace',
                  provisionUid: p307.provisionUid,
                  text: '4-1-1. Annual Town Meeting. DRAFT PLACEHOLDER WORDING.',
                  rationale: 'Draft placeholder before ATM vote reconciliation',
                },
              ],
            }),
          });
          if (!rRes.ok) throw new Error(`Rev 2 failed: ${rRes.status}`);
          return { draftId: d.draft.id, prov307Uid: p307.provisionUid };
        },
        { wsId: teamWsId, edId: baselineId, draftName: privateM2DraftName, csrf: await pageEd.evaluate(() => authState.csrfToken) }
      );

      assert.ok(draftId && prov307Uid);

      // Approve Rev 2 and run M2 DOCX export -> verify enacted_amendments stays 0
      await pageCert.evaluate(
        async ({ dId, csrf }) => {
          const d = await (await fetch(`/api/amendments/${encodeURIComponent(dId)}`)).json();
          await fetch(`/api/amendments/${encodeURIComponent(dId)}/approve`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({ revisionId: d.draft.currentRevisionId, approvalNote: 'Approve Rev 2' }),
          });
        },
        { dId: draftId, csrf: await pageCert.evaluate(() => authState.csrfToken) }
      );

      await pageEd.evaluate(
        async ({ dId, csrf }) => {
          const res = await fetch(`/api/amendments/${encodeURIComponent(dId)}/export`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({ requireApproved: true }),
          });
          if (res.status !== 201) throw new Error(`Expected 201 export, got ${res.status}`);
        },
        { dId: draftId, csrf: await pageEd.evaluate(() => authState.csrfToken) }
      );
      assert.equal(
        (await db.pool.query('SELECT COUNT(*)::int AS cnt FROM enacted_amendments')).rows[0].cnt,
        0,
        'M2 export must not create enacted_amendments'
      );

      // 4b. Intake enacted amendment with discrepancy against Rev 2 & future effective date (2028-06-01)
      const eaId = await pageEd.evaluate(
        async ({ wsId, dId, uid, text, csrf }) => {
          const res = await fetch('/api/enacted-amendments', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              workspaceId: wsId,
              collectionCode: 'g',
              draftId: dId,
              targetEditionDate: '2027-07-01',
              approvalDate: '2027-04-05',
              effectiveDate: '2028-06-01',
              enactingAuthority: '2027 Annual Town Meeting Art. 14',
              voteRecord: '2/3 majority (195-31)',
              sourceEvidence: {
                documentTitle: 'Town Clerk Certified Vote Record Art. 14',
                meetingDate: '2027-04-05',
                redistributionStatus: 'confirmed_public_record',
              },
              adoptedProvisions: [
                {
                  operation: 'modify',
                  provisionNum: '4-1-1',
                  draftProvisionUid: uid,
                  text,
                },
              ],
              idempotencyKey: 'm3-e2e-enact-2027-art14',
            }),
          });
          const data = await res.json();
          return data.enactedAmendment.id;
        },
        {
          wsId: teamWsId,
          dId: draftId,
          uid: prov307Uid,
          text: adoptedText,
          csrf: await pageEd.evaluate(() => authState.csrfToken),
        }
      );
      assert.ok(eaId);

      // Certifier opens #publish -> Enacted amendments tab and sees discrepancy_blocked & no certify button
      await pageCert.goto(`${srv.baseUrl}/#publish/amendments`);
      await selectPublishWorkspace(pageCert, teamWsId);
      await pageCert.waitForSelector(`section[data-ea-id="${eaId}"] .tag:has-text("discrepancy blocked")`);
      assert.match(await pageCert.locator(`section[data-ea-id="${eaId}"]`).innerText(), /Discrepancy detected/);
      assert.equal(await pageCert.locator(`section[data-ea-id="${eaId}"] .ea-certify-btn`).count(), 0);

      // Update M2 draft Rev 3 to match adopted wording & approve Rev 3
      await pageEd.evaluate(
        async ({ dId, uid, text, csrf }) => {
          await fetch(`/api/amendments/${encodeURIComponent(dId)}/revisions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              expectedRevision: 2,
              idempotencyKey: 'm3-e2e-enact-rev3',
              summaryNote: 'Reconcile draft wording to match ATM Art. 14',
              operations: [
                {
                  type: 'replace',
                  provisionUid: uid,
                  text,
                  rationale: 'Align with Town Meeting adopted text',
                },
              ],
            }),
          });
        },
        { dId: draftId, uid: prov307Uid, text: adoptedText, csrf: await pageEd.evaluate(() => authState.csrfToken) }
      );
      await pageCert.evaluate(
        async ({ dId, csrf }) => {
          const d = await (await fetch(`/api/amendments/${encodeURIComponent(dId)}`)).json();
          await fetch(`/api/amendments/${encodeURIComponent(dId)}/approve`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({ revisionId: d.draft.currentRevisionId, approvalNote: 'Approve reconciled Rev 3' }),
          });
        },
        { dId: draftId, csrf: await pageCert.evaluate(() => authState.csrfToken) }
      );

      // Editor clicks Reconcile in #publish UI -> status becomes reconciled
      await pageEd.goto(`${srv.baseUrl}/#publish/amendments`);
      await selectPublishWorkspace(pageEd, teamWsId);
      await pageEd.waitForSelector(`section[data-ea-id="${eaId}"] .ea-reconcile-btn`);
      await pageEd.click(`section[data-ea-id="${eaId}"] .ea-reconcile-btn`);
      await pageEd.waitForSelector(`section[data-ea-id="${eaId}"] .tag:has-text("reconciled")`);

      // Editor cannot certify (missing certify_amendment & separation-of-duties)
      assert.equal(await pageEd.locator(`section[data-ea-id="${eaId}"] .ea-certify-btn`).count(), 0);
      const edCertStatus = await pageEd.evaluate(
        async ({ id, csrf }) => {
          const res = await fetch(`/api/enacted-amendments/${encodeURIComponent(id)}/certify`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({}),
          });
          return res.status;
        },
        { id: eaId, csrf: await pageEd.evaluate(() => authState.csrfToken) }
      );
      assert.equal(edCertStatus, 403);

      // Certifier certifies in #publish UI with private certificationNote
      await navigateFresh(pageCert, `${srv.baseUrl}/#publish/amendments`);
      await selectPublishWorkspace(pageCert, teamWsId);
      await pageCert.waitForSelector(`section[data-ea-id="${eaId}"] .ea-certify-btn`);
      await pageCert.fill(`section[data-ea-id="${eaId}"] .ea-cert-note`, privateCertNote);
      await pageCert.click(`section[data-ea-id="${eaId}"] .ea-certify-btn`);
      await pageCert.waitForSelector(`section[data-ea-id="${eaId}"] .tag:has-text("certified")`);

      // Certifier cannot publish own certified amendment
      assert.equal(await pageCert.locator(`section[data-ea-id="${eaId}"] .pub-open-confirm`).count(), 0);

      // Publisher publishes enacted edition via #publish UI
      await navigateFresh(pagePub, `${srv.baseUrl}/#publish/amendments`);
      await selectPublishWorkspace(pagePub, teamWsId);
      await pagePub.waitForSelector(`section[data-ea-id="${eaId}"] .pub-open-confirm`);
      await pagePub.click(`section[data-ea-id="${eaId}"] .pub-open-confirm`);
      await pagePub.waitForSelector('#pub-confirm-panel');
      await pagePub.check('#pub-confirm-check');
      await pagePub.click('#pub-confirm-go');
      await pagePub.waitForSelector('#pub-live-job .tag:has-text("verified")');

      // 4c. Fresh anonymous browser verifies future effective date:
      // Active effective edition stays 2026-10-05 while banner links to Adopted — effective 2028-06-01
      const anonFutureCtx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
      const anonFuturePage = await anonFutureCtx.newPage();
      try {
        await anonFuturePage.goto(`${srv.baseUrl}/#read/g/town-meeting-elections`);
        await anonFuturePage.waitForSelector('.edition-banner.adopted');
        assert.equal(await anonFuturePage.locator('select').count(), 0, '#library must stay <select>-free');
        const effectiveMeta = await anonFuturePage.locator('.streammeta').innerText();
        assert.match(effectiveMeta, /Oct 5, 2026 edition · Effective/);
        assert.match(
          await anonFuturePage.locator('.edition-banner.adopted').innerText(),
          /Adopted amendment pending effective date \(effective 2028-06-01\)/
        );
        // Active effective edition text must NOT yet contain the 2027 ATM Art. 14 text
        assert.equal((await anonFuturePage.locator('#law').innerText()).includes('2027 ATM Art. 14'), false);

        // Follow banner link to #code/2027-07-01/g/...
        await anonFuturePage.click('.edition-banner.adopted a.btn');
        await anonFuturePage.waitForSelector('.edition-banner.adopted:has-text("Adopted — effective 2028-06-01")');
        assert.match(await anonFuturePage.locator('#law').innerText(), /2027 ATM Art\. 14/);

        // Confirm private certification note and private M2 draft name never leak
        const pubHtml = await (await fetch(`${srv.baseUrl}/Lex.html`)).text();
        assert.equal(pubHtml.includes(privateCertNote), false);
        assert.equal(pubHtml.includes(privateM2DraftName), false);
      } finally {
        await anonFutureCtx.close();
      }

      // 4d. Advance effective date via LEX_EFFECTIVE_DATE_OVERRIDE -> edition activates as effective
      srv.app.locals.config = loadConfig({
        ...srv.baseEnv,
        LEX_EFFECTIVE_DATE_OVERRIDE: '2028-06-02',
      });
      const histAfterEff = await (await fetch(`${srv.baseUrl}/api/public/history?collectionCode=g`)).json();
      assert.equal(histAfterEff.editions.find((e) => e.editionDate === '2027-07-01')?.editionStatus, 'effective');
      assert.equal(histAfterEff.editions.find((e) => e.editionDate === '2026-10-05')?.editionStatus, 'superseded');

      const anonEffCtx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
      const anonEffPage = await anonEffCtx.newPage();
      try {
        await anonEffPage.goto(`${srv.baseUrl}/#read/g/town-meeting-elections`);
        await anonEffPage.waitForSelector('#law');
        assert.match(await anonEffPage.locator('.streammeta').innerText(), /2027-07-01 edition · Effective/);
        assert.match(await anonEffPage.locator('#law').innerText(), /2027 ATM Art\. 14/);

        // Old 2026-10-05 edition URL remains preserved & browsable as Superseded
        await anonEffPage.goto(`${srv.baseUrl}/#code/2026-10-05/g/4-2-1`);
        await anonEffPage.waitForSelector('.edition-banner.superseded');
        assert.match(await anonEffPage.locator('.edition-banner.superseded').innerText(), /Superseded edition \(2026-10-05\)/);
      } finally {
        await anonEffCtx.close();
      }

      // 4e. Verify invariance: only 1 enacted_amendments row and 1 legislative_enactment event exist
      const finalEaCnt = (await db.pool.query('SELECT COUNT(*)::int AS cnt FROM enacted_amendments')).rows[0].cnt;
      const finalLegCnt = (
        await db.pool.query(`SELECT COUNT(*)::int AS cnt FROM editorial_events WHERE event_category = 'legislative_enactment'`)
      ).rows[0].cnt;
      assert.equal(finalEaCnt, 1);
      assert.equal(finalLegCnt, 1);

      assert.deepEqual(errEd, []);
      assert.deepEqual(errCert, []);
      assert.deepEqual(errPub, []);
    } finally {
      await ctxEd.close();
      await ctxCert.close();
      await ctxPub.close();
    }
  });
});
