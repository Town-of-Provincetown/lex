'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword } = require('../../server/lib/crypto');
const { runMigrations } = require('../../server/db/migrate');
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
  return { user, password };
}

async function loginAs(baseUrl, origin, email, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200);
  const sessionCookie = res.headers.getSetCookie().find((c) => c.startsWith('lex_session='));
  assert.ok(sessionCookie);
  const body = await res.json();
  return {
    cookieHeader: sessionCookie.split(';')[0],
    csrfToken: body.csrfToken,
    user: body.user,
  };
}

test('last active workspace owner cannot be eliminated via admin disable or member removal/demotion', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_owner_reg');
  let srv;
  try {
    await runMigrations({ pool });
    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const runtimeConfig = { ...config };
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config: runtimeConfig, logger });
    srv = await listenApp(app);
    runtimeConfig.origin = srv.baseUrl;

    const admin = await createActiveUser(pool, {
      email: 'admin-owner-reg@example.com',
      displayName: 'Platform Admin',
      isPlatformAdmin: true,
    });
    const ownerA = await createActiveUser(pool, {
      email: 'ownera@example.com',
      displayName: 'Owner A',
    });
    const ownerB = await createActiveUser(pool, {
      email: 'ownerb@example.com',
      displayName: 'Owner B',
    });

    const adminAuth = await loginAs(srv.baseUrl, srv.baseUrl, admin.user.email, admin.password);
    const aAuth = await loginAs(srv.baseUrl, srv.baseUrl, ownerA.user.email, ownerA.password);
    const bAuth = await loginAs(srv.baseUrl, srv.baseUrl, ownerB.user.email, ownerB.password);

    // Create team workspace with both ownerA and ownerB as owners
    const wsRes = await fetch(`${srv.baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: srv.baseUrl,
        cookie: aAuth.cookieHeader,
        'x-csrf-token': aAuth.csrfToken,
      },
      body: JSON.stringify({ name: 'Dual Owner Team', slug: 'dual-owner-team' }),
    });
    assert.equal(wsRes.status, 201);
    const wsId = (await wsRes.json()).workspace.id;

    const invRes = await fetch(`${srv.baseUrl}/api/workspaces/${wsId}/invitations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: srv.baseUrl,
        cookie: aAuth.cookieHeader,
        'x-csrf-token': aAuth.csrfToken,
      },
      body: JSON.stringify({ email: ownerB.user.email, role: 'owner' }),
    });
    assert.equal(invRes.status, 201);
    const invToken = (await invRes.json()).hashFragment.replace(/^#invite\//, '');

    const accRes = await fetch(`${srv.baseUrl}/api/invitations/accept`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: srv.baseUrl,
        cookie: bAuth.cookieHeader,
        'x-csrf-token': bAuth.csrfToken,
      },
      body: JSON.stringify({ token: invToken }),
    });
    assert.equal(accRes.status, 200);

    // 1. Sequential admin disable of both owners must block disabling the second (last active) owner
    const disableB = await fetch(`${srv.baseUrl}/api/admin/users/${ownerB.user.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: srv.baseUrl,
        cookie: adminAuth.cookieHeader,
        'x-csrf-token': adminAuth.csrfToken,
      },
      body: JSON.stringify({ status: 'disabled' }),
    });
    assert.equal(disableB.status, 200);

    const disableA = await fetch(`${srv.baseUrl}/api/admin/users/${ownerA.user.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: srv.baseUrl,
        cookie: adminAuth.cookieHeader,
        'x-csrf-token': adminAuth.csrfToken,
      },
      body: JSON.stringify({ status: 'disabled' }),
    });
    assert.equal(disableA.status, 409, 'Expected 409 when disabling the last active workspace owner');

    // 2. While ownerB is disabled, ownerA must NOT be able to remove or demote themselves
    const removeA = await fetch(`${srv.baseUrl}/api/workspaces/${wsId}/members/${ownerA.user.id}`, {
      method: 'DELETE',
      headers: {
        origin: srv.baseUrl,
        cookie: aAuth.cookieHeader,
        'x-csrf-token': aAuth.csrfToken,
      },
    });
    assert.equal(removeA.status, 409, 'Expected 409 when removing the last active workspace owner');

    const demoteA = await fetch(`${srv.baseUrl}/api/workspaces/${wsId}/members/${ownerA.user.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: srv.baseUrl,
        cookie: aAuth.cookieHeader,
        'x-csrf-token': aAuth.csrfToken,
      },
      body: JSON.stringify({ role: 'editor' }),
    });
    assert.equal(demoteA.status, 409, 'Expected 409 when demoting the last active workspace owner');

    // Verify workspace still has at least 1 active owner
    const activeOwners = await pool.query(
      `SELECT wm.user_id
       FROM workspace_memberships wm
       JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = $1 AND wm.role = 'owner' AND u.status = 'active'`,
      [wsId]
    );
    assert.ok(activeOwners.rowCount >= 1, 'Workspace must always retain at least one active owner');

    // 3. Re-enable ownerB and race admin disable of ownerB vs ownerA self-removing ownerA
    // (using ownerA's own session so neither actor's session is revoked before reaching the DB lock)
    const reenableB = await fetch(`${srv.baseUrl}/api/admin/users/${ownerB.user.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: srv.baseUrl,
        cookie: adminAuth.cookieHeader,
        'x-csrf-token': adminAuth.csrfToken,
      },
      body: JSON.stringify({ status: 'active' }),
    });
    assert.equal(reenableB.status, 200);

    const [raceDisableB, raceRemoveA] = await Promise.all([
      fetch(`${srv.baseUrl}/api/admin/users/${ownerB.user.id}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          origin: srv.baseUrl,
          cookie: adminAuth.cookieHeader,
          'x-csrf-token': adminAuth.csrfToken,
        },
        body: JSON.stringify({ status: 'disabled' }),
      }),
      fetch(`${srv.baseUrl}/api/workspaces/${wsId}/members/${ownerA.user.id}`, {
        method: 'DELETE',
        headers: {
          origin: srv.baseUrl,
          cookie: aAuth.cookieHeader,
          'x-csrf-token': aAuth.csrfToken,
        },
      }),
    ]);

    const sortedStatuses = [raceDisableB.status, raceRemoveA.status].sort((x, y) => x - y);
    assert.deepEqual(
      sortedStatuses,
      [200, 409],
      `Expected strictly [200, 409] during concurrent disable vs self-remove, got disable=${raceDisableB.status}, remove=${raceRemoveA.status}`
    );

    const activeOwnersAfterRace = await pool.query(
      `SELECT wm.user_id
       FROM workspace_memberships wm
       JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = $1 AND wm.role = 'owner' AND u.status = 'active'`,
      [wsId]
    );
    assert.ok(activeOwnersAfterRace.rowCount >= 1, 'Workspace must retain at least one active owner after race');
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});
