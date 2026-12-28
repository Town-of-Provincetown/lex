'use strict';

const { test, suite, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { runMigrations } = require('../../server/db/migrate');
const { seedDatabase } = require('../../server/seed/seed');
const { hashPassword } = require('../../server/lib/crypto');
const { createEphemeralDb } = require('../db/test-helper');
const {
  LEX_HTML_PATH,
  launchChromium,
  startTestServer,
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
  randomNonce,
} = require('./helpers');

suite('Milestone 1 Multi-User Playwright E2E Suite', { timeout: 240000 }, () => {
  let db;
  let outbox;
  let srv;
  let browser;

  const adminEmail = 'admin@town.test';
  const adminPassword = 'AdminPassword123!';
  const aliceEmail = 'alice@town.test';
  const alicePasswordInitial = 'AliceInitialPass123!';
  const alicePasswordReset = 'AliceResetPass456!';
  const bobEmail = 'bob@town.test';
  const bobPassword = 'BobStaffPass789!';
  const carolEmail = 'carol@town.test';
  const carolPassword = 'CarolReaderPass012!';

  let aliceId = null;
  let bobId = null;
  let teamWsId = null;
  let alicePrivateDocId = null;
  let teamDocId = null;
  let sharedConflictDocId = null;

  before(async () => {
    db = await createEphemeralDb('lex_e2e');
    outbox = createOutboxTempFile();
    await runMigrations({ pool: db.pool });
    const bootstrapHash = await hashPassword(adminPassword);
    await seedDatabase({
      pool: db.pool,
      config: {
        bootstrapEmail: adminEmail,
        bootstrapHash,
      },
    });
    srv = await startTestServer({
      pool: db.pool,
      databaseUrl: db.dbUrl,
      outboxFile: outbox.outboxFile,
      bootstrapEmail: adminEmail,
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

  test('1. Anonymous public reading, search, deep links, Review, History, Rule Lab, and layout invariants (#1, #3, #8)', async () => {
    const healthRes = await fetch(`${srv.baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const readyRes = await fetch(`${srv.baseUrl}/readyz`);
    assert.equal(readyRes.status, 200);
    const readyBody = await readyRes.json();
    assert.equal(readyBody.ok, true);
    assert.equal(readyBody.sourceEditions, 4);

    for (const [width, height] of [
      [1360, 900],
      [390, 844],
    ]) {
      const ctx = await browser.newContext({ viewport: { width, height } });
      const page = await ctx.newPage();
      const pageErrors = assertNoPageErrors(page, `anon-${width}`);
      page.setDefaultTimeout(15000);

      try {
        await page.goto(`${srv.baseUrl}/`);
        await page.waitForSelector('.lex-home');
        assert.match(await page.locator('.home-model').innerText(), /Lean 4/);
        assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
        await page.goto(`${srv.baseUrl}/#library`);
        await page.waitForSelector('#block-4-1-1');
        await page.waitForSelector('#header-signin');

        const layout = await page.evaluate(() => ({
          selectCount: document.querySelectorAll('select').length,
          scrollWidth: document.body.scrollWidth,
        }));
        assert.equal(layout.selectCount, 0, 'Library view must have zero <select> elements');
        assert.equal(layout.scrollWidth, width, `scrollWidth must equal ${width}`);

        // Search Ryder Street
        await page.fill('#find input', 'Ryder Street');
        await page.waitForSelector('.hit');
        await page.click('.hit');
        await page.waitForSelector('#law mark');
        const markText = await page.locator('#law mark').first().innerText();
        assert.match(markText, /ryder|street/i);

        // Citation deep link
        await page.goto(`${srv.baseUrl}/#code/2026-10-05/g/4-2-1`);
        await page.waitForSelector('#block-4-2-1.focused');

        // History panel tab
        if (width < 900) {
          await page.click('.refbutton');
        }
        await page.click('.paneltabs button:has-text("History")');
        await page.waitForSelector('.timeline:not([hidden])');
        const timelineText = await page.locator('.timeline').innerText();
        assert.match(timelineText, /Legislative history/);
        assert.match(timelineText, /Published editorial history/);

        // Review
        await page.goto(`${srv.baseUrl}/#review`);
        await page.waitForSelector('#minutes');
        assert.match(await page.locator('#view h1').innerText(), /Review an amendment/);
        await page.locator('#minutes').fill('20');
        await page.locator('#minutes').dispatchEvent('input');
        assert.match(await page.locator('#impact').innerText(), /Past grace period/);

        // Rule Lab
        await page.goto(`${srv.baseUrl}/#lab`);
        await page.waitForSelector('#result');
        assert.match(await page.locator('#view h1').innerText(), /Quahog size limits/);
        await page.click('[data-case="1"]');
        assert.match(await page.locator('#result').innerText(), /The readings differ/);

        // Public deep links cannot open the staff editor
        await page.goto(`${srv.baseUrl}/#structure/g/4-2-1`);
        await page.waitForSelector('#structure-access');
        assert.equal(await page.locator('.editwrap').count(), 0);

        assert.deepEqual(pageErrors, []);
      } finally {
        await ctx.close();
      }
    }
  });

  test('2. Account setup, recovery, sign-in, same-browser switch & zero GitHub (#3)', async () => {
    const ctxAdmin = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const pageAdmin = await ctxAdmin.newPage();
    const adminErrors = assertNoPageErrors(pageAdmin, 'admin');
    pageAdmin.setDefaultTimeout(15000);

    try {
      await signInViaUi(pageAdmin, srv.baseUrl, {
        email: adminEmail,
        password: adminPassword,
      });
      await pageAdmin.waitForSelector('#account-admin h2:has-text("Platform User Administration")');

      // Verify no GitHub identity/token UI is required or shown for staff onboarding
      const adminPageText = await pageAdmin.locator('main').innerText();
      assert.doesNotMatch(adminPageText, /GitHub token|repository membership/i);

      // Admin invites Alice, Bob, and Carol
      for (const [email, name] of [
        [aliceEmail, 'Alice Editor'],
        [bobEmail, 'Bob Reviewer'],
        [carolEmail, 'Carol Outsider'],
      ]) {
        await pageAdmin.fill('#adm-email', email);
        await pageAdmin.fill('#adm-name', name);
        await pageAdmin.click('#adm-create-user');
        await pageAdmin.waitForSelector(`#adm-link-out input[value*="#setup/"]`);
      }

      assert.deepEqual(adminErrors, []);
    } finally {
      await ctxAdmin.close();
    }

    // Complete setup for Bob & Carol via outbox tokens in independent contexts
    for (const [email, displayName, password] of [
      [bobEmail, 'Bob Reviewer', bobPassword],
      [carolEmail, 'Carol Outsider', carolPassword],
    ]) {
      const rec = await waitForOutboxRecord(
        outbox.outboxFile,
        (r) => r.to === email && r.purpose === 'account_setup'
      );
      const setupHash = extractHashFromUrl(rec.url);
      assert.ok(setupHash.startsWith('#setup/'));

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
        assert.match(await page.locator('#header-account').innerText(), new RegExp(displayName));
      } finally {
        await ctx.close();
      }
    }

    // Shared browser context for Alice setup -> recovery -> sign-in -> draft -> sign-out -> Bob switch
    const ctxShared = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await ctxShared.newPage();
    const sharedErrors = assertNoPageErrors(page, 'shared-switch');
    page.setDefaultTimeout(15000);

    try {
      const aliceSetupRec = await waitForOutboxRecord(
        outbox.outboxFile,
        (r) => r.to === aliceEmail && r.purpose === 'account_setup'
      );
      const aliceSetupHash = extractHashFromUrl(aliceSetupRec.url);

      await page.goto(`${srv.baseUrl}/${aliceSetupHash}`);
      await page.waitForSelector('#setup-submit');
      await page.fill('#setup-name', 'Alice Editor');
      await page.fill('#setup-pass', alicePasswordInitial);
      await page.fill('#setup-pass2', alicePasswordInitial);
      await page.click('#setup-submit');
      await page.waitForSelector('#header-account');

      const sessionData = await page.evaluate(() => ({
        userId: authState.user.id,
        csrf: authState.csrfToken,
      }));
      aliceId = sessionData.userId;
      await db.pool.query('UPDATE users SET is_structure_staff = true WHERE email IN ($1,$2)', [aliceEmail,bobEmail]);
      assert.ok(sessionData.csrf);

      // Sign out and test password recovery via outbox
      await signOutViaUi(page);
      await page.fill('#rec-email', aliceEmail);
      await page.click('#rec-submit');
      await page.waitForFunction(() =>
        (document.querySelector('#rec-status')?.textContent || '').includes('recovery link')
      );

      const resetRec = await waitForOutboxRecord(
        outbox.outboxFile,
        (r) => r.to === aliceEmail && r.purpose === 'password_reset'
      );
      const resetHash = extractHashFromUrl(resetRec.url);
      assert.ok(resetHash.startsWith('#reset/'));

      await page.goto(`${srv.baseUrl}/${resetHash}`);
      await page.waitForSelector('#reset-submit');
      await page.fill('#reset-pass', alicePasswordReset);
      await page.fill('#reset-pass2', alicePasswordReset);
      await page.click('#reset-submit');
      await page.waitForSelector('h1:has-text("Password updated")');

      // Sign in with new password
      await signInViaUi(page, srv.baseUrl, {
        email: aliceEmail,
        password: alicePasswordReset,
      });

      // Create private draft for Alice and edit it
      await page.goto(`${srv.baseUrl}/#drafts`);
      await page.waitForSelector('#create-draft-btn');
      await page.fill('#new-draft-title', 'Alice Private Hygiene Draft');
      await page.selectOption('#new-draft-col', 'g');
      await page.selectOption('#new-draft-scope', 'personal');
      await page.click('#create-draft-btn');
      await page.waitForSelector('#example');
      await selectMotions421AndApply(page);
      await waitForSyncSaved(page, 2);

      // Seed both a pending key for Alice and a legacy lex:editorial:v1:* key
      await page.evaluate((uid) => {
        localStorage.setItem(`lex:pending:${uid}:stale-test`, JSON.stringify({ boundUserId: uid }));
        localStorage.setItem(
          'lex:editorial:v1:g:2026-10-05:deadbeef',
          JSON.stringify([{ time: Date.now(), type: 'group', parts: [], before: null }])
        );
      }, aliceId);

      // Sign out and assert private state cleared while legacy key remains untouched
      await signOutViaUi(page);
      const afterLogout = await page.evaluate((uid) => ({
        authenticated: authState.authenticated,
        user: authState.user,
        csrfToken: authState.csrfToken,
        doc: syncState.document,
        groupForSize: groupFor.size,
        pendingKeys: Object.keys(localStorage).filter((k) => k.startsWith(`lex:pending:${uid}:`)),
        legacyVal: localStorage.getItem('lex:editorial:v1:g:2026-10-05:deadbeef'),
      }), aliceId);

      assert.equal(afterLogout.authenticated, false);
      assert.equal(afterLogout.user, null);
      assert.equal(afterLogout.csrfToken, null);
      assert.equal(afterLogout.doc, null);
      assert.equal(afterLogout.groupForSize, 0);
      assert.deepEqual(afterLogout.pendingKeys, []);
      assert.ok(afterLogout.legacyVal, 'Legacy lex:editorial:v1:* key must NOT be erased on sign-out');

      // User B signs in on same browser and cannot see Alice's personal draft
      await signInViaUi(page, srv.baseUrl, {
        email: bobEmail,
        password: bobPassword,
      });
      bobId = await page.evaluate(() => authState.user.id);

      await page.goto(`${srv.baseUrl}/#drafts`);
      await page.waitForSelector('#create-draft-btn');
      const bobDraftsText = await page.locator('main').innerText();
      assert.doesNotMatch(bobDraftsText, /Alice Private Hygiene Draft/);

      assert.deepEqual(sharedErrors, []);
    } finally {
      await ctxShared.close();
    }
  });

  test('3. Workspace membership, private draft isolation, RBAC & mid-session revocation (#4, #15)', async () => {
    const ctxA = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxB = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxC = await browser.newContext({ viewport: { width: 1360, height: 900 } });

    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const pageC = await ctxC.newPage();
    pageA.setDefaultTimeout(15000);
    pageB.setDefaultTimeout(15000);
    pageC.setDefaultTimeout(15000);

    const errA = assertNoPageErrors(pageA, 'ws-A');
    const errB = assertNoPageErrors(pageB, 'ws-B');
    const errC = assertNoPageErrors(pageC, 'ws-C');

    try {
      await signInViaUi(pageA, srv.baseUrl, { email: aliceEmail, password: alicePasswordReset });
      await signInViaUi(pageB, srv.baseUrl, { email: bobEmail, password: bobPassword });
      await signInViaUi(pageC, srv.baseUrl, { email: carolEmail, password: carolPassword });

      // User A creates team workspace
      await pageA.goto(`${srv.baseUrl}/#account`);
      await pageA.waitForSelector('#ws-create-name');
      await pageA.fill('#ws-create-name', 'Editorial Team');
      await pageA.click('#ws-create-btn');
      await pageA.waitForSelector('h3:has-text("Editorial Team")');
      teamWsId = await pageA.evaluate(() => authState.activeWorkspaceId);
      assert.ok(teamWsId);

      // User A invites User B as editor
      await pageA.fill('#inv-email', bobEmail);
      await pageA.selectOption('#inv-role', 'editor');
      await pageA.click('#inv-send');
      const invLinkInput = pageA.locator('#inv-result input[aria-label="Invitation link"]');
      await invLinkInput.waitFor({ state: 'visible' });
      const inviteUrl = await invLinkInput.inputValue();
      const inviteHash = extractHashFromUrl(inviteUrl);
      assert.ok(inviteHash.startsWith('#invite/'));

      // User B accepts invitation
      await pageB.goto(`${srv.baseUrl}/${inviteHash}`);
      await pageB.waitForSelector('#accept-invite-btn');
      await pageB.click('#accept-invite-btn');
      await pageB.waitForSelector('h1:has-text("Account & Workspaces")');
      assert.match(await pageB.locator('main').innerText(), /Joined workspace Editorial Team/);

      // User A creates a personal draft -> User B and Carol cannot see or access it (403)
      await pageA.goto(`${srv.baseUrl}/#drafts`);
      await pageA.waitForSelector('#create-draft-btn');
      await pageA.fill('#new-draft-title', 'Alice Secret Personal');
      await pageA.selectOption('#new-draft-col', 'g');
      await pageA.selectOption('#new-draft-scope', 'personal');
      await pageA.click('#create-draft-btn');
      await pageA.waitForSelector('#sync-status');
      alicePrivateDocId = await pageA.evaluate(() => syncState.document.id);
      assert.ok(alicePrivateDocId);

      await pageB.goto(`${srv.baseUrl}/#drafts`);
      await pageB.waitForSelector('#create-draft-btn');
      assert.doesNotMatch(await pageB.locator('main').innerText(), /Alice Secret Personal/);

      const bobReadPersonalStatus = await pageB.evaluate(async (id) => {
        const res = await fetch(`/api/documents/${encodeURIComponent(id)}`);
        return res.status;
      }, alicePrivateDocId);
      assert.equal(bobReadPersonalStatus, 403);

      // User B creates a workspace draft and edits Structure
      await pageB.selectOption('#new-draft-scope', teamWsId);
      await pageB.fill('#new-draft-title', 'Team § 4-2-1 Draft');
      await pageB.selectOption('#new-draft-col', 'g');
      await pageB.click('#create-draft-btn');
      await pageB.waitForSelector('#example');
      teamDocId = await pageB.evaluate(() => syncState.document.id);
      assert.ok(teamDocId);

      await selectMotions421AndApply(pageB);
      await waitForSyncSaved(pageB, 2);

      // Editor RBAC: Bob cannot manage members, approve, or publish
      const bobCaps = await pageB.evaluate(async (wsId) => {
        const res = await fetch('/api/auth/session');
        const data = await res.json();
        const ws = (data.workspaces || []).find((w) => w.id === wsId);
        return ws ? ws.effectiveCapabilities : null;
      }, teamWsId);
      assert.equal(bobCaps.structural_editing, true);
      assert.equal(bobCaps.approval, false);
      assert.equal(bobCaps.public_release, false);
      assert.equal(bobCaps.admin, false);

      // Verify Bob's #account UI hides admin/member-management controls for Editorial Team
      await pageB.goto(`${srv.baseUrl}/#account`);
      await pageB.waitForSelector('#ws-active-select');
      await pageB.selectOption('#ws-active-select', teamWsId);
      await pageB.waitForSelector('h3:has-text("Editorial Team")');
      assert.equal(await pageB.locator('#ws-invite-wrap').count(), 0);
      assert.equal(await pageB.locator('.ws-remove-member').count(), 0);

      // Verify server enforces 403 if Bob calls member-management endpoint directly
      const bobInviteAttempt = await pageB.evaluate(async ({ wsId, csrf, email }) => {
        const res = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}/invitations`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
          body: JSON.stringify({ invitedEmail: email, role: 'reader' }),
        });
        return res.status;
      }, { wsId: teamWsId, csrf: await pageB.evaluate(() => authState.csrfToken), email: carolEmail });
      assert.equal(bobInviteAttempt, 403);

      // Non-member Carol is denied access (403) to team workspace and draft
      const carolDenied = await pageC.evaluate(async ({ wsId, docId }) => {
        const [r1, r2] = await Promise.all([
          fetch(`/api/workspaces/${encodeURIComponent(wsId)}/members`),
          fetch(`/api/documents/${encodeURIComponent(docId)}`),
        ]);
        return [r1.status, r2.status];
      }, { wsId: teamWsId, docId: teamDocId });
      assert.deepEqual(carolDenied, [403, 403]);

      // Public reader remains completely unchanged by Bob's private workspace edit
      const anonCtx = await browser.newContext();
      const anonPage = await anonCtx.newPage();
      await anonPage.goto(`${srv.baseUrl}/#code/2026-10-05/g/4-2-1`);
      await anonPage.waitForSelector('#block-4-2-1.focused');
      assert.equal(await anonPage.locator('#law ol.motions').count(), 0);
      await anonCtx.close();

      // Re-open team draft in pageB before Alice revokes Bob
      await pageB.goto(`${srv.baseUrl}/#drafts`);
      await pageB.waitForSelector(`.open-draft[data-doc-id="${teamDocId}"]`);
      await pageB.click(`.open-draft[data-doc-id="${teamDocId}"][data-target="structure"]`);
      await pageB.waitForSelector('#saved');
      await pageB.selectOption('#saved', '0');
      await pageB.waitForSelector('#undo');

      // Last-owner protection on User A
      await pageA.goto(`${srv.baseUrl}/#account`);
      await pageA.waitForSelector('#ws-active-select');
      await pageA.waitForSelector('#ws-members-wrap h4');
      if ((await pageA.locator('#ws-active-select').inputValue()) !== teamWsId) {
        await pageA.selectOption('#ws-active-select', teamWsId);
      }
      await pageA.waitForSelector(`.ws-member-role[data-user-id="${aliceId}"]`);
      await pageA.selectOption(`.ws-member-role[data-user-id="${aliceId}"]`, 'editor');
      await pageA.waitForFunction(() => (document.querySelector('#ws-member-err')?.textContent || '').length > 0);
      assert.match(await pageA.locator('#ws-member-err').innerText(), /last.*owner|final.*owner|owner/i);
      assert.equal(await pageA.locator(`.ws-member-role[data-user-id="${aliceId}"]`).inputValue(), 'owner');

      // Alice revokes Bob's membership while Bob's browser is open on the draft
      await pageA.click(`.ws-remove-member[data-user-id="${bobId}"]`);
      await pageA.waitForFunction(
        (id) => !document.querySelector(`.ws-remove-member[data-user-id="${id}"]`),
        bobId
      );

      // Bob's next save & read are immediately denied (403)
      await pageB.click('#undo');
      await pageB.waitForSelector('#sync-status [data-sync-state="offline"]');
      assert.match(await pageB.locator('#sync-status').innerText(), /Access denied/i);

      const bobDeniedAfterRevoke = await pageB.evaluate(async (docId) => {
        const res = await fetch(`/api/documents/${encodeURIComponent(docId)}`);
        return res.status;
      }, teamDocId);
      assert.equal(bobDeniedAfterRevoke, 403);

      assert.deepEqual(errA, []);
      assert.deepEqual(errB, []);
      assert.deepEqual(errC, []);
    } finally {
      await ctxA.close();
      await ctxB.close();
      await ctxC.close();
    }
  });

  test('4. Simultaneous sessions, 409 conflict recovery, restore & persistence across server restart (#5, #6, #8)', async () => {
    const ctxA = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const ctxB = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    pageA.setDefaultTimeout(15000);
    pageB.setDefaultTimeout(15000);

    try {
      await signInViaUi(pageA, srv.baseUrl, { email: aliceEmail, password: alicePasswordReset });
      await signInViaUi(pageB, srv.baseUrl, { email: bobEmail, password: bobPassword });

      // Re-invite Bob as editor to Editorial Team and create a shared workspace draft
      await pageA.waitForSelector('#ws-active-select');
      await pageA.waitForSelector('#ws-members-wrap h4');
      if ((await pageA.locator('#ws-active-select').inputValue()) !== teamWsId) {
        await pageA.selectOption('#ws-active-select', teamWsId);
      }
      await pageA.waitForSelector('#inv-email');
      await pageA.fill('#inv-email', bobEmail);
      await pageA.selectOption('#inv-role', 'editor');
      await pageA.click('#inv-send');
      const invLinkInput = pageA.locator('#inv-result input[aria-label="Invitation link"]');
      await invLinkInput.waitFor({ state: 'visible' });
      const inviteHash = extractHashFromUrl(await invLinkInput.inputValue());

      await pageB.goto(`${srv.baseUrl}/${inviteHash}`);
      await pageB.waitForSelector('#accept-invite-btn');
      await pageB.click('#accept-invite-btn');
      await pageB.waitForSelector('h1:has-text("Account & Workspaces")');

      // Alice creates shared draft at rev 1
      await pageA.goto(`${srv.baseUrl}/#drafts`);
      await pageA.waitForSelector('#create-draft-btn');
      await pageA.selectOption('#new-draft-scope', teamWsId);
      await pageA.fill('#new-draft-title', 'Shared Conflict Draft');
      await pageA.selectOption('#new-draft-col', 'g');
      await pageA.click('#create-draft-btn');
      await pageA.waitForSelector('#example');
      sharedConflictDocId = await pageA.evaluate(() => syncState.document.id);
      assert.ok(sharedConflictDocId);

      // Bob opens the same draft at rev 1
      await pageB.goto(`${srv.baseUrl}/#drafts`);
      await pageB.waitForSelector(`.open-draft[data-doc-id="${sharedConflictDocId}"][data-target="structure"]`);
      await pageB.click(`.open-draft[data-doc-id="${sharedConflictDocId}"][data-target="structure"]`);
      await pageB.waitForSelector('#sync-status');

      // Alice commits rev 2 (§ 4-2-1 ordered list)
      await selectMotions421AndApply(pageA);
      await waitForSyncSaved(pageA, 2);

      // Bob edits § 4-1-1 (two adjacent blocks) against stale rev 1 -> 409 Conflict
      const idx411 = await pageB.evaluate(() => positions.get(blocks.get('g/4-1-1')));
      await pageB.locator('.pick input').nth(idx411).check();
      await pageB.locator('.pick input').nth(idx411 + 1).check();
      await pageB.selectOption('#format', 'group');
      await pageB.click('#group');
      await pageB.waitForSelector('dialog.groupdialog #apply');
      await pageB.click('dialog.groupdialog #apply');

      await pageB.waitForSelector('#sync-status [data-sync-state="conflict"]');
      const conflictText = await pageB.locator('.conflict-panel').innerText();
      assert.match(conflictText, /Revision conflict detected/);
      assert.match(conflictText, /revision 2/i);
      assert.match(conflictText, /Alice Editor/);

      // Bob preserves unsaved work and resolves via Keep mine & save as next revision (rev 3)
      await pageB.click('#conflict-keep');
      await waitForSyncSaved(pageB, 3);
      assert.equal(await pageB.evaluate(() => groupStore.get('g').size), 1);

      // Alice reloads draft, views attributed history, and restores Rev 2 as Rev 4
      await pageA.goto(`${srv.baseUrl}/#drafts`);
      await pageA.waitForSelector(`.open-draft[data-doc-id="${sharedConflictDocId}"][data-target="structure"]`);
      await pageA.click(`.open-draft[data-doc-id="${sharedConflictDocId}"][data-target="structure"]`);
      await pageA.waitForSelector('.server-revs');

      const revsText = await pageA.locator('.server-revs').innerText();
      assert.match(revsText, /Rev 3 · edit/);
      assert.match(revsText, /Bob Reviewer/);
      assert.match(revsText, /Rev 2 · edit/);
      assert.match(revsText, /Alice Editor/);

      const rev2Id = await pageA.evaluate(
        () => syncState.revisions.find((r) => r.revisionNumber === 2)?.id
      );
      assert.ok(rev2Id);
      await pageA.click(`.srv-restore[data-rev-id="${rev2Id}"]`);
      await waitForSyncSaved(pageA, 4);
      assert.match(await pageA.locator('.server-revs').innerText(), /Rev 4 · restore/);

      // Persist reading location & preferences for Alice
      await pageA.goto(`${srv.baseUrl}/#code/2026-06-30/z/5300`);
      await pageA.waitForSelector('#block-5300.focused');
      await waitForCondition(async () => {
        return pageA.evaluate(async () => {
          const res = await fetch('/api/preferences');
          const prefs = await res.json();
          return prefs.lastCollection === 'z' && prefs.lastBlockId === '5300';
        });
      }, { message: 'Preferences did not persist Zoning § 5300 location' });
    } finally {
      await ctxA.close();
      await ctxB.close();
    }

    // Restart HTTP server mid-test on same DB and port
    const prevPort = srv.port;
    await srv.close();
    srv = await startTestServer({
      pool: db.pool,
      databaseUrl: db.dbUrl,
      outboxFile: outbox.outboxFile,
      port: prevPort,
    });

    const readyAfterRestart = await fetch(`${srv.baseUrl}/readyz`);
    assert.equal(readyAfterRestart.status, 200);

    // Fresh browser context after restart restores preferences, draft, structure, and undo/redo
    const ctxFresh = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const pageFresh = await ctxFresh.newPage();
    pageFresh.setDefaultTimeout(15000);

    try {
      await signInViaUi(pageFresh, srv.baseUrl, {
        email: aliceEmail,
        password: alicePasswordReset,
      });
      await pageFresh.waitForSelector('#resume-banner');
      assert.match(await pageFresh.locator('#resume-banner').innerText(), /Zoning By-Laws/);
      await pageFresh.click('#resume-reading-btn');
      await pageFresh.waitForSelector('#block-5300');

      await pageFresh.goto(`${srv.baseUrl}/#drafts`);
      await pageFresh.waitForSelector(`.open-draft[data-doc-id="${sharedConflictDocId}"][data-target="structure"]`);
      await pageFresh.click(`.open-draft[data-doc-id="${sharedConflictDocId}"][data-target="structure"]`);
      await pageFresh.waitForSelector('#saved');
      await pageFresh.selectOption('#saved', '0');
      await pageFresh.waitForSelector('#undo');

      assert.equal(await pageFresh.evaluate(() => syncState.document.currentRevisionNumber), 4);
      assert.equal(await pageFresh.evaluate(() => groupFor.size), 8);

      // Undo and Redo continue working across restart
      await pageFresh.click('#undo');
      await waitForSyncSaved(pageFresh, 5);
      assert.equal(await pageFresh.evaluate(() => groupFor.size), 0);

      await pageFresh.click('#redo');
      await waitForSyncSaved(pageFresh, 6);
      assert.equal(await pageFresh.evaluate(() => groupFor.size), 8);
    } finally {
      await ctxFresh.close();
    }
  });

  test('5. Autosave offline/reconnect and expired-session recovery & account isolation (#6)', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);

    try {
      await signInViaUi(page, srv.baseUrl, {
        email: aliceEmail,
        password: alicePasswordReset,
      });

      await page.goto(`${srv.baseUrl}/#drafts`);
      await page.waitForSelector(`.open-draft[data-doc-id="${sharedConflictDocId}"][data-target="structure"]`);
      await page.click(`.open-draft[data-doc-id="${sharedConflictDocId}"][data-target="structure"]`);
      await page.waitForSelector('#saved');
      await page.selectOption('#saved', '0');
      await page.waitForSelector('#undo');

      // Offline -> edit -> queued locally -> online -> saved
      await ctx.setOffline(true);
      await page.click('#undo');
      await page.waitForSelector('#sync-status [data-sync-state="offline"]');

      const offlinePending = await page.evaluate(
        ({ uid, docId }) => Boolean(localStorage.getItem(`lex:pending:${uid}:${docId}`)),
        { uid: aliceId, docId: sharedConflictDocId }
      );
      assert.equal(offlinePending, true);

      await ctx.setOffline(false);
      await waitForSyncSaved(page, 7);

      const clearedPending = await page.evaluate(
        ({ uid, docId }) => localStorage.getItem(`lex:pending:${uid}:${docId}`),
        { uid: aliceId, docId: sharedConflictDocId }
      );
      assert.equal(clearedPending, null);

      // Expired session -> same-user recovery
      await db.pool.query(
        'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [aliceId]
      );

      await page.click('#redo');
      await page.waitForSelector('#sync-status [data-sync-state="expired-session"]');
      await page.waitForSelector('#sync-reauth');

      const expiredPending = await page.evaluate(
        ({ uid, docId }) => Boolean(localStorage.getItem(`lex:pending:${uid}:${docId}`)),
        { uid: aliceId, docId: sharedConflictDocId }
      );
      assert.equal(expiredPending, true);

      // Re-authenticate as SAME user recovers pending edit to rev 8
      await page.click('#sync-reauth');
      await page.waitForSelector('#login-email');
      await page.fill('#login-email', aliceEmail);
      await page.fill('#login-pass', alicePasswordReset);
      await page.click('#login-submit');
      await page.waitForSelector('#header-account');

      await waitForCondition(async () => {
        const res = await db.pool.query(
          'SELECT current_revision_number FROM documents WHERE id = $1',
          [sharedConflictDocId]
        );
        return res.rows[0]?.current_revision_number === 8;
      }, { message: 'Same-user re-auth did not flush pending revision 8' });

      // Navigate back to draft, then expire session and sign in as DIFFERENT user (Bob)
      await page.goto(`${srv.baseUrl}/#drafts`);
      await page.waitForSelector(`.open-draft[data-doc-id="${sharedConflictDocId}"][data-target="structure"]`);
      await page.click(`.open-draft[data-doc-id="${sharedConflictDocId}"][data-target="structure"]`);
      await page.waitForSelector('#saved');
      await page.selectOption('#saved', '0');
      await page.waitForSelector('#undo');

      await db.pool.query(
        'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [aliceId]
      );
      await page.click('#undo');
      await page.waitForSelector('#sync-status [data-sync-state="expired-session"]');
      await page.click('#sync-reauth');
      await page.waitForSelector('#login-email');

      // Different user (Bob) signs in -> must NEVER replay Alice's pending save
      await page.fill('#login-email', bobEmail);
      await page.fill('#login-pass', bobPassword);
      await page.click('#login-submit');
      await page.waitForSelector('#header-account');
      assert.match(await page.locator('#header-account').innerText(), /Bob Reviewer/);

      // Wait briefly for any async handler to settle and assert DB stayed at rev 8
      await page.waitForSelector('h1:has-text("Account & Workspaces")');
      const revCheck = await db.pool.query(
        'SELECT current_revision_number FROM documents WHERE id = $1',
        [sharedConflictDocId]
      );
      assert.equal(revCheck.rows[0].current_revision_number, 8);
    } finally {
      await ctx.close();
    }
  });

  test('6. Legacy browser-local draft export and cross-origin import (valid, cancel, malformed, duplicate, stale) (#7)', async () => {
    // 6a. Export from simulated legacy static Lex.html origin (http://lex.local)
    const ctxLegacy = await browser.newContext({
      viewport: { width: 1360, height: 900 },
      acceptDownloads: true,
    });
    await mountStaticLexOrigin(ctxLegacy, LEX_HTML_PATH);
    const legacyPage = await ctxLegacy.newPage();
    legacyPage.setDefaultTimeout(15000);

    let exportedJsonText = '';
    let legacyLocalKey = '';
    let legacyParts = [];
    let gChecksum = '';

    try {
      await legacyPage.goto('http://lex.local/Lex.html#structure/g/4-2-1');
      await legacyPage.waitForSelector('#structure-access');

      const seedInfo = await legacyPage.evaluate(() => {
        const items = sections.get('g/4-2-1').parts.slice(1);
        const parts = items.map((b) => originals.get(b));
        const key = journals.g.key;
        localStorage.setItem(
          key,
          JSON.stringify([
            {
              time: Date.now() - 60000,
              parts,
              type: 'ol',
              before: null,
              base: null,
            },
          ])
        );
        return { key, parts, checksum: sourceHashes.g };
      });
      legacyLocalKey = seedInfo.key;
      legacyParts = seedInfo.parts;
      gChecksum = seedInfo.checksum;

      await legacyPage.goto('http://lex.local/Lex.html#export-drafts');
      await legacyPage.waitForSelector('#download-export:not([disabled])');
      assert.match(await legacyPage.locator('main').innerText(), /General By-Laws/);

      await legacyPage.fill('#export-owner', 'Legacy Town Clerk');
      const [download] = await Promise.all([
        legacyPage.waitForEvent('download'),
        legacyPage.click('#download-export'),
      ]);
      const dlPath = await download.path();
      exportedJsonText = fs.readFileSync(dlPath, 'utf8');

      const parsedExport = JSON.parse(exportedJsonText);
      assert.equal(parsedExport.schema, 'lex-draft-export/v1');
      assert.equal(parsedExport.origin, 'http://lex.local');
      assert.equal(parsedExport.ownerLabel, 'Legacy Town Clerk');
      assert.equal(parsedExport.collections.g.events.length, 1);
      assert.match(parsedExport.exportDigest, /^[0-9a-f]{64}$/);

      // Original localStorage was NOT erased
      const stillThere = await legacyPage.evaluate((k) => Boolean(localStorage.getItem(k)), legacyLocalKey);
      assert.equal(stillThere, true);
    } finally {
      await ctxLegacy.close();
    }

    // 6b. Import in signed-in Alice context on live server origin
    const ctxAlice = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await ctxAlice.newPage();
    page.setDefaultTimeout(15000);

    try {
      await signInViaUi(page, srv.baseUrl, {
        email: aliceEmail,
        password: alicePasswordReset,
      });

      await page.goto(`${srv.baseUrl}/#import`);
      await page.waitForSelector('#import-preview-btn');

      // Malformed JSON
      await page.fill('#import-json', '{broken json');
      await page.click('#import-preview-btn');
      await page.waitForFunction(() => (document.querySelector('#import-err')?.textContent || '').length > 0);
      assert.match(await page.locator('#import-err').innerText(), /Invalid JSON/);
      assert.notEqual(await page.locator('#import-preview-panel').getAttribute('hidden'), null);

      // Preview & Cancel -> zero DB writes
      const beforeCountRes = await db.pool.query('SELECT count(*)::int AS cnt FROM documents');
      const beforeCount = beforeCountRes.rows[0].cnt;

      await page.fill('#import-json', exportedJsonText);
      await page.click('#import-preview-btn');
      await page.waitForSelector('#import-preview-panel:not([hidden])');
      const previewText = await page.locator('#import-preview-panel').innerText();
      assert.match(previewText, /Legacy Town Clerk/);
      assert.match(previewText, /2026-10-05/);
      assert.match(previewText, /1 valid group\(s\)/);
      assert.match(previewText, /1 editorial history event\(s\)/);

      await page.click('#import-abort-btn');
      await page.waitForSelector('#import-preview-panel[hidden]', { state: 'attached' });

      const afterCancelCountRes = await db.pool.query('SELECT count(*)::int AS cnt FROM documents');
      assert.equal(afterCancelCountRes.rows[0].cnt, beforeCount);

      // Valid commit
      await page.fill('#import-json', exportedJsonText);
      await page.click('#import-preview-btn');
      await page.waitForSelector('#import-commit-btn:not([disabled])');
      await page.fill('#import-title', `Imported § 4-2-1 ${randomNonce()}`);
      await page.click('#import-commit-btn');
      await page.waitForSelector('#import-result-panel:not([hidden])');
      assert.match(await page.locator('#import-result-panel').innerText(), /Import complete/);

      await page.click('.open-imported');
      await page.waitForSelector('#saved');
      await page.selectOption('#saved', '0');
      await page.waitForSelector('#undo');
      assert.equal(await page.evaluate(() => groupFor.size), 8);
      assert.equal(await page.locator('.event').count(), 1);

      // Verify zero public publication occurred
      const anonCtx = await browser.newContext();
      const anonPage = await anonCtx.newPage();
      await anonPage.goto(`${srv.baseUrl}/#code/2026-10-05/g/4-2-1`);
      await anonPage.waitForSelector('#block-4-2-1.focused');
      assert.equal(await anonPage.locator('#law ol.motions').count(), 0);
      await anonCtx.close();

      // Repeated import prevented (UI disabled + 409 API)
      await page.goto(`${srv.baseUrl}/#import`);
      await page.waitForSelector('#import-preview-btn');
      await page.fill('#import-json', exportedJsonText);
      await page.click('#import-preview-btn');
      await page.waitForSelector('#import-preview-panel:not([hidden])');
      assert.match(await page.locator('#import-preview-panel').innerText(), /Already imported/);
      assert.equal(await page.locator('#import-commit-btn').isDisabled(), true);

      const dupStatus = await page.evaluate(
        async ({ payload, csrf }) => {
          const res = await fetch('/api/imports/commit', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({ payload, targetScope: 'personal' }),
          });
          return res.status;
        },
        {
          payload: JSON.parse(exportedJsonText),
          csrf: await page.evaluate(() => authState.csrfToken),
        }
      );
      assert.equal(dupStatus, 409);

      // Stale / mismatched citation fixture flagged clearly in preview
      const stalePayload = buildSignedExportPayload({
        origin: 'http://lex.local',
        ownerLabel: 'Stale Fixture Clerk',
        collections: {
          g: {
            edition: '2026-10-05',
            checksum: gChecksum,
            base: null,
            events: [
              {
                time: Date.now() - 120000,
                type: 'ol',
                parts: legacyParts,
                before: null,
                base: null,
              },
              {
                time: Date.now() - 60000,
                type: 'group',
                parts: [
                  JSON.stringify(['p999-b98', '4-2-1', '', 'Removed prior block A']),
                  JSON.stringify(['p999-b99', '4-2-1', '', 'Removed prior block B']),
                ],
                before: null,
                base: null,
              },
            ],
          },
        },
      });

      await page.fill('#import-json', JSON.stringify(stalePayload));
      await page.click('#import-preview-btn');
      await page.waitForSelector('#import-preview-panel:not([hidden])');
      const stalePreviewText = await page.locator('#import-preview-panel').innerText();
      assert.match(stalePreviewText, /1 stale warning\(s\)/);
      assert.match(stalePreviewText, /p999-b98/);
      await page.waitForSelector('#import-rebase');
    } finally {
      await ctxAlice.close();
    }
  });
});
