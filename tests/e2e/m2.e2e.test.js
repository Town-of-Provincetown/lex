'use strict';

const { test, suite, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const JSZip = require('jszip');

const { runMigrations } = require('../../server/db/migrate');
const { seedDatabase } = require('../../server/seed/seed');
const { hashPassword, sha256 } = require('../../server/lib/crypto');
const {
  extractPlainParagraphsFromDocx,
  simulateAcceptAllAndRejectAll,
} = require('../../server/lib/docx-exporter');
const { createEphemeralDb } = require('../db/test-helper');
const { getFixtureV1PdfBuffer } = require('../fixtures/post-555-cmr-3-fixture');
const {
  launchChromium,
  startTestServer,
  waitForCondition,
  waitForOutboxRecord,
  extractHashFromUrl,
  signInViaUi,
  signOutViaUi,
  createOutboxTempFile,
  assertNoPageErrors,
} = require('./helpers');

async function readDownloadBuffer(download) {
  const filePath = await download.path();
  return fs.readFileSync(filePath);
}

async function selectWorkspaceInPostReview(page, wsId) {
  await page.waitForSelector('#pr-ws-select');
  const current = await page.locator('#pr-ws-select').inputValue();
  if (current !== wsId) {
    await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/amendments?workspaceId=${wsId}`) && r.status() === 200),
      page.selectOption('#pr-ws-select', wsId),
    ]);
    await page.waitForFunction(
      (expected) =>
        document.querySelector('#pr-ws-select')?.value === expected &&
        typeof prState !== 'undefined' &&
        prState.workspaceId === expected,
      wsId
    );
  }
}

async function waitForDraftCollabReady(page, draftId, draftNamePrefix) {
  await page.waitForSelector(`h3:has-text("${draftNamePrefix}")`);
  await page.waitForFunction((expectedDraftId) => {
    const sess = typeof LexCollabClient !== 'undefined' ? LexCollabClient.getSessionState() : null;
    const statusText = document.querySelector('#pr-sync-status')?.textContent || '';
    return Boolean(
      sess &&
        sess.draftId === expectedDraftId &&
        sess.ws &&
        sess.ws.readyState === 1 &&
        statusText.includes('Live synced')
    );
  }, draftId);
}

suite('Milestone 2 POST 555 CMR 3.00 Multi-User Playwright E2E Suite', { timeout: 240000 }, () => {
  let db;
  let outbox;
  let srv;
  let browser;

  const ownerEmail = 'm2-owner@town.test';
  const ownerPassword = 'M2OwnerPassword123!';
  const reviewerEmail = 'm2-reviewer@town.test';
  const reviewerPassword = 'M2ReviewerPass123!';
  const editorAEmail = 'm2-editor-a@town.test';
  const editorAPassword = 'M2EditorAPass123!';
  const editorBEmail = 'm2-editor-b@town.test';
  const editorBPassword = 'M2EditorBPass123!';
  const outsiderEmail = 'm2-outsider@other.test';
  const outsiderPassword = 'M2OutsiderPass123!';

  let teamWsId = null;
  let baselineId = null;
  let draftAId = null;
  let draftBId = null;
  let editorAUserId = null;
  let editorBUserId = null;
  let reviewerUserId = null;
  let ownerUserId = null;
  let outsiderUserId = null;
  let uid307 = null;
  let uid302 = null;
  let uid304h = null;
  let baselineText307 = '';
  let baselineText304h = '';
  let expectedProvisionCount = 0;

  const internalCommentText = 'INTERNAL COUNSEL NOTE: verify assistant harbormaster staffing hours';

  before(async () => {
    db = await createEphemeralDb('lex_m2_e2e');
    outbox = createOutboxTempFile();
    await runMigrations({ pool: db.pool });
    const bootstrapHash = await hashPassword(ownerPassword);
    await seedDatabase({
      pool: db.pool,
      config: {
        bootstrapEmail: ownerEmail,
        bootstrapHash,
      },
    });
    srv = await startTestServer({
      pool: db.pool,
      databaseUrl: db.dbUrl,
      outboxFile: outbox.outboxFile,
      bootstrapEmail: ownerEmail,
      bootstrapHash,
    });
    browser = await launchChromium();
  });

  after(async () => {
    if (browser) await browser.close().catch(() => {});
    if (srv) await srv.close().catch(() => {});
    if (outbox) outbox.cleanup();
    if (db) await db.cleanup().catch(() => {});
  });

  test('1. Anonymous isolation, layout invariants, and unauthorized #post-review protection', async () => {
    for (const [width, height] of [
      [1360, 900],
      [390, 844],
    ]) {
      const ctx = await browser.newContext({ viewport: { width, height } });
      const page = await ctx.newPage();
      const pageErrors = assertNoPageErrors(page, `m2-anon-${width}`);
      page.setDefaultTimeout(15000);

      const apiRequests = [];
      page.on('response', (res) => {
        const url = res.url();
        if (url.includes('/api/baselines') || url.includes('/api/amendments') || url.includes('/api/rule-lab')) {
          apiRequests.push({ url, status: res.status() });
        }
      });

      try {
        await page.goto(`${srv.baseUrl}/`);
        await page.waitForSelector('.lex-home');
        assert.match(await page.locator('.home-model').innerText(), /Lean 4/);
        assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
        await page.goto(`${srv.baseUrl}/#library`);
        await page.waitForSelector('#block-4-1-1');
        await page.waitForSelector('#header-signin');

        const anonCheck = await page.evaluate(() => ({
          postReviewLinkCount: document.querySelectorAll('#header-post-review').length,
          selectCount: document.querySelectorAll('select').length,
          scrollWidth: document.body.scrollWidth,
          docScrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          bodyText: document.body.innerText,
        }));

        assert.equal(anonCheck.postReviewLinkCount, 0, '#header-post-review must be absent for anonymous readers');
        assert.equal(anonCheck.selectCount, 0, '#library must have zero <select> elements');
        assert.ok(
          anonCheck.scrollWidth <= anonCheck.innerWidth && anonCheck.docScrollWidth <= anonCheck.innerWidth,
          `Anonymous layout overflow at ${width}: scrollWidth=${anonCheck.scrollWidth}, innerWidth=${anonCheck.innerWidth}`
        );
        assert.doesNotMatch(anonCheck.bodyText, /555 CMR 3\.00|POST Review/i);

        // Navigating to #post-review anonymously shows only sign-in prompt and leaks zero private data
        await page.goto(`${srv.baseUrl}/#post-review`);
        await page.waitForSelector('h1:has-text("POST 555 CMR 3.00 Review")');
        const prText = await page.locator('main').innerText();
        assert.match(prText, /Sign in to an authorized Town workspace account/i);
        assert.ok(await page.locator('main a[href="#account"]').isVisible());
        assert.equal(await page.locator('#post-review-root').count(), 0);
        assert.equal(apiRequests.length, 0, 'Anonymous #post-review must not issue private workspace API calls');

        // Direct API checks remain denied (401)
        const unauthStatuses = await page.evaluate(async () => {
          const [r1, r2] = await Promise.all([
            fetch('/api/baselines?workspaceId=00000000-0000-0000-0000-000000000000'),
            fetch('/api/amendments?workspaceId=00000000-0000-0000-0000-000000000000'),
          ]);
          return [r1.status, r2.status];
        });
        assert.deepEqual(unauthStatuses, [401, 401]);

        assert.deepEqual(pageErrors, []);
      } finally {
        await ctx.close();
      }
    }
  });

  test('2. Account onboarding, workspace roles, baseline import, correction, and confirmation gate (#9)', async () => {
    const ctxOwner = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const pageOwner = await ctxOwner.newPage();
    const ownerErrors = assertNoPageErrors(pageOwner, 'owner-setup');
    pageOwner.setDefaultTimeout(15000);

    try {
      await signInViaUi(pageOwner, srv.baseUrl, { email: ownerEmail, password: ownerPassword });
      await pageOwner.waitForSelector('#account-admin h2:has-text("Platform User Administration")');
      ownerUserId = await pageOwner.evaluate(() => authState.user.id);

      // Invite Reviewer, Editor A, Editor B, and Outsider
      for (const [email, name] of [
        [reviewerEmail, 'Town Reviewer'],
        [editorAEmail, 'Editor Alice'],
        [editorBEmail, 'Editor Bob'],
        [outsiderEmail, 'Outside Observer'],
      ]) {
        await pageOwner.fill('#adm-email', email);
        await pageOwner.fill('#adm-name', name);
        await pageOwner.click('#adm-create-user');
        await pageOwner.waitForSelector('#adm-link-out input[value*="#setup/"]');
      }

      // Create team workspace (allowSelfApproval defaults to false)
      await pageOwner.fill('#ws-create-name', 'POST 555 CMR Review Team');
      await pageOwner.click('#ws-create-btn');
      await pageOwner.waitForSelector('h3:has-text("POST 555 CMR Review Team")');
      teamWsId = await pageOwner.evaluate(() => authState.activeWorkspaceId);
      assert.ok(teamWsId);
    } finally {
      await ctxOwner.close();
    }

    // Complete setup for all 4 invited users via outbox links
    const invitees = [
      [reviewerEmail, 'Town Reviewer', reviewerPassword],
      [editorAEmail, 'Editor Alice', editorAPassword],
      [editorBEmail, 'Editor Bob', editorBPassword],
      [outsiderEmail, 'Outside Observer', outsiderPassword],
    ];
    for (const [email, displayName, password] of invitees) {
      const rec = await waitForOutboxRecord(
        outbox.outboxFile,
        (r) => r.to === email && r.purpose === 'account_setup'
      );
      const setupHash = extractHashFromUrl(rec.url);
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(15000);
      try {
        await page.goto(`${srv.baseUrl}/${setupHash}`);
        await page.waitForSelector('#setup-submit');
        await page.fill('#setup-name', displayName);
        await page.fill('#setup-pass', password);
        await page.fill('#setup-pass2', password);
        await page.click('#setup-submit');
        await page.waitForSelector('#header-account');
        const uid = await page.evaluate(() => authState.user.id);
        if (email === reviewerEmail) reviewerUserId = uid;
        else if (email === editorAEmail) editorAUserId = uid;
        else if (email === editorBEmail) editorBUserId = uid;
        else if (email === outsiderEmail) outsiderUserId = uid;
      } finally {
        await ctx.close();
      }
    }

    // Owner invites Reviewer (reviewer), Editor A (editor), Editor B (editor) to team workspace; Outsider stays out
    const ctxInvite = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const pageInvite = await ctxInvite.newPage();
    pageInvite.setDefaultTimeout(15000);
    const inviteHashes = {};
    try {
      await signInViaUi(pageInvite, srv.baseUrl, { email: ownerEmail, password: ownerPassword });
      await pageInvite.waitForSelector('#ws-active-select');
      await pageInvite.waitForSelector('#ws-members-wrap h4');
      if ((await pageInvite.locator('#ws-active-select').inputValue()) !== teamWsId) {
        await pageInvite.selectOption('#ws-active-select', teamWsId);
        await pageInvite.waitForSelector('h3:has-text("POST 555 CMR Review Team")');
        await pageInvite.waitForSelector('#ws-members-wrap h4');
      }
      await pageInvite.waitForSelector('#inv-email');

      for (const [email, role] of [
        [reviewerEmail, 'reviewer'],
        [editorAEmail, 'editor'],
        [editorBEmail, 'editor'],
      ]) {
        await pageInvite.fill('#inv-email', email);
        await pageInvite.selectOption('#inv-role', role);
        await pageInvite.click('#inv-send');
        const linkInput = pageInvite.locator('#inv-result input[aria-label="Invitation link"]');
        await linkInput.waitFor({ state: 'visible' });
        inviteHashes[email] = extractHashFromUrl(await linkInput.inputValue());
      }
    } finally {
      await ctxInvite.close();
    }

    // Each workspace member accepts invitation
    for (const [email, password] of [
      [reviewerEmail, reviewerPassword],
      [editorAEmail, editorAPassword],
      [editorBEmail, editorBPassword],
    ]) {
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(15000);
      try {
        await signInViaUi(page, srv.baseUrl, { email, password });
        await page.goto(`${srv.baseUrl}/${inviteHashes[email]}`);
        await page.waitForSelector('#accept-invite-btn');
        await page.click('#accept-invite-btn');
        await page.waitForSelector('h1:has-text("Account & Workspaces")');
        assert.match(await page.locator('main').innerText(), /Joined workspace POST 555 CMR Review Team/);
      } finally {
        await ctx.close();
      }
    }

    // Reviewer imports V1 synthetic PDF fixture, verifies pending_review, records correction, and confirms
    const ctxRev = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxEdA = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const pageRev = await ctxRev.newPage();
    const pageEdA = await ctxEdA.newPage();
    const revErrors = assertNoPageErrors(pageRev, 'reviewer-baseline');
    const edAErrors = assertNoPageErrors(pageEdA, 'editorA-baseline');
    pageRev.setDefaultTimeout(15000);
    pageEdA.setDefaultTimeout(15000);

    try {
      await signInViaUi(pageRev, srv.baseUrl, { email: reviewerEmail, password: reviewerPassword });
      await pageRev.click('#header-post-review');
      await selectWorkspaceInPostReview(pageRev, teamWsId);
      await pageRev.waitForSelector('#pr-imp-file');

      const v1Buffer = getFixtureV1PdfBuffer();
      await pageRev.setInputFiles('#pr-imp-file', {
        name: '555-CMR-3.00-V1.pdf',
        mimeType: 'application/pdf',
        buffer: v1Buffer,
      });
      await pageRev.click('#pr-imp-submit');
      await pageRev.waitForSelector('.pr-manual-banner:has-text("Imported")');
      await pageRev.waitForSelector('.pr-badge-pending:has-text("pending_review")');

      baselineId = await pageRev.evaluate(() => prState.selectedBaselineId);
      expectedProvisionCount = await pageRev.evaluate(
        () => (prState.baselineDetail?.provisions || []).length
      );
      assert.ok(baselineId);
      assert.ok(expectedProvisionCount >= 20, `Expected >= 20 extracted provisions, got ${expectedProvisionCount}`);

      // Verify unconfirmed baseline cannot start drafting in UI or API (422)
      await signInViaUi(pageEdA, srv.baseUrl, { email: editorAEmail, password: editorAPassword });
      await pageEdA.click('#header-post-review');
      await selectWorkspaceInPostReview(pageEdA, teamWsId);
      await pageEdA.click('[data-pr-tab="drafts"]');
      await pageEdA.waitForSelector('h2:has-text("Alternative Amendment Drafts")');
      assert.equal(await pageEdA.locator('#pr-new-draft-btn').count(), 0);
      assert.match(
        await pageEdA.locator('#post-review-root').innerText(),
        /Confirm a baseline edition before creating amendment drafts/i
      );

      const unconfirmedStatus = await pageEdA.evaluate(
        async ({ wsId, edId, csrf }) => {
          const res = await fetch('/api/amendments', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              workspaceId: wsId,
              baselineEditionId: edId,
              name: 'Should Be Blocked',
            }),
          });
          return res.status;
        },
        {
          wsId: teamWsId,
          edId: baselineId,
          csrf: await pageEdA.evaluate(() => authState.csrfToken),
        }
      );
      assert.equal(unconfirmedStatus, 422, 'Unconfirmed baseline must return 422 on draft creation');

      // Reviewer records an extraction correction on 3.01(1) (non-Rule-Lab provision)
      await pageRev.selectOption('#pr-corr-anchor', '3.01(1)');
      await pageRev.selectOption('#pr-corr-field', 'text_content');
      await pageRev.fill(
        '#pr-corr-val',
        '(1) 555 CMR 3.00 establishes baseline rules for determining covered law enforcement agencies and officers pursuant to M.G.L. c. 6E, § 1.'
      );
      await pageRev.fill('#pr-corr-rationale', 'Normalize section symbol § 1 from PDF extraction.');
      await pageRev.click('#pr-corr-submit');
      await pageRev.waitForSelector('.pr-manual-banner:has-text("Extraction correction recorded")');
      await pageRev.waitForSelector('.pr-badge-pending:has-text("Corrected")');
      await pageRev.waitForSelector('summary:has-text("Audited Extraction Corrections (1)")');

      // Reviewer confirms baseline
      await pageRev.fill('#pr-confirm-note', 'Verified against official V1 synthetic POST PDF.');
      await pageRev.click('#pr-confirm-btn');
      await pageRev.waitForSelector('.pr-manual-banner:has-text("Baseline extraction confirmed")');
      await pageRev.waitForSelector('.pr-badge-confirmed:has-text("confirmed")');

      // Editor A reloads Drafts & Review and sees confirmed baseline available for drafting
      await pageEdA.click('[data-pr-tab="drafts"]');
      await pageEdA.waitForSelector('#pr-new-draft-btn');
      const baseOptions = await pageEdA.locator('#pr-new-draft-base option').allInnerTexts();
      assert.ok(baseOptions.some((txt) => txt.includes('2026-09-20')));

      assert.deepEqual(ownerErrors, []);
      assert.deepEqual(revErrors, []);
      assert.deepEqual(edAErrors, []);
    } finally {
      await ctxRev.close();
      await ctxEdA.close();
    }
  });

  test('3. Drafting, forking, live multi-editor WebSocket sync, offline/reconnect recovery, redline toggle & restore (#10, #11)', async () => {
    const ctxA = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxB = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const errA = assertNoPageErrors(pageA, 'collab-A');
    const errB = assertNoPageErrors(pageB, 'collab-B');
    pageA.setDefaultTimeout(15000);
    pageB.setDefaultTimeout(15000);

    try {
      await signInViaUi(pageA, srv.baseUrl, { email: editorAEmail, password: editorAPassword });
      await pageA.click('#header-post-review');
      await selectWorkspaceInPostReview(pageA, teamWsId);
      await pageA.click('[data-pr-tab="drafts"]');
      await pageA.waitForSelector('#pr-new-draft-btn');

      // Editor A creates Option A
      await pageA.fill('#pr-new-draft-name', 'Option A - Maritime Carveout');
      await pageA.click('#pr-new-draft-btn');
      await pageA.waitForSelector('.pr-manual-banner:has-text("Created draft")');
      draftAId = await pageA.evaluate(() => prState.selectedDraftId);
      assert.ok(draftAId);

      // Navigate explicitly to #post-review/:draftId
      await pageA.goto(`${srv.baseUrl}/#post-review/${draftAId}`);
      await waitForDraftCollabReady(pageA, draftAId, 'Option A - Maritime Carveout');

      // Capture provision UIDs & baseline texts for 3.07, 3.02, and 3.04(1)(h)
      const provMeta = await pageA.evaluate(() => {
        const list = prState.liveProvisions || [];
        const p307 = list.find((p) => p.baselineAnchorKey === '3.07');
        const p302 = list.find((p) => p.baselineAnchorKey === '3.02');
        const p304h = list.find((p) => p.baselineAnchorKey === '3.04(1)(h)');
        return {
          uid307: p307?.provisionUid,
          text307: p307?.text || '',
          uid302: p302?.provisionUid,
          uid304h: p304h?.provisionUid,
          text304h: p304h?.text || '',
        };
      });
      uid307 = provMeta.uid307;
      uid302 = provMeta.uid302;
      uid304h = provMeta.uid304h;
      baselineText307 = provMeta.text307;
      baselineText304h = provMeta.text304h;
      assert.ok(uid307 && uid302 && uid304h);

      // Fork a second alternative (Option B) before testing non-destructive restore later
      await pageA.fill('#pr-fork-name', 'Option B - Minimal Clarification');
      await pageA.click('#pr-fork-btn');
      await pageA.waitForSelector('.pr-manual-banner:has-text("Forked alternative")');
      draftBId = await pageA.evaluate(() => prState.selectedDraftId);
      assert.ok(draftBId && draftBId !== draftAId);

      // Switch back to Option A via draft selector
      await pageA.selectOption('#pr-draft-select', draftAId);
      await waitForDraftCollabReady(pageA, draftAId, 'Option A - Maritime Carveout');

      // Editor B joins the exact same workspace draft in a second browser context
      await signInViaUi(pageB, srv.baseUrl, { email: editorBEmail, password: editorBPassword });
      await pageB.click('#header-post-review');
      await selectWorkspaceInPostReview(pageB, teamWsId);
      await pageB.goto(`${srv.baseUrl}/#post-review/${draftAId}`);
      await waitForDraftCollabReady(pageB, draftAId, 'Option A - Maritime Carveout');

      // Simultaneous live co-editing via UI + WebSocket sync:
      // Editor A opens Live Co-Edit on 3.07; Editor B opens Live Co-Edit on 3.04(1)(h)
      await pageA.click(`.pr-live-edit-toggle[data-uid="${uid307}"]`);
      await pageB.click(`.pr-live-edit-toggle[data-uid="${uid304h}"]`);
      await pageA.waitForSelector('#pr-live-textarea');
      await pageB.waitForSelector('#pr-live-textarea');

      // Verify presence pills show both Editor Alice and Editor Bob on both pages
      await pageA.waitForFunction(() => {
        const text = document.querySelector('#pr-presence-bar')?.innerText || '';
        return text.includes('Editor Alice') && text.includes('Editor Bob');
      });
      await pageB.waitForFunction(() => {
        const text = document.querySelector('#pr-presence-bar')?.innerText || '';
        return text.includes('Editor Alice') && text.includes('Editor Bob');
      });

      const edited307Live = `${baselineText307} [Live edit by Alice]`;
      const edited304hLive = `${baselineText304h} [Live edit by Bob]`;

      await Promise.all([
        pageA.fill('#pr-live-textarea', edited307Live),
        pageB.fill('#pr-live-textarea', edited304hLive),
      ]);

      // Both editors converge in real time via WebSocket broadcast
      await pageB.waitForFunction(
        ({ uid, suffix }) =>
          (document.querySelector(`[data-pr-text-uid="${uid}"]`)?.textContent || '').includes(suffix),
        { uid: uid307, suffix: '[Live edit by Alice]' }
      );
      await pageA.waitForFunction(
        ({ uid, suffix }) =>
          (document.querySelector(`[data-pr-text-uid="${uid}"]`)?.textContent || '').includes(suffix),
        { uid: uid304h, suffix: '[Live edit by Bob]' }
      );

      // Verify word-level accessible redline (<ins>/<del>) vs clean text toggle on pageB
      const redlineInsCount = await pageB.locator(`[data-pr-text-uid="${uid307}"] ins.lex-ins`).count();
      assert.ok(redlineInsCount >= 1, 'Accessible redline mode must render <ins class="lex-ins">');
      const srOnlyText = await pageB
        .locator(`[data-pr-text-uid="${uid307}"] ins.lex-ins .sr-only`)
        .first()
        .innerText();
      assert.match(srOnlyText, /Added:/);

      await pageB.click('#pr-redline-toggle');
      await pageB.waitForSelector('#pr-redline-toggle:has-text("Showing: Clean Text")');
      assert.equal(await pageB.locator(`[data-pr-text-uid="${uid307}"] ins.lex-ins`).count(), 0);
      await pageB.click('#pr-redline-toggle');
      await pageB.waitForSelector('#pr-redline-toggle:has-text("Showing: Word-Level Redline")');

      // Offline edit & reconnect recovery on Editor B:
      // Close Editor A's live editor on 3.07 first, keep Editor B on 3.07, take B offline and drop its socket
      await pageA.click(`.pr-live-edit-toggle[data-uid="${uid307}"]`);
      await pageB.click(`.pr-live-edit-toggle[data-uid="${uid307}"]`);
      await pageB.waitForSelector(`#pr-live-textarea[data-uid="${uid307}"]`);

      await ctxB.setOffline(true);
      await pageB.evaluate(() => {
        const s = LexCollabClient.getSessionState();
        if (s && s.ws) s.ws.close();
      });
      await pageB.waitForSelector('#pr-sync-status:has-text("Reconnecting")');

      // While B is offline, B edits 3.07 (queued in localStorage lex:collab:<userB>:<draftA>)
      // AND A concurrently edits 3.04(1)(h) online!
      const bOfflineText = `${edited307Live} [Offline recovery by Bob]`;
      await pageB.fill('#pr-live-textarea', bOfflineText);

      const hasQueuedOfflineOp = await pageB.evaluate(
        ({ uid, did }) => {
          const raw = localStorage.getItem(`lex:collab:${uid}:${did}`);
          return Boolean(raw && JSON.parse(raw).length > 0);
        },
        { uid: editorBUserId, did: draftAId }
      );
      assert.equal(hasQueuedOfflineOp, true, 'Offline op must be queued in localStorage lex:collab:*');

      await pageA.click(`.pr-live-edit-toggle[data-uid="${uid304h}"]`);
      await pageA.waitForSelector(`#pr-live-textarea[data-uid="${uid304h}"]`);
      await pageA.fill('#pr-live-textarea', `${edited304hLive} [Concurrent Alice]`);

      // Reconnect B -> queued op flushes to server, missed op from A replays to B, both converge
      await ctxB.setOffline(false);
      await pageB.waitForSelector('#pr-sync-status:has-text("Live synced")');

      await waitForCondition(
        async () =>
          pageB.evaluate(
            ({ uid, did }) => localStorage.getItem(`lex:collab:${uid}:${did}`) === null,
            { uid: editorBUserId, did: draftAId }
          ),
        { message: 'Offline collab queue did not flush and clear on reconnect' }
      );

      await pageA.waitForFunction(
        ({ uid, suffix }) =>
          (document.querySelector(`[data-pr-text-uid="${uid}"]`)?.textContent || '').includes(suffix),
        { uid: uid307, suffix: '[Offline recovery by Bob]' }
      );
      await pageB.waitForFunction(
        ({ uid, suffix }) =>
          (document.querySelector(`[data-pr-text-uid="${uid}"]`)?.textContent || '').includes(suffix),
        { uid: uid304h, suffix: '[Concurrent Alice]' }
      );

      // Checkpoint live CRDT edits as Rev 2
      await pageA.click('#pr-checkpoint-btn');
      await pageA.waitForSelector(`h3:has-text("Option A - Maritime Carveout · Revision 2")`);

      // Non-destructive restore of Rev 1 as Rev 3 -> leaves Option B completely untouched
      await pageA.click('summary:has-text("Revision History & Non-Destructive Restore")');
      const rev1Id = await pageA.evaluate(
        () => prState.revisions.find((r) => r.revisionNumber === 1)?.id
      );
      assert.ok(rev1Id);
      await pageA.click(`.pr-restore-rev[data-rev-id="${rev1Id}"]`);
      await pageA.waitForSelector(`h3:has-text("Option A - Maritime Carveout · Revision 3")`);

      // Verify Option B remains intact at rev 1
      const optionBCheck = await pageA.evaluate(async (id) => {
        const res = await fetch(`/api/amendments/${encodeURIComponent(id)}`);
        return res.json();
      }, draftBId);
      assert.equal(optionBCheck.draft.name, 'Option B - Minimal Clarification');
      assert.equal(optionBCheck.draft.currentRevisionNumber, 1);

      // Commit a structured Rev 4 on 3.07 with rationale & authorityRefs for downstream review/export
      await pageA.click(`.pr-rev-edit-toggle[data-uid="${uid307}"]`);
      const form307 = pageA.locator(`#pr-rev-form-${uid307}`);
      await form307
        .locator('.pr-rev-text')
        .fill(
          'Harbormasters and assistant harbormasters conducting routine maritime duty without carrying firearms or exercising general arrest powers are exempt under 555 CMR 3.08(1)(a).'
        );
      await form307
        .locator('.pr-rev-rationale')
        .fill('Clarify municipal harbormaster exemption from POST certification.');
      await form307.locator('.pr-rev-refs').fill('M.G.L. c. 6E § 1, 555 CMR 3.08(1)(a)');
      await form307.locator('.pr-rev-commit').click();
      await pageA.waitForSelector(`h3:has-text("Option A - Maritime Carveout · Revision 4")`);

      assert.deepEqual(errA, []);
      assert.deepEqual(errB, []);
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });

  test('4. Anchored threads, conflicting suggestions, acceptance with rationale, and thread resolve/reopen (#12)', async () => {
    const ctxRev = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxEdA = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const pageRev = await ctxRev.newPage();
    const pageEdA = await ctxEdA.newPage();
    const revErrors = assertNoPageErrors(pageRev, 'review-rev');
    const edAErrors = assertNoPageErrors(pageEdA, 'review-edA');
    pageRev.setDefaultTimeout(15000);
    pageEdA.setDefaultTimeout(15000);

    try {
      await signInViaUi(pageRev, srv.baseUrl, { email: reviewerEmail, password: reviewerPassword });
      await pageRev.click('#header-post-review');
      await selectWorkspaceInPostReview(pageRev, teamWsId);
      await pageRev.goto(`${srv.baseUrl}/#post-review/${draftAId}`);
      await pageRev.waitForSelector(`.pr-focus-prov[data-uid="${uid307}"]`);

      // Focus 3.07 in Review Panel
      await pageRev.click(`.pr-focus-prov[data-uid="${uid307}"]`);

      // Reviewer creates an anchored thread with internal comment
      await pageRev.fill('#pr-anchor-quote', 'routine maritime duty');
      await pageRev.fill('#pr-thread-body', internalCommentText);
      await pageRev.click('#pr-create-thread-btn');
      await pageRev.waitForSelector('.pr-manual-banner:has-text("Anchored thread created")');
      await pageRev.waitForSelector('.pr-thread-card:has-text("routine maritime duty")');

      // Reviewer creates TWO overlapping suggestions on the same target phrase so accepting one supersedes the conflicting one
      await pageRev.fill('#pr-anchor-quote', 'without carrying firearms or exercising general arrest powers');
      await pageRev.fill('#pr-sug-text', 'without carrying duty firearms or exercising custodial arrest powers');
      await pageRev.fill('#pr-sug-rationale', 'Distinguish custodial arrest powers from civil mooring enforcement.');
      await pageRev.click('#pr-create-sug-btn');
      await pageRev.waitForSelector('.pr-manual-banner:has-text("Anchored wording suggestion created")');

      await pageRev.fill('#pr-anchor-quote', 'without carrying firearms or exercising general arrest powers');
      await pageRev.fill('#pr-sug-text', 'without any sworn arrest powers');
      await pageRev.fill('#pr-sug-rationale', 'Conflicting shorter alternative wording.');
      await pageRev.click('#pr-create-sug-btn');
      await pageRev.waitForSelector('h3:has-text("Wording Suggestions (2)")');

      // Editor A opens Option A, inspects suggestions, and accepts Suggestion 1 with rationale
      await signInViaUi(pageEdA, srv.baseUrl, { email: editorAEmail, password: editorAPassword });
      await pageEdA.click('#header-post-review');
      await selectWorkspaceInPostReview(pageEdA, teamWsId);
      await pageEdA.goto(`${srv.baseUrl}/#post-review/${draftAId}`);
      await pageEdA.waitForSelector('h3:has-text("Wording Suggestions (2)")');

      const firstSugId = await pageEdA.evaluate(() => {
        const list = prState.reviewItems?.suggestions || [];
        const target = list.find((s) => s.suggestedText.includes('custodial arrest powers'));
        return target ? target.id : null;
      });
      const secondSugId = await pageEdA.evaluate(() => {
        const list = prState.reviewItems?.suggestions || [];
        const target = list.find((s) => s.suggestedText.includes('sworn arrest powers'));
        return target ? target.id : null;
      });
      assert.ok(firstSugId && secondSugId);

      await pageEdA.fill(
        `.pr-sug-dec-rat[data-sug-id="${firstSugId}"]`,
        'Adopted custodial arrest wording for statutory clarity.'
      );
      await pageEdA.click(`.pr-sug-accept[data-sug-id="${firstSugId}"]`);
      await pageEdA.waitForSelector('.pr-manual-banner:has-text("Suggestion accepted")');
      await pageEdA.waitForSelector(`h3:has-text("Option A - Maritime Carveout · Revision 5")`);

      // Verify text updated & conflicting second suggestion was superseded/detached
      const prov307AfterAccept = await pageEdA.locator(`[data-pr-text-uid="${uid307}"]`).innerText();
      assert.match(prov307AfterAccept, /custodial arrest powers/);

      const suggestionStates = await pageEdA.evaluate(
        ({ s1, s2 }) => {
          const list = prState.reviewItems?.suggestions || [];
          return {
            first: list.find((s) => s.id === s1),
            second: list.find((s) => s.id === s2),
          };
        },
        { s1: firstSugId, s2: secondSugId }
      );
      assert.equal(suggestionStates.first.decisionStatus, 'accepted');
      assert.equal(suggestionStates.second.decisionStatus, 'superseded');
      assert.equal(suggestionStates.second.anchorStatus, 'detached');

      // Reviewer reloads, resolves thread, then reopens thread
      await pageRev.reload();
      await pageRev.waitForSelector('.pr-resolve-btn');
      await pageRev.click('.pr-resolve-btn');
      await pageRev.waitForSelector('.pr-thread-card .pr-badge-confirmed:has-text("resolved")');

      await pageRev.click('.pr-reopen-btn');
      await pageRev.waitForSelector('.pr-thread-card .pr-badge-pending:has-text("open")');

      assert.deepEqual(revErrors, []);
      assert.deepEqual(edAErrors, []);
    } finally {
      await ctxRev.close();
      await ctxEdA.close();
    }
  });

  test('5. Rule Lab scenario seeding, manual judgment buckets, and staleness on cited edit (#13)', async () => {
    const ctxRev = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxEdA = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const pageRev = await ctxRev.newPage();
    const pageEdA = await ctxEdA.newPage();
    const revErrors = assertNoPageErrors(pageRev, 'rulelab-rev');
    const edAErrors = assertNoPageErrors(pageEdA, 'rulelab-edA');
    pageRev.setDefaultTimeout(15000);
    pageEdA.setDefaultTimeout(15000);

    async function saveCellAssessment(page, { scenarioId, targetType, draftId = '', state, outcome, notes }) {
      const selector =
        targetType === 'baseline'
          ? `.pr-rl-save-assess[data-scenario-id="${scenarioId}"][data-target-type="baseline"]`
          : `.pr-rl-save-assess[data-scenario-id="${scenarioId}"][data-target-type="draft_revision"][data-draft-id="${draftId}"]`;
      const btn = page.locator(selector);
      const cell = btn.locator('xpath=ancestor::td[1]');
      await cell.locator('summary:has-text("Record Manual Assessment")').click();
      await cell.locator('.pr-rl-state').waitFor({ state: 'visible' });
      await cell.locator('.pr-rl-state').selectOption(state);
      await cell.locator('.pr-rl-outcome').fill(outcome);
      await cell.locator('.pr-rl-notes').fill(notes);
      await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/rule-lab/compare') && r.status() === 200),
        btn.click(),
      ]);
      await page.waitForSelector(selector, { state: 'attached' });
      await page.waitForFunction(
        ({ sel, expectedOutcome }) => {
          const b = document.querySelector(sel);
          const td = b ? b.closest('td') : null;
          return td && td.innerText.includes(expectedOutcome);
        },
        { sel: selector, expectedOutcome: outcome }
      );
    }

    try {
      await signInViaUi(pageRev, srv.baseUrl, { email: reviewerEmail, password: reviewerPassword });
      await pageRev.click('#header-post-review');
      await selectWorkspaceInPostReview(pageRev, teamWsId);
      await pageRev.click('[data-pr-tab="rule-lab"]');
      await pageRev.waitForSelector('#pr-rl-seed');

      // Verify Manual Reviewer Judgment notice
      assert.match(
        await pageRev.locator('.pr-manual-banner[role="note"]').innerText(),
        /Manual Reviewer Judgment/i
      );

      // Seed default 3 synthetic scenarios
      await pageRev.click('#pr-rl-seed');
      await pageRev.waitForSelector('.pr-matrix-table');

      const scenarios = await pageRev.evaluate(() => prState.ruleLabScenarios || []);
      const maritime = scenarios.find((s) => s.category === 'maritime_duties');
      const appointment = scenarios.find((s) => s.category === 'appointment_type');
      const dualRole = scenarios.find((s) => s.category === 'dual_role');
      assert.ok(maritime && appointment && dualRole, 'All 3 default synthetic scenarios must be seeded');

      // Ensure ONLY Option A is selected in comparison matrix
      const draftCheckboxes = pageRev.locator('.pr-rl-draft-cb');
      const cbCount = await draftCheckboxes.count();
      let selectionChanged = false;
      for (let i = 0; i < cbCount; i += 1) {
        const cb = draftCheckboxes.nth(i);
        const val = await cb.getAttribute('value');
        const shouldCheck = val === draftAId;
        if ((await cb.isChecked()) !== shouldCheck) {
          if (shouldCheck) await cb.check();
          else await cb.uncheck();
          selectionChanged = true;
        }
      }
      if (selectionChanged) {
        await Promise.all([
          pageRev.waitForResponse((r) => r.url().includes('/api/rule-lab/compare') && r.status() === 200),
          pageRev.click('#pr-rl-refresh-cmp'),
        ]);
        await pageRev.waitForSelector('.pr-matrix-table th:has-text("Option A")');
      }

      // Initially all 3 are in Untested / Stale
      assert.equal(await pageRev.locator('.pr-bucket-stale b').innerText(), '3');

      // Record assessments producing Changed (maritime), Unchanged (appointment), Unresolved (dualRole)
      await saveCellAssessment(pageRev, {
        scenarioId: maritime.id,
        targetType: 'baseline',
        state: 'assessed',
        outcome: 'Covered — Ambiguous Maritime Duty',
        notes: 'Baseline wording leaves pier duty ambiguous.',
      });
      await saveCellAssessment(pageRev, {
        scenarioId: maritime.id,
        targetType: 'draft_revision',
        draftId: draftAId,
        state: 'assessed',
        outcome: 'Not Covered — Exempt Maritime Duty',
        notes: 'Draft 3.07 clarifies custodial arrest exemption.',
      });

      await saveCellAssessment(pageRev, {
        scenarioId: appointment.id,
        targetType: 'baseline',
        state: 'assessed',
        outcome: 'Covered — Statutory Officer',
        notes: 'Baseline appointment rules apply.',
      });
      await saveCellAssessment(pageRev, {
        scenarioId: appointment.id,
        targetType: 'draft_revision',
        draftId: draftAId,
        state: 'assessed',
        outcome: 'Covered — Statutory Officer',
        notes: 'Draft preserves appointment classifications.',
      });

      await saveCellAssessment(pageRev, {
        scenarioId: dualRole.id,
        targetType: 'baseline',
        state: 'unresolved',
        outcome: 'Jurisdiction Unclear',
        notes: '80/20 dual role threshold unclear in baseline.',
      });
      await saveCellAssessment(pageRev, {
        scenarioId: dualRole.id,
        targetType: 'draft_revision',
        draftId: draftAId,
        state: 'unresolved',
        outcome: 'Jurisdiction Unclear',
        notes: 'Awaiting POST Commission guidance.',
      });

      // Verify separate buckets: Changed=1, Unchanged=1, Unresolved=1, Untested / Stale=0
      assert.equal(await pageRev.locator('.pr-bucket-changed b').innerText(), '1');
      assert.equal(await pageRev.locator('.pr-bucket-unchanged b').innerText(), '1');
      assert.equal(await pageRev.locator('.pr-bucket-unresolved b').innerText(), '1');
      assert.equal(await pageRev.locator('.pr-bucket-stale b').innerText(), '0');

      // Editor A now edits cited provision 3.07 -> must mark maritime draft assessment STALE!
      await signInViaUi(pageEdA, srv.baseUrl, { email: editorAEmail, password: editorAPassword });
      await pageEdA.click('#header-post-review');
      await selectWorkspaceInPostReview(pageEdA, teamWsId);
      await pageEdA.goto(`${srv.baseUrl}/#post-review/${draftAId}`);
      await pageEdA.waitForSelector(`.pr-rev-edit-toggle[data-uid="${uid307}"]`);
      await pageEdA.click(`.pr-rev-edit-toggle[data-uid="${uid307}"]`);
      const form307 = pageEdA.locator(`#pr-rev-form-${uid307}`);
      await form307
        .locator('.pr-rev-text')
        .fill(
          'Harbormasters and uncertified assistant harbormasters conducting routine maritime duty without carrying duty firearms or exercising custodial arrest powers are exempt under 555 CMR 3.08(1)(a).'
        );
      await form307.locator('.pr-rev-rationale').fill('Explicitly specify uncertified assistant harbormasters.');
      await form307.locator('.pr-rev-commit').click();
      await pageEdA.waitForSelector(`h3:has-text("Option A - Maritime Carveout · Revision 6")`);

      // Reviewer refreshes Rule Lab and verifies maritime assessment is now Stale
      await pageRev.click('#pr-rl-refresh-cmp');
      await pageRev.waitForFunction(() => {
        const txt = document.querySelector('.pr-matrix-table')?.innerText || '';
        return txt.includes('stale') && txt.includes('3.07');
      });
      assert.equal(await pageRev.locator('.pr-bucket-stale b').innerText(), '1');
      assert.equal(await pageRev.locator('.pr-bucket-changed b').innerText(), '0');
      assert.equal(await pageRev.locator('.pr-bucket-unchanged b').innerText(), '1');
      assert.equal(await pageRev.locator('.pr-bucket-unresolved b').innerText(), '1');

      assert.deepEqual(revErrors, []);
      assert.deepEqual(edAErrors, []);
    } finally {
      await ctxRev.close();
      await ctxEdA.close();
    }
  });

  test('6. Approval gate, supersession on later edit, DOCX package export, OOXML round-trip & privacy (#14)', async () => {
    const ctxRev = await browser.newContext({
      viewport: { width: 1360, height: 900 },
      acceptDownloads: true,
    });
    const ctxEdA = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxOut = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const pageRev = await ctxRev.newPage();
    const pageEdA = await ctxEdA.newPage();
    const pageOut = await ctxOut.newPage();
    const revErrors = assertNoPageErrors(pageRev, 'approval-rev');
    const edAErrors = assertNoPageErrors(pageEdA, 'approval-edA');
    pageRev.setDefaultTimeout(15000);
    pageEdA.setDefaultTimeout(15000);
    pageOut.setDefaultTimeout(15000);

    try {
      await signInViaUi(pageRev, srv.baseUrl, { email: reviewerEmail, password: reviewerPassword });
      await pageRev.click('#header-post-review');
      await selectWorkspaceInPostReview(pageRev, teamWsId);
      await pageRev.goto(`${srv.baseUrl}/#post-review/${draftAId}/approval`);
      await pageRev.waitForSelector('#pr-ap-submit');

      // Approval MUST block when open thread + stale Rule Lab assessment exist
      await pageRev.waitForSelector('.pr-badge-pending:has-text("Blocking Item")');
      await pageRev.fill('#pr-ap-note', 'Should block before disposition');
      await pageRev.click('#pr-ap-submit');
      await pageRev.waitForSelector('.pr-danger-banner[role="alert"]');

      // Disposition open thread in Drafts & Review
      await pageRev.click('[data-pr-tab="drafts"]');
      await pageRev.waitForSelector('.pr-resolve-btn');
      await pageRev.click('.pr-resolve-btn');
      await pageRev.waitForSelector('.pr-thread-card .pr-badge-confirmed:has-text("resolved")');

      // Return to Approval & Export; cover remaining stale assessment with explicit exception rationale
      await pageRev.click('[data-pr-tab="approval"]');
      await pageRev.waitForSelector('.pr-exc-input');
      const excCount = await pageRev.locator('.pr-exc-input').count();
      assert.equal(excCount, 1, 'Only the stale Rule Lab assessment should remain as a blocking item');
      await pageRev.fill(
        '.pr-exc-input',
        'Counsel reviewed updated 3.07 uncertified assistant harbormaster exemption directly.'
      );
      await pageRev.fill('#pr-ap-note', 'Approved Rev 6 for initial Select Board packet.');
      await pageRev.click('#pr-ap-submit');
      await pageRev.waitForSelector('.pr-badge-confirmed:has-text("Approved Fixed Revision")');

      // Subsequent edit by Editor A supersedes approval
      await signInViaUi(pageEdA, srv.baseUrl, { email: editorAEmail, password: editorAPassword });
      await pageEdA.click('#header-post-review');
      await selectWorkspaceInPostReview(pageEdA, teamWsId);
      await pageEdA.goto(`${srv.baseUrl}/#post-review/${draftAId}`);
      await pageEdA.waitForSelector(`.pr-rev-edit-toggle[data-uid="${uid302}"]`);
      await pageEdA.click(`.pr-rev-edit-toggle[data-uid="${uid302}"]`);
      const form302 = pageEdA.locator(`#pr-rev-form-${uid302}`);
      await form302
        .locator('.pr-rev-text')
        .fill(
          '3.02: Definitions (Clarified post-approval cross-reference to 555 CMR 3.07.)'
        );
      await form302.locator('.pr-rev-rationale').fill('Align 3.02 cross-reference with revised 3.07.');
      await form302.locator('.pr-rev-commit').click();
      await pageEdA.waitForSelector(`h3:has-text("Option A - Maritime Carveout · Revision 7")`);

      // Reviewer refreshes Approval tab -> sees superseded banner & requireApproved export is blocked until re-approved
      await pageRev.click('[data-pr-tab="compare"]');
      await pageRev.waitForSelector('[data-pr-tab="compare"][aria-pressed="true"]');
      await Promise.all([
        pageRev.waitForResponse((r) => r.url().includes('/approval-status') && r.status() === 200),
        pageRev.waitForResponse((r) => r.url().includes('/exports') && r.status() === 200),
        pageRev.click('[data-pr-tab="approval"]'),
      ]);
      await pageRev.waitForSelector('[data-pr-tab="approval"][aria-pressed="true"]');
      await pageRev.waitForSelector('strong:has-text("Prior approval superseded by newer edits")');
      await pageRev.check('#pr-exp-req-ap');
      assert.equal(await pageRev.locator('#pr-exp-req-ap').isChecked(), true);
      await pageRev.click('#pr-exp-btn');
      await pageRev.waitForSelector('.pr-danger-banner[role="alert"]');

      // Re-approve Rev 7 with explicit exception for stale maritime assessment
      await pageRev.fill(
        '.pr-exc-input',
        'Counsel confirms revised 3.07 and 3.02 wording for final handoff.'
      );
      await pageRev.fill('#pr-ap-note', 'Fresh approval of Rev 7 for Town Counsel handoff.');
      await pageRev.click('#pr-ap-submit');
      await pageRev.waitForSelector('.pr-badge-confirmed:has-text("Approved Fixed Revision")');

      // Export package with Require active approval = true and Include internal comments = false (default)
      await pageRev.check('#pr-exp-req-ap');
      assert.equal(await pageRev.locator('#pr-exp-internal').isChecked(), false);
      await pageRev.click('#pr-exp-btn');
      await pageRev.waitForSelector('.pr-manual-banner:has-text("Generated OOXML DOCX package")');
      await pageRev.waitForSelector('a[download="redline.docx"]');

      // Download all 4 artifacts via authenticated browser session
      const [dlRedline] = await Promise.all([
        pageRev.waitForEvent('download'),
        pageRev.click('a[download="redline.docx"]'),
      ]);
      const [dlClean] = await Promise.all([
        pageRev.waitForEvent('download'),
        pageRev.click('a[download="clean.docx"]'),
      ]);
      const [dlMemo] = await Promise.all([
        pageRev.waitForEvent('download'),
        pageRev.click('a[download="change-memo.docx"]'),
      ]);
      const [dlManifest] = await Promise.all([
        pageRev.waitForEvent('download'),
        pageRev.click('a[download="manifest.json"]'),
      ]);

      const redlineBuf = await readDownloadBuffer(dlRedline);
      const cleanBuf = await readDownloadBuffer(dlClean);
      const memoBuf = await readDownloadBuffer(dlMemo);
      const manifestBuf = await readDownloadBuffer(dlManifest);

      const manifest = JSON.parse(manifestBuf.toString('utf8'));
      assert.equal(manifest.approvalStatus, 'approved');
      assert.equal(manifest.revisionNumber, 7);
      assert.equal(sha256(redlineBuf), manifest.artifacts['redline.docx'].sha256);
      assert.equal(sha256(cleanBuf), manifest.artifacts['clean.docx'].sha256);
      assert.equal(sha256(memoBuf), manifest.artifacts['change-memo.docx'].sha256);

      // Verify OOXML Accept-All === clean.docx and Reject-All === verified baseline
      const sim = await simulateAcceptAllAndRejectAll(redlineBuf);
      assert.equal(sim.hasTrackRevisions, true);
      const cleanParagraphs = await extractPlainParagraphsFromDocx(cleanBuf);
      assert.deepEqual(sim.acceptAllParagraphs, cleanParagraphs);

      const baseDetail = await pageRev.evaluate(async (id) => {
        const res = await fetch(`/api/baselines/${encodeURIComponent(id)}`);
        return res.json();
      }, baselineId);
      const expectedBaselineParagraphs = baseDetail.provisions.map((p) => p.textContent);
      assert.deepEqual(sim.rejectAllParagraphs, expectedBaselineParagraphs);

      // Verify privacy defaults: internal comments, user emails, and user UUIDs absent from default exports
      const memoText = (await extractPlainParagraphsFromDocx(memoBuf)).join('\n');
      const manifestText = manifestBuf.toString('utf8');
      assert.match(memoText, /555 CMR 3\.00/);
      assert.match(memoText, /M\.G\.L\. c\. 6E § 1/);
      assert.ok(!memoText.includes(internalCommentText), 'Internal comment must be excluded by default');

      const sensitiveValues = [
        ownerEmail,
        reviewerEmail,
        editorAEmail,
        editorBEmail,
        outsiderEmail,
        ownerUserId,
        reviewerUserId,
        editorAUserId,
        editorBUserId,
        outsiderUserId,
      ].filter(Boolean);

      for (const secret of sensitiveValues) {
        assert.ok(!manifestText.includes(secret), `manifest.json must omit ${secret}`);
        assert.ok(!memoText.includes(secret), `change-memo.docx must omit ${secret}`);
      }
      for (const buf of [redlineBuf, cleanBuf, memoBuf]) {
        const zip = await JSZip.loadAsync(buf);
        for (const name of Object.keys(zip.files)) {
          if (zip.files[name].dir) continue;
          const xmlStr = await zip.file(name).async('string');
          for (const secret of sensitiveValues) {
            assert.ok(!xmlStr.includes(secret), `${name} must omit ${secret}`);
          }
        }
      }

      // Verify unauthenticated & non-member artifact download returns 401 and 403
      const downloadPath = await pageRev.locator('a[download="redline.docx"]').first().getAttribute('href');
      assert.ok(downloadPath);

      const unauthDlRes = await fetch(`${srv.baseUrl}${downloadPath}`);
      assert.equal(unauthDlRes.status, 401);

      await signInViaUi(pageOut, srv.baseUrl, { email: outsiderEmail, password: outsiderPassword });
      const outsiderDlStatus = await pageOut.evaluate(async (dlUrl) => {
        const res = await fetch(dlUrl);
        return res.status;
      }, downloadPath);
      assert.equal(outsiderDlStatus, 403);

      assert.deepEqual(revErrors, []);
      assert.deepEqual(edAErrors, []);
    } finally {
      await ctxRev.close();
      await ctxEdA.close();
      await ctxOut.close();
    }
  });

  test('7. Sign-out cleanup (lex:collab:* & WS close) and mobile #post-review layout (390x844)', async () => {
    // 7a. Sign-out clears lex:collab:* from localStorage and closes WebSocket
    const ctxSignout = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await ctxSignout.newPage();
    const errors = assertNoPageErrors(page, 'signout-cleanup');
    page.setDefaultTimeout(15000);

    try {
      await signInViaUi(page, srv.baseUrl, { email: editorAEmail, password: editorAPassword });
      await page.click('#header-post-review');
      await selectWorkspaceInPostReview(page, teamWsId);
      await page.goto(`${srv.baseUrl}/#post-review/${draftAId}`);
      await page.waitForSelector('#pr-sync-status:has-text("Live synced")');

      // Ensure WS is open and seed a lex:collab:<user>:<draft> pending op key to prove sign-out scrubs it
      const beforeSignout = await page.evaluate(
        ({ uid, did }) => {
          localStorage.setItem(
            `lex:collab:${uid}:${did}`,
            JSON.stringify([{ opId: 'test:1', opType: 'text_insert' }])
          );
          const sess = LexCollabClient.getSessionState();
          return {
            wsOpen: Boolean(sess && sess.ws && sess.ws.readyState === 1),
            collabKeys: Object.keys(localStorage).filter((k) => k.startsWith('lex:collab:')),
          };
        },
        { uid: editorAUserId, did: draftAId }
      );
      assert.equal(beforeSignout.wsOpen, true);
      assert.ok(beforeSignout.collabKeys.length >= 1);

      await signOutViaUi(page);

      const afterSignout = await page.evaluate(() => {
        const sess = LexCollabClient.getSessionState();
        return {
          collabKeys: Object.keys(localStorage).filter((k) => k.startsWith('lex:collab:')),
          ws: sess ? sess.ws : null,
          draftId: sess ? sess.draftId : null,
        };
      });
      assert.deepEqual(afterSignout.collabKeys, []);
      assert.equal(afterSignout.ws, null);
      assert.equal(afterSignout.draftId, null);
      assert.deepEqual(errors, []);
    } finally {
      await ctxSignout.close();
    }

    // 7b. Mobile 390x844 #post-review layout check across tabs (no horizontal overflow)
    const ctxMobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const pageMob = await ctxMobile.newPage();
    const mobErrors = assertNoPageErrors(pageMob, 'mobile-post-review');
    pageMob.setDefaultTimeout(15000);

    try {
      await signInViaUi(pageMob, srv.baseUrl, { email: reviewerEmail, password: reviewerPassword });
      await pageMob.click('#header-post-review');
      await selectWorkspaceInPostReview(pageMob, teamWsId);

      for (const tab of ['baselines', 'drafts', 'compare', 'rule-lab', 'approval']) {
        await pageMob.click(`[data-pr-tab="${tab}"]`);
        await pageMob.waitForSelector(`[data-pr-tab="${tab}"][aria-pressed="true"]`);
        await pageMob.waitForSelector('#post-review-root');

        const overflow = await pageMob.evaluate(() => ({
          docScrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        assert.ok(
          overflow.docScrollWidth <= overflow.innerWidth && overflow.bodyScrollWidth <= overflow.innerWidth,
          `Mobile #post-review (${tab}) overflow: doc=${overflow.docScrollWidth}, body=${overflow.bodyScrollWidth}, innerWidth=${overflow.innerWidth}`
        );
      }

      assert.deepEqual(mobErrors, []);
    } finally {
      await ctxMobile.close();
    }
  });
});
