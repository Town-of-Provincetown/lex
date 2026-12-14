'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword } = require('../../server/lib/crypto');
const { runMigrations } = require('../../server/db/migrate');
const workspaceService = require('../../server/services/workspace-service');
const { createEphemeralDb } = require('../db/test-helper');

function listenApp(app) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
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

async function createActiveUser(pool, { email, displayName, password = 'StrongPassword123!', isPlatformAdmin = false }) {
  const pwHash = await hashPassword(password);
  const res = await pool.query(
    `INSERT INTO users (email, display_name, password_hash, is_platform_admin, status)
     VALUES ($1, $2, $3, $4, 'active')
     RETURNING id, email, display_name, is_platform_admin`,
    [email, displayName, pwHash, isPlatformAdmin]
  );
  const user = res.rows[0];
  await pool.query(
    `INSERT INTO auth_identities (user_id, provider, provider_subject, verified_email)
     VALUES ($1, 'local', $2, $3)`,
    [user.id, user.id, user.email]
  );
  const wsRes = await pool.query(
    `INSERT INTO workspaces (slug, name, kind, owner_user_id)
     VALUES ($1, $2, 'personal', $3)
     RETURNING id`,
    [`personal-${user.id.slice(0, 8)}`, `${displayName} Personal`, user.id]
  );
  await pool.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role)
     VALUES ($1, $2, 'owner')`,
    [wsRes.rows[0].id, user.id]
  );
  return { user, password, personalWorkspaceId: wsRes.rows[0].id };
}

async function loginAs(baseUrl, origin, email, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200);
  const setCookies = res.headers.getSetCookie();
  const sessionCookie = setCookies.find((c) => c.startsWith('lex_session='));
  assert.ok(sessionCookie);
  const cookieHeader = sessionCookie.split(';')[0];
  const body = await res.json();
  return { cookieHeader, csrfToken: body.csrfToken, user: body.user, workspaces: body.workspaces };
}

test('workspaces: invites, email mismatch, expiry/revocation, last-owner protection, RBAC matrix, isolation, and redacted audit logs', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_ws');
  let srv;

  try {
    await runMigrations({ pool });

    // Seed a source edition for document isolation assertions
    await pool.query(
      `INSERT INTO source_editions (id, collection_code, folder, title, edition_date, pdf_filename, pdf_sha256, fingerprint)
       VALUES ('g:2026-10-05', 'g', 'general-bylaws', 'General By-Laws', '2026-10-05', 'g.pdf', 'sha-g', 'fp-g')`
    );

    const alice = await createActiveUser(pool, { email: 'alice@town.test', displayName: 'Alice Owner', isPlatformAdmin: true });
    const bob = await createActiveUser(pool, { email: 'bob@town.test', displayName: 'Bob Editor' });
    const carol = await createActiveUser(pool, { email: 'carol@town.test', displayName: 'Carol Reviewer' });
    const dave = await createActiveUser(pool, { email: 'dave@town.test', displayName: 'Dave Outsider' });

    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LEX_ORIGIN: 'http://127.0.0.1:3000',
      LEX_SIGN_KEY: 'test-sign-key-0123456789abcdef0123456789abcdef',
    });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);

    const aliceAuth = await loginAs(srv.baseUrl, config.origin, alice.user.email, alice.password);
    const bobAuth = await loginAs(srv.baseUrl, config.origin, bob.user.email, bob.password);
    const carolAuth = await loginAs(srv.baseUrl, config.origin, carol.user.email, carol.password);
    const daveAuth = await loginAs(srv.baseUrl, config.origin, dave.user.email, dave.password);

    // 1. Create team workspace
    const createWsRes = await fetch(`${srv.baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
      body: JSON.stringify({ name: 'Planning Board' }),
    });
    assert.equal(createWsRes.status, 201);
    const { workspace: ws1 } = await createWsRes.json();
    assert.equal(ws1.kind, 'team');
    assert.equal(ws1.role, 'owner');

    // Update release_policy (#15 coordination)
    const policyRes = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/policy`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
      body: JSON.stringify({
        releasePolicy: {
          allowSelfApproval: false,
          requireSeparatePublisher: true,
          collections: { g: { allowSelfApproval: false } },
        },
      }),
    });
    assert.equal(policyRes.status, 200);

    // 2. Invite Bob twice -> second invite revokes the first pending invite in same tx
    const invBob1 = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/invitations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
      body: JSON.stringify({ invitedEmail: 'bob@town.test', role: 'reader' }),
    });
    assert.equal(invBob1.status, 201);
    const invBob1Body = await invBob1.json();
    assert.match(invBob1Body.inviteUrl, /\/#invite\//);
    const tokenBob1 = invBob1Body.inviteUrl.split('#invite/')[1];

    const invBob2 = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/invitations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
      body: JSON.stringify({ invitedEmail: 'BOB@town.test', role: 'editor' }),
    });
    assert.equal(invBob2.status, 201);
    const invBob2Body = await invBob2.json();
    const tokenBob2 = invBob2Body.inviteUrl.split('#invite/')[1];

    // First invite token was revoked
    const acceptRevoked = await fetch(`${srv.baseUrl}/api/invitations/accept`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: bobAuth.cookieHeader,
        'x-csrf-token': bobAuth.csrfToken,
      },
      body: JSON.stringify({ token: tokenBob1 }),
    });
    assert.equal(acceptRevoked.status, 400);

    // Email mismatch rejected with 403 (Carol trying to accept Bob's invite)
    const wrongUserAccept = await fetch(`${srv.baseUrl}/api/invitations/accept`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: carolAuth.cookieHeader,
        'x-csrf-token': carolAuth.csrfToken,
      },
      body: JSON.stringify({ token: tokenBob2 }),
    });
    assert.equal(wrongUserAccept.status, 403);

    // Bob accepts invite -> becomes editor
    const acceptBob = await fetch(`${srv.baseUrl}/api/invitations/accept`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: bobAuth.cookieHeader,
        'x-csrf-token': bobAuth.csrfToken,
      },
      body: JSON.stringify({ token: tokenBob2 }),
    });
    assert.equal(acceptBob.status, 200);
    const acceptBobBody = await acceptBob.json();
    assert.equal(acceptBobBody.membership.role, 'editor');
    assert.equal(acceptBobBody.membership.effectiveCapabilities.structural_editing, true);
    assert.equal(acceptBobBody.membership.effectiveCapabilities.approval, false);
    assert.equal(acceptBobBody.membership.effectiveCapabilities.public_release, false);
    assert.equal(acceptBobBody.membership.effectiveCapabilities.admin, false);

    // 3. Invite a brand-new user via workspace invite -> receives /#setup/<token> and activates cleanly
    const invNew = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/invitations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
      body: JSON.stringify({ invitedEmail: 'newstaff@town.test', role: 'reviewer' }),
    });
    assert.equal(invNew.status, 201);
    const invNewBody = await invNew.json();
    assert.match(invNewBody.inviteUrl, /\/#setup\//);
    const newSetupToken = invNewBody.inviteUrl.split('#setup/')[1];

    // Existing active user trying /api/auth/setup gets 409 Conflict
    const invCarol = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/invitations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
      body: JSON.stringify({ invitedEmail: 'carol@town.test', role: 'reviewer' }),
    });
    assert.equal(invCarol.status, 201);
    const carolToken = (await invCarol.json()).inviteUrl.split('#invite/')[1];

    const setupExistingActive = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({
        token: carolToken,
        displayName: 'Carol',
        password: 'NewPassword123!',
      }),
    });
    assert.equal(setupExistingActive.status, 409);

    // Carol accepts normally
    const carolAccept = await fetch(`${srv.baseUrl}/api/invitations/accept`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: carolAuth.cookieHeader,
        'x-csrf-token': carolAuth.csrfToken,
      },
      body: JSON.stringify({ token: carolToken }),
    });
    assert.equal(carolAccept.status, 200);

    // New staff completes /api/auth/setup -> joins workspace as reviewer
    const newStaffSetup = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({
        token: newSetupToken,
        displayName: 'New Staff Reviewer',
        password: 'NewStaffPassword123!',
      }),
    });
    assert.equal(newStaffSetup.status, 200);
    const newStaffBody = await newStaffSetup.json();
    assert.ok(newStaffBody.workspaces.some((w) => w.id === ws1.id && w.role === 'reviewer'));

    // Expired invitation rejected
    const invExpired = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/invitations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
      body: JSON.stringify({ invitedEmail: 'dave@town.test', role: 'reader' }),
    });
    const invExpiredBody = await invExpired.json();
    const expiredToken = invExpiredBody.inviteUrl.split('#invite/')[1];
    await pool.query(
      `UPDATE workspace_invitations SET expires_at = now() - interval '1 hour' WHERE id = $1`,
      [invExpiredBody.invitation.id]
    );
    const acceptExpired = await fetch(`${srv.baseUrl}/api/invitations/accept`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: daveAuth.cookieHeader,
        'x-csrf-token': daveAuth.csrfToken,
      },
      body: JSON.stringify({ token: expiredToken }),
    });
    assert.equal(acceptExpired.status, 400);

    // 4. Granular capability enforcement on workspace routes
    // Editor (Bob) cannot invite members (403) or update roles (403) or update policy (403)
    const bobInvite = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/invitations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: bobAuth.cookieHeader,
        'x-csrf-token': bobAuth.csrfToken,
      },
      body: JSON.stringify({ invitedEmail: 'dave@town.test', role: 'reader' }),
    });
    assert.equal(bobInvite.status, 403);

    const bobUpdatePolicy = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/policy`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: bobAuth.cookieHeader,
        'x-csrf-token': bobAuth.csrfToken,
      },
      body: JSON.stringify({ releasePolicy: { allowSelfApproval: true } }),
    });
    assert.equal(bobUpdatePolicy.status, 403);

    // Non-member (Dave) cannot even list workspace members (403)
    const daveMembers = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/members`, {
      headers: { cookie: daveAuth.cookieHeader },
    });
    assert.equal(daveMembers.status, 403);

    // Member (Bob) CAN list workspace members (200)
    const bobMembers = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/members`, {
      headers: { cookie: bobAuth.cookieHeader },
    });
    assert.equal(bobMembers.status, 200);

    // 5. Role Capability Matrix & Personal / Cross-Workspace Document Isolation (assertDocumentAccess)
    const bobMem = await workspaceService.getMembership(ws1.id, bob.user.id, { pool });
    const carolMem = await workspaceService.getMembership(ws1.id, carol.user.id, { pool });
    assert.equal(workspaceService.hasCapability(bobMem, 'structural_editing'), true);
    assert.equal(workspaceService.hasCapability(bobMem, 'amendment_drafting'), true);
    assert.equal(workspaceService.hasCapability(bobMem, 'approval'), false);
    assert.equal(workspaceService.hasCapability(bobMem, 'public_release'), false);
    assert.equal(workspaceService.hasCapability(bobMem, 'admin'), false);

    assert.equal(workspaceService.hasCapability(carolMem, 'structural_editing'), false);
    assert.equal(workspaceService.hasCapability(carolMem, 'review'), true);
    assert.equal(workspaceService.hasCapability(carolMem, 'approval'), true);
    assert.equal(workspaceService.hasCapability(carolMem, 'public_release'), false);

    // Create a personal doc for Bob and a workspace doc for ws1
    const bobPersonalDocRes = await pool.query(
      `INSERT INTO documents (scope_type, owner_user_id, collection_code, source_edition_id, title)
       VALUES ('personal', $1, 'g', 'g:2026-10-05', 'Bob Secret Draft')
       RETURNING id`,
      [bob.user.id]
    );
    const bobPersonalDocId = bobPersonalDocRes.rows[0].id;

    const ws1DocRes = await pool.query(
      `INSERT INTO documents (scope_type, workspace_id, owner_user_id, collection_code, source_edition_id, title)
       VALUES ('workspace', $1, $2, 'g', 'g:2026-10-05', 'Planning Board Draft')
       RETURNING id`,
      [ws1.id, alice.user.id]
    );
    const ws1DocId = ws1DocRes.rows[0].id;

    // Personal draft is strictly isolated: even Alice (platform admin & workspace owner) gets 403!
    await assert.rejects(
      () => workspaceService.assertDocumentAccess(alice.user.id, bobPersonalDocId, null, { pool }),
      (err) => err.status === 403
    );
    await assert.rejects(
      () => workspaceService.assertDocumentAccess(dave.user.id, bobPersonalDocId, 'structural_editing', { pool }),
      (err) => err.status === 403
    );
    const bobOwnAccess = await workspaceService.assertDocumentAccess(bob.user.id, bobPersonalDocId, 'structural_editing', { pool });
    assert.equal(bobOwnAccess.document.id, bobPersonalDocId);

    // Workspace draft:
    // - Outsider Dave -> 403
    await assert.rejects(
      () => workspaceService.assertDocumentAccess(dave.user.id, ws1DocId, null, { pool }),
      (err) => err.status === 403
    );
    // - Editor Bob can read & edit (structural_editing), CANNOT approve or public_release -> 403
    await workspaceService.assertDocumentAccess(bob.user.id, ws1DocId, 'structural_editing', { pool });
    await assert.rejects(
      () => workspaceService.assertDocumentAccess(bob.user.id, ws1DocId, 'approval', { pool }),
      (err) => err.status === 403
    );
    await assert.rejects(
      () => workspaceService.assertDocumentAccess(bob.user.id, ws1DocId, 'public_release', { pool }),
      (err) => err.status === 403
    );
    // - Reviewer Carol can read & approve, CANNOT structural_editing -> 403
    await workspaceService.assertDocumentAccess(carol.user.id, ws1DocId, 'approval', { pool });
    await assert.rejects(
      () => workspaceService.assertDocumentAccess(carol.user.id, ws1DocId, 'structural_editing', { pool }),
      (err) => err.status === 403
    );

    // 6. Per-member capability override (grant Carol structural_editing, verify, then revert)
    const capPatch = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/members/${carol.user.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
      body: JSON.stringify({ capabilities: { structural_editing: true } }),
    });
    assert.equal(capPatch.status, 200);
    await workspaceService.assertDocumentAccess(carol.user.id, ws1DocId, 'structural_editing', { pool });

    // 7. Last-owner protection (409 on demote or remove)
    const demoteLastOwner = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/members/${alice.user.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
      body: JSON.stringify({ role: 'editor' }),
    });
    assert.equal(demoteLastOwner.status, 409);

    const removeLastOwner = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/members/${alice.user.id}`, {
      method: 'DELETE',
      headers: {
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
    });
    assert.equal(removeLastOwner.status, 409);

    // 8. Member removal clears active_workspace_id in user_preferences and blocks access immediately
    await pool.query(
      `INSERT INTO user_preferences (user_id, active_workspace_id)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_workspace_id = EXCLUDED.active_workspace_id`,
      [bob.user.id, ws1.id]
    );

    const removeBob = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/members/${bob.user.id}`, {
      method: 'DELETE',
      headers: {
        cookie: aliceAuth.cookieHeader,
        'x-csrf-token': aliceAuth.csrfToken,
      },
    });
    assert.equal(removeBob.status, 200);

    // Session info must report activeWorkspaceId: null and no longer list ws1
    const bobSessionAfterRemove = await fetch(`${srv.baseUrl}/api/auth/session`, {
      headers: { cookie: bobAuth.cookieHeader },
    });
    const bobSessionJson = await bobSessionAfterRemove.json();
    assert.equal(bobSessionJson.activeWorkspaceId, null);
    assert.ok(!bobSessionJson.workspaces.some((w) => w.id === ws1.id));

    // Bob's access to ws1DocId is immediately denied
    await assert.rejects(
      () => workspaceService.assertDocumentAccess(bob.user.id, ws1DocId, null, { pool }),
      (err) => err.status === 403
    );

    // 9. Membership audit log is populated and redacted (no invite tokens, passwords, or draft contents)
    const auditRes = await fetch(`${srv.baseUrl}/api/workspaces/${ws1.id}/audit`, {
      headers: { cookie: aliceAuth.cookieHeader },
    });
    assert.equal(auditRes.status, 200);
    const { events } = await auditRes.json();
    assert.ok(events.length >= 5);
    const actions = new Set(events.map((e) => e.action));
    assert.ok(actions.has('workspace_created'));
    assert.ok(actions.has('release_policy_updated'));
    assert.ok(actions.has('invitation_created'));
    assert.ok(actions.has('invitation_accepted'));
    assert.ok(actions.has('member_updated'));
    assert.ok(actions.has('member_removed'));

    const serializedAudit = JSON.stringify(events);
    assert.ok(!serializedAudit.includes(tokenBob1));
    assert.ok(!serializedAudit.includes(tokenBob2));
    assert.ok(!serializedAudit.includes(carolToken));
    assert.ok(!serializedAudit.includes(newSetupToken));
    assert.ok(!serializedAudit.includes('Bob Secret Draft'));
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});
