'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword, sha256, signValue } = require('../../server/lib/crypto');
const { runMigrations } = require('../../server/db/migrate');
const { createMailer } = require('../../server/services/mailer');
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

function createCookieJar() {
  const jar = new Map();

  function capture(res) {
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [];
    for (const raw of setCookies) {
      const parts = raw.split(';').map((s) => s.trim());
      const eq = parts[0].indexOf('=');
      if (eq <= 0) continue;
      const name = parts[0].slice(0, eq);
      const val = parts[0].slice(eq + 1);
      const attrs = {};
      for (const attr of parts.slice(1)) {
        const idx = attr.indexOf('=');
        if (idx > 0) {
          attrs[attr.slice(0, idx).toLowerCase()] = attr.slice(idx + 1);
        } else {
          attrs[attr.toLowerCase()] = true;
        }
      }
      if (val === '' || attrs['max-age'] === '0') {
        jar.delete(name);
      } else {
        jar.set(name, { value: val, attrs, raw });
      }
    }
    return setCookies;
  }

  function header() {
    return Array.from(jar.entries())
      .map(([k, v]) => `${k}=${v.value}`)
      .join('; ');
  }

  return { jar, capture, header };
}

async function seedAdminUser(pool, { email = 'admin@town.test', password = 'AdminPassword123!', displayName = 'Town Admin' } = {}) {
  const pwHash = await hashPassword(password);
  const res = await pool.query(
    `INSERT INTO users (email, display_name, password_hash, is_platform_admin, status)
     VALUES ($1, $2, $3, true, 'active')
     RETURNING id, email, display_name, is_platform_admin`,
    [email, displayName, pwHash]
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

test('auth lifecycle: login, repeat login, CSRF, Origin, sliding cookie, expiry, revocation, tampered cookie before DB, rate limit', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_auth');
  let srv;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-auth-outbox-'));
  const outboxFile = path.join(tmpDir, 'outbox.jsonl');

  try {
    await runMigrations({ pool });
    const { user: admin, password: adminPassword } = await seedAdminUser(pool);

    const logLines = [];
    const logStream = { write: (line) => logLines.push(line) };
    const logger = createLogger({ stream: logStream, errStream: logStream, silent: false });

    const baseConfig = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LEX_ORIGIN: 'http://127.0.0.1:3000',
      LEX_SIGN_KEY: 'test-sign-key-0123456789abcdef0123456789abcdef',
      LEX_MAILER_MODE: 'outbox',
      LEX_RECOVERY_OUTBOX_FILE: outboxFile,
    });

    // Spy on pool.query to verify tampered cookies do not hit PostgreSQL
    let sessionQueries = 0;
    const origQuery = pool.query.bind(pool);
    pool.query = (...args) => {
      const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
      if (sql.includes('FROM sessions s')) {
        sessionQueries += 1;
      }
      return origQuery(...args);
    };

    const app = createApp({ pool, config: baseConfig, logger });
    srv = await listenApp(app);

    // 1. Anonymous session check
    const anonRes = await fetch(`${srv.baseUrl}/api/auth/session`);
    assert.equal(anonRes.status, 200);
    assert.deepEqual(await anonRes.json(), { authenticated: false, oidcEnabled: false });

    // 2. Origin check on login (missing and mismatched Origin -> 403)
    const missingOriginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: admin.email, password: adminPassword }),
    });
    assert.equal(missingOriginRes.status, 403);

    const wrongOriginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ email: admin.email, password: adminPassword }),
    });
    assert.equal(wrongOriginRes.status, 403);

    // 3. Invalid password -> 401
    const badPwRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseConfig.origin,
      },
      body: JSON.stringify({ email: admin.email, password: 'WrongPassword123!' }),
    });
    assert.equal(badPwRes.status, 401);

    // 4. Valid login -> 200 + HttpOnly SameSite=Lax cookie + csrfToken + personal workspace
    const jar = createCookieJar();
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseConfig.origin,
      },
      body: JSON.stringify({ email: admin.email, password: adminPassword }),
    });
    assert.equal(loginRes.status, 200);
    const setCookies = jar.capture(loginRes);
    assert.ok(setCookies.length >= 1);
    const sessionCookieMeta = jar.jar.get('lex_session');
    assert.ok(sessionCookieMeta);
    assert.equal(sessionCookieMeta.attrs.httponly, true);
    assert.equal(sessionCookieMeta.attrs.samesite.toLowerCase(), 'lax');
    assert.equal(sessionCookieMeta.attrs.path, '/');

    const loginBody = await loginRes.json();
    assert.equal(loginBody.user.email, admin.email);
    assert.equal(loginBody.user.isPlatformAdmin, true);
    assert.ok(loginBody.csrfToken);
    assert.equal(loginBody.workspaces.length, 1);
    assert.equal(loginBody.workspaces[0].kind, 'personal');

    // 5. Repeat session check
    const sessRes = await fetch(`${srv.baseUrl}/api/auth/session`, {
      headers: { cookie: jar.header() },
    });
    assert.equal(sessRes.status, 200);
    const sessBody = await sessRes.json();
    assert.equal(sessBody.authenticated, true);
    assert.equal(sessBody.user.id, admin.id);
    assert.equal(sessBody.csrfToken, loginBody.csrfToken);

    // 6. Tampered cookie rejected BEFORE DB query
    const queriesBeforeTamper = sessionQueries;
    const tamperedCookie = `lex_session=tamperedToken.${'A'.repeat(43)}`;
    const tamperRes = await fetch(`${srv.baseUrl}/api/auth/session`, {
      headers: { cookie: tamperedCookie },
    });
    assert.equal(tamperRes.status, 200);
    assert.equal((await tamperRes.json()).authenticated, false);
    assert.equal(sessionQueries, queriesBeforeTamper, 'Tampered HMAC cookie must not query PostgreSQL');
    const tamperClear = tamperRes.headers.getSetCookie();
    assert.ok(tamperClear.some((c) => c.startsWith('lex_session=;') || c.includes('Max-Age=0') || c.includes('Expires=Thu, 01 Jan 1970')));

    // 7. CSRF enforcement on mutating endpoints
    const noCsrfLogout = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: jar.header(), origin: baseConfig.origin },
    });
    assert.equal(noCsrfLogout.status, 403);

    const wrongCsrfLogout = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        cookie: jar.header(),
        origin: baseConfig.origin,
        'x-csrf-token': 'wrong-csrf-token',
      },
    });
    assert.equal(wrongCsrfLogout.status, 403);

    const wrongOriginWithCsrf = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        cookie: jar.header(),
        origin: 'https://attacker.example',
        'x-csrf-token': loginBody.csrfToken,
      },
    });
    assert.equal(wrongOriginWithCsrf.status, 403);

    // 8. Sliding session renewal when TTL < 6 days (re-issues Set-Cookie)
    await origQuery(
      `UPDATE sessions SET expires_at = now() + interval '5 days' WHERE user_id = $1`,
      [admin.id]
    );
    const renewRes = await fetch(`${srv.baseUrl}/api/auth/session`, {
      headers: { cookie: jar.header() },
    });
    assert.equal(renewRes.status, 200);
    assert.equal((await renewRes.json()).authenticated, true);
    const renewSetCookies = renewRes.headers.getSetCookie();
    assert.ok(
      renewSetCookies.some((c) => c.startsWith('lex_session=') && !c.includes('Max-Age=0')),
      'Sliding renewal must re-issue lex_session Set-Cookie'
    );

    // 9. Expired session rejection (expires_at <= now())
    await origQuery(
      `UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE user_id = $1`,
      [admin.id]
    );
    const expiredRes = await fetch(`${srv.baseUrl}/api/auth/session`, {
      headers: { cookie: jar.header() },
    });
    assert.equal(expiredRes.status, 200);
    assert.equal((await expiredRes.json()).authenticated, false);

    // 10. Repeat login (replaces session cleanly) and logout revokes DB session
    const login2Res = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseConfig.origin },
      body: JSON.stringify({ email: admin.email, password: adminPassword }),
    });
    assert.equal(login2Res.status, 200);
    jar.capture(login2Res);
    const login2Body = await login2Res.json();

    const logoutRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        cookie: jar.header(),
        origin: baseConfig.origin,
        'x-csrf-token': login2Body.csrfToken,
      },
    });
    assert.equal(logoutRes.status, 200);
    const savedCookieHeader = jar.header();
    jar.capture(logoutRes);
    assert.equal(jar.jar.has('lex_session'), false);

    // Using the old revoked cookie must fail authentication
    const afterLogoutRes = await fetch(`${srv.baseUrl}/api/auth/session`, {
      headers: { cookie: savedCookieHeader },
    });
    assert.equal((await afterLogoutRes.json()).authenticated, false);

    // 11. Rate limiting (429 + Retry-After) on repeated failed logins
    let got429 = false;
    for (let i = 0; i < 12; i += 1) {
      const rlRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseConfig.origin },
        body: JSON.stringify({ email: 'ratelimit-target@town.test', password: 'WrongPassword123!' }),
      });
      if (rlRes.status === 429) {
        got429 = true;
        assert.ok(Number(rlRes.headers.get('retry-after')) >= 1);
        break;
      }
      assert.equal(rlRes.status, 401);
    }
    assert.equal(got429, true, 'Expected 429 rate limit response after repeated login attempts');

    // Verify logs never leaked passwords or tokens
    const allLogs = logLines.join('\n');
    assert.ok(!allLogs.includes(adminPassword));
    assert.ok(!allLogs.includes(loginBody.csrfToken));
  } finally {
    if (srv) await srv.close();
    await cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('admin user management, account setup, password recovery, session revocation, account switching, and zero GitHub requirement', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_admin_recovery');
  let srv;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-recovery-outbox-'));
  const outboxFile = path.join(tmpDir, 'outbox.jsonl');

  try {
    await runMigrations({ pool });
    const { user: admin, password: adminPassword } = await seedAdminUser(pool);

    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LEX_ORIGIN: 'http://127.0.0.1:3000',
      LEX_SIGN_KEY: 'test-sign-key-0123456789abcdef0123456789abcdef',
      LEX_MAILER_MODE: 'outbox',
      LEX_RECOVERY_OUTBOX_FILE: outboxFile,
    });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);

    // Admin signs in
    const adminJar = createCookieJar();
    const adminLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({ email: admin.email, password: adminPassword }),
    });
    assert.equal(adminLogin.status, 200);
    adminJar.capture(adminLogin);
    const adminCsrf = (await adminLogin.json()).csrfToken;

    // Cannot demote or disable last platform admin
    const demoteSelf = await fetch(`${srv.baseUrl}/api/admin/users/${admin.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: adminJar.header(),
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({ isPlatformAdmin: false }),
    });
    assert.equal(demoteSelf.status, 409);

    const disableSelf = await fetch(`${srv.baseUrl}/api/admin/users/${admin.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: adminJar.header(),
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({ status: 'disabled' }),
    });
    assert.equal(disableSelf.status, 409);

    // Admin invites a new staff user (with zero GitHub involvement)
    const createUserRes = await fetch(`${srv.baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminJar.header(),
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({
        email: 'clerk@town.test',
        displayName: 'Town Clerk',
        isPlatformAdmin: false,
      }),
    });
    assert.equal(createUserRes.status, 201);
    const createUserBody = await createUserRes.json();
    assert.equal(createUserBody.user.status, 'invited');
    assert.match(createUserBody.setupUrl, /\/#setup\/[A-Za-z0-9_-]+$/);
    assert.ok(!createUserBody.setupUrl.includes('?token='), 'Setup token must be in hash fragment, never query string');

    const setupToken = createUserBody.setupUrl.split('#setup/')[1];

    // Setup rejects short password (< 12 chars)
    const shortPwSetup = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({ token: setupToken, displayName: 'Town Clerk', password: 'short' }),
    });
    assert.equal(shortPwSetup.status, 400);

    // Valid account setup
    const clerkJar = createCookieJar();
    const setupRes = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({
        token: setupToken,
        displayName: 'Town Clerk Verified',
        password: 'ClerkPassword123!',
      }),
    });
    assert.equal(setupRes.status, 200);
    clerkJar.capture(setupRes);
    const setupBody = await setupRes.json();
    assert.equal(setupBody.user.email, 'clerk@town.test');
    assert.equal(setupBody.user.displayName, 'Town Clerk Verified');

    // Non-admin user cannot access /api/admin/users -> 403
    const forbiddenAdmin = await fetch(`${srv.baseUrl}/api/admin/users`, {
      headers: { cookie: clerkJar.header() },
    });
    assert.equal(forbiddenAdmin.status, 403);

    const staffUpdate = (cookie, csrf, isStructureStaff) =>
      fetch(`${srv.baseUrl}/api/admin/users/${setupBody.user.id}`, {
        method: 'PATCH',
        headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({isStructureStaff}),
      });
    const editor = () => fetch(srv.baseUrl+'/api/structure.js', {headers:{cookie:clerkJar.header()}});
    assert.equal((await editor()).status,403);
    assert.equal((await staffUpdate(clerkJar.header(),setupBody.csrfToken,true)).status,403);
    assert.equal((await staffUpdate(adminJar.header(),adminCsrf,'true')).status,400);
    for (const grant of [true,false]) {
      const change = await staffUpdate(adminJar.header(),adminCsrf,grant);
      assert.equal((await change.json()).user.isStructureStaff,grant);
      assert.equal((await editor()).status,grant?200:403);
    }

    // Reusing setup token fails
    const reuseSetup = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({
        token: setupToken,
        displayName: 'Hack',
        password: 'AnotherPassword123!',
      }),
    });
    assert.equal(reuseSetup.status, 400);

    // Password recovery request writes /#reset/<token> to outbox
    const reqRecRes = await fetch(`${srv.baseUrl}/api/auth/recovery/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({ email: 'clerk@town.test' }),
    });
    assert.equal(reqRecRes.status, 202);
    assert.deepEqual(await reqRecRes.json(), { ok: true });

    // Unknown email still returns 202 { ok: true }
    const unknownRecRes = await fetch(`${srv.baseUrl}/api/auth/recovery/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({ email: 'nobody@town.test' }),
    });
    assert.equal(unknownRecRes.status, 202);

    const outboxLines = fs.readFileSync(outboxFile, 'utf8').trim().split('\n').map(JSON.parse);
    const resetEntry = outboxLines.find((e) => e.purpose === 'password_reset' && e.to === 'clerk@town.test');
    assert.ok(resetEntry);
    assert.match(resetEntry.url, /\/#reset\/[A-Za-z0-9_-]+$/);
    const resetToken = resetEntry.url.split('#reset/')[1];

    // Confirm recovery resets password AND revokes all active clerk sessions
    const confirmRecRes = await fetch(`${srv.baseUrl}/api/auth/recovery/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({ token: resetToken, newPassword: 'NewClerkPassword123!' }),
    });
    assert.equal(confirmRecRes.status, 200);

    // Old clerk session must now be revoked
    const revokedClerkSession = await fetch(`${srv.baseUrl}/api/auth/session`, {
      headers: { cookie: clerkJar.header() },
    });
    assert.equal((await revokedClerkSession.json()).authenticated, false);

    // Reusing reset token fails
    const reuseReset = await fetch(`${srv.baseUrl}/api/auth/recovery/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({ token: resetToken, newPassword: 'AnotherPassword123!' }),
    });
    assert.equal(reuseReset.status, 400);

    // Clerk logs in with new password
    const clerkNewLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({ email: 'clerk@town.test', password: 'NewClerkPassword123!' }),
    });
    assert.equal(clerkNewLogin.status, 200);
    clerkJar.capture(clerkNewLogin);
    const oldClerkCookie = clerkJar.header();

    // Account switch in same browser: admin logs in using clerkJar cookie -> revokes clerk's old session
    const switchLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: config.origin,
        cookie: oldClerkCookie,
      },
      body: JSON.stringify({ email: admin.email, password: adminPassword }),
    });
    assert.equal(switchLogin.status, 200);
    const switchBody = await switchLogin.json();
    assert.equal(switchBody.user.id, admin.id);

    // Previous clerk session cookie was replaced/revoked
    const oldClerkCheck = await fetch(`${srv.baseUrl}/api/auth/session`, {
      headers: { cookie: oldClerkCookie },
    });
    assert.equal((await oldClerkCheck.json()).authenticated, false);

    // Admin disables clerk -> revokes sessions and blocks login
    const adminRecoveryRes = await fetch(`${srv.baseUrl}/api/admin/users/${createUserBody.user.id}/recovery`, {
      method: 'POST',
      headers: { cookie: adminJar.header(), 'x-csrf-token': adminCsrf },
    });
    assert.equal(adminRecoveryRes.status, 201);
    assert.match((await adminRecoveryRes.json()).resetUrl, /\/#reset\//);

    const disableClerkRes = await fetch(`${srv.baseUrl}/api/admin/users/${createUserBody.user.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: adminJar.header(),
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({ status: 'disabled' }),
    });
    assert.equal(disableClerkRes.status, 200);
    assert.equal((await disableClerkRes.json()).user.status, 'disabled');

    const disabledLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: config.origin },
      body: JSON.stringify({ email: 'clerk@town.test', password: 'NewClerkPassword123!' }),
    });
    assert.equal(disabledLogin.status, 401);

    // Admin cannot disable sole owner of a team workspace (409)
    const teamWsRes = await fetch(`${srv.baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminJar.header(),
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({ name: 'Bylaw Committee' }),
    });
    assert.equal(teamWsRes.status, 201);

    // Re-enable clerk as second platform admin so admin isn't last platform admin,
    // then confirm sole-team-owner check still triggers 409!
    await fetch(`${srv.baseUrl}/api/admin/users/${createUserBody.user.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: adminJar.header(),
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({ status: 'active', isPlatformAdmin: true }),
    });

    const soleOwnerDisable = await fetch(`${srv.baseUrl}/api/admin/users/${admin.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: adminJar.header(),
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({ status: 'disabled' }),
    });
    assert.equal(soleOwnerDisable.status, 409);
    assert.match((await soleOwnerDisable.json()).error, /Transfer workspace ownership/i);

    // Verify editorial_events never stored tokens or password hashes
    const evRes = await pool.query('SELECT action, metadata FROM editorial_events');
    const serialized = JSON.stringify(evRes.rows);
    assert.ok(!serialized.includes(setupToken));
    assert.ok(!serialized.includes(resetToken));
    assert.ok(!serialized.includes('$scrypt$'));
    assert.ok(!serialized.includes('ClerkPassword'));
  } finally {
    if (srv) await srv.close();
    await cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OIDC adapter: validates PKCE/state/nonce/JWKS/email_verified and rejects invalid/unverified/expired callbacks', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_oidc');
  let lexSrv;
  let oidcSrv;

  try {
    await runMigrations({ pool });

    // Generate real RSA keypair for mock OIDC provider
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicJwk = publicKey.export({ format: 'jwk' });
    publicJwk.kid = 'test-key-1';
    publicJwk.use = 'sig';
    publicJwk.alg = 'RS256';

    let nextClaimsOverride = null;
    let oidcBaseUrl = '';

    function signJwt(claims, { alg = 'RS256', kid = 'test-key-1', priv = privateKey } = {}) {
      const headerB64 = Buffer.from(JSON.stringify({ alg, typ: 'JWT', kid })).toString('base64url');
      const payloadB64 = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const signingInput = `${headerB64}.${payloadB64}`;
      if (alg === 'none') {
        return `${signingInput}.`;
      }
      const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), priv);
      return `${signingInput}.${sig.toString('base64url')}`;
    }

    const issuedCodes = new Map();

    const oidcHttpServer = http.createServer((req, res) => {
      const url = new URL(req.url, oidcBaseUrl);
      if (url.pathname === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: oidcBaseUrl,
            authorization_endpoint: `${oidcBaseUrl}/authorize`,
            token_endpoint: `${oidcBaseUrl}/token`,
            jwks_uri: `${oidcBaseUrl}/jwks`,
            userinfo_endpoint: `${oidcBaseUrl}/userinfo`,
          })
        );
        return;
      }
      if (url.pathname === '/jwks') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => {
          body += c;
        });
        req.on('end', () => {
          const params = new URLSearchParams(body);
          const code = params.get('code');
          const verifier = params.get('code_verifier');
          const entry = issuedCodes.get(code);
          if (!entry) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          const expectedChallenge = crypto.createHash('sha256').update(verifier || '').digest('base64url');
          if (expectedChallenge !== entry.codeChallenge) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_pkce' }));
            return;
          }
          const nowSec = Math.floor(Date.now() / 1000);
          const claims = {
            iss: oidcBaseUrl,
            aud: 'lex-client',
            sub: 'oidc-sub-123',
            email: 'sso.editor@town.test',
            email_verified: true,
            name: 'SSO Editor',
            nonce: entry.nonce,
            iat: nowSec,
            exp: nowSec + 300,
            ...(nextClaimsOverride || {}),
          };
          const idToken = signJwt(claims, entry.jwtOpts || {});
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id_token: idToken, access_token: 'mock-access' }));
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise((resolve) => oidcHttpServer.listen(0, '127.0.0.1', resolve));
    oidcBaseUrl = `http://127.0.0.1:${oidcHttpServer.address().port}`;
    oidcSrv = {
      close: () => new Promise((r) => oidcHttpServer.close(() => r())),
    };

    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LEX_ORIGIN: 'http://127.0.0.1:3000',
      LEX_SIGN_KEY: 'test-sign-key-0123456789abcdef0123456789abcdef',
      LEX_OIDC_ISSUER: oidcBaseUrl,
      LEX_OIDC_CLIENT_ID: 'lex-client',
      LEX_OIDC_CLIENT_SECRET: 'lex-secret',
      LEX_OIDC_REDIRECT_URI: 'http://127.0.0.1:3000/api/auth/oidc/callback',
    });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    lexSrv = await listenApp(app);

    // Helper to initiate /api/auth/oidc/start
    async function startOidc() {
      const jar = createCookieJar();
      const startRes = await fetch(`${lexSrv.baseUrl}/api/auth/oidc/start`, { redirect: 'manual' });
      assert.equal(startRes.status, 302);
      jar.capture(startRes);
      const location = new URL(startRes.headers.get('location'));
      const state = location.searchParams.get('state');
      const nonce = location.searchParams.get('nonce');
      const codeChallenge = location.searchParams.get('code_challenge');
      assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
      return { jar, state, nonce, codeChallenge };
    }

    // 1. Valid OIDC flow links/provisions user and creates session
    {
      const { jar, state, nonce, codeChallenge } = await startOidc();
      const code = 'valid-code-1';
      issuedCodes.set(code, { nonce, codeChallenge });
      nextClaimsOverride = null;

      const cbRes = await fetch(
        `${lexSrv.baseUrl}/api/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: jar.header() }, redirect: 'manual' }
      );
      assert.equal(cbRes.status, 302);
      jar.capture(cbRes);
      assert.ok(jar.jar.has('lex_session'));

      const sess = await fetch(`${lexSrv.baseUrl}/api/auth/session`, {
        headers: { cookie: jar.header() },
      });
      const sessJson = await sess.json();
      assert.equal(sessJson.authenticated, true);
      assert.equal(sessJson.user.email, 'sso.editor@town.test');
      assert.equal(sessJson.oidcEnabled, true);
    }

    // 2. Reject invalid state mismatch
    {
      const { jar } = await startOidc();
      const badState = await fetch(
        `${lexSrv.baseUrl}/api/auth/oidc/callback?code=abc&state=wrong-state`,
        { headers: { cookie: jar.header() }, redirect: 'manual' }
      );
      assert.equal(badState.status, 400);
    }

    // 3. Reject unverified email
    {
      const { jar, state, nonce, codeChallenge } = await startOidc();
      const code = 'unverified-code';
      issuedCodes.set(code, { nonce, codeChallenge });
      nextClaimsOverride = { email_verified: false };

      const unverifiedRes = await fetch(
        `${lexSrv.baseUrl}/api/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: jar.header() }, redirect: 'manual' }
      );
      assert.equal(unverifiedRes.status, 401);
    }

    // 4. Reject nonce mismatch
    {
      const { jar, state, codeChallenge } = await startOidc();
      const code = 'bad-nonce-code';
      issuedCodes.set(code, { nonce: 'wrong-nonce', codeChallenge });
      nextClaimsOverride = null;

      const badNonceRes = await fetch(
        `${lexSrv.baseUrl}/api/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: jar.header() }, redirect: 'manual' }
      );
      assert.equal(badNonceRes.status, 401);
    }

    // 5. Reject expired ID token
    {
      const { jar, state, nonce, codeChallenge } = await startOidc();
      const code = 'expired-jwt-code';
      issuedCodes.set(code, { nonce, codeChallenge });
      nextClaimsOverride = { exp: Math.floor(Date.now() / 1000) - 3600 };

      const expiredRes = await fetch(
        `${lexSrv.baseUrl}/api/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: jar.header() }, redirect: 'manual' }
      );
      assert.equal(expiredRes.status, 401);
    }

    // 6. Reject alg=none ID token
    {
      const { jar, state, nonce, codeChallenge } = await startOidc();
      const code = 'alg-none-code';
      issuedCodes.set(code, { nonce, codeChallenge, jwtOpts: { alg: 'none' } });
      nextClaimsOverride = null;

      const algNoneRes = await fetch(
        `${lexSrv.baseUrl}/api/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: jar.header() }, redirect: 'manual' }
      );
      assert.equal(algNoneRes.status, 401);
    }

    // 7. Reject expired signed state cookie
    {
      const expiredPayload = Buffer.from(
        JSON.stringify({
          state: 'st1',
          nonce: 'n1',
          codeVerifier: 'v1',
          exp: Date.now() - 1000,
        }),
        'utf8'
      ).toString('base64url');
      const expiredCookie = `lex_oidc_state=${signValue(expiredPayload, config.signKey)}`;
      const expiredStateRes = await fetch(
        `${lexSrv.baseUrl}/api/auth/oidc/callback?code=c1&state=st1`,
        { headers: { cookie: expiredCookie }, redirect: 'manual' }
      );
      assert.equal(expiredStateRes.status, 401);
    }
  } finally {
    if (lexSrv) await lexSrv.close();
    if (oidcSrv) await oidcSrv.close();
    await cleanup();
  }
});

test('mailer SMTP transport sends message cleanly over mock SMTP TCP socket', async () => {
  const received = [];
  const smtpServer = net.createServer((socket) => {
    let stage = 'greeting';
    let dataBuffer = '';
    socket.write('220 mock.smtp.local ESMTP\r\n');

    socket.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (stage === 'data') {
        dataBuffer += text;
        if (dataBuffer.includes('\r\n.\r\n')) {
          received.push(dataBuffer);
          stage = 'cmd';
          socket.write('250 2.0.0 Ok\r\n');
        }
        return;
      }
      const line = text.trim();
      if (line.startsWith('EHLO')) {
        socket.write('250 mock.smtp.local\r\n');
      } else if (line.startsWith('AUTH PLAIN')) {
        socket.write('235 Authentication successful\r\n');
      } else if (line.startsWith('MAIL FROM')) {
        socket.write('250 Ok\r\n');
      } else if (line.startsWith('RCPT TO')) {
        socket.write('250 Ok\r\n');
      } else if (line === 'DATA') {
        stage = 'data';
        socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
      } else if (line === 'QUIT') {
        socket.write('221 Bye\r\n');
        socket.end();
      }
    });
  });

  await new Promise((resolve) => smtpServer.listen(0, '127.0.0.1', resolve));
  const { port } = smtpServer.address();

  try {
    const mailer = createMailer({
      mailerMode: 'smtp',
      smtpUrl: `smtp://user:pass@127.0.0.1:${port}`,
      mailFrom: 'lex@town.test',
    });

    const result = await mailer.sendRecoveryEmail({
      to: 'staff@town.test',
      url: 'https://lex.town.test/#reset/secret-token-123',
    });
    assert.deepEqual(result, { delivered: true, mode: 'smtp' });
    assert.equal(received.length, 1);
    assert.match(received[0], /Subject: Lex password recovery/);
    assert.match(received[0], /#reset\/secret-token-123/);
  } finally {
    await new Promise((r) => smtpServer.close(() => r()));
  }
});
