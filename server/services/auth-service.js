'use strict';

const crypto = require('node:crypto');
const {
  hashPassword,
  verifyPassword,
  sha256,
  randomToken,
  signValue,
  verifySignedValue,
} = require('../lib/crypto');
const { withTransaction } = require('../db/pool');
const workspaceService = require('./workspace-service');
const {
  SLIDING_TTL_MS,
  ABSOLUTE_TTL_MS,
} = require('../middleware/auth');

const { httpError, isUuid, validateEmail, validateRole } = workspaceService;

function notifyCollabRevokeSession(sessionId, reason) {
  try {
    const collabWs = require('../realtime/collab-ws');
    if (collabWs && typeof collabWs.revokeSessionAll === 'function') {
      collabWs.revokeSessionAll(sessionId, reason);
    }
  } catch {
    // ignore if realtime hub not loaded
  }
}

function notifyCollabRevokeUser(userId, reason) {
  try {
    const collabWs = require('../realtime/collab-ws');
    if (collabWs && typeof collabWs.revokeUserAll === 'function') {
      collabWs.revokeUserAll(userId, reason);
    }
  } catch {
    // ignore if realtime hub not loaded
  }
}

const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 1024;
const OIDC_STATE_TTL_MS = 10 * 60 * 1000;
const SETUP_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RECOVERY_TOKEN_TTL_MS = 60 * 60 * 1000;

// Precomputed valid scrypt hash used for constant-time rejection when email doesn't exist
const DUMMY_PASSWORD_HASH =
  '$scrypt$ln=14,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function validatePasswordPolicy(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw httpError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw httpError(400, `Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
  return password;
}

function validateDisplayName(displayName) {
  const clean = typeof displayName === 'string' ? displayName.trim() : '';
  if (!clean || clean.length > 200) {
    throw httpError(400, 'Display name must be 1 to 200 characters');
  }
  return clean;
}

function formatUser(row) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    isPlatformAdmin: Boolean(row.is_platform_admin),
    isStructureStaff: Boolean(row.is_structure_staff),
  };
}

async function recordAuthEvent(client, { actorUser, action, targetType, targetId, metadata = {} }) {
  const actorLabel =
    (actorUser && (actorUser.displayName || actorUser.display_name || actorUser.email)) || 'system';
  await client.query(
    `INSERT INTO editorial_events (
       event_category, actor_user_id, actor_label, action,
       target_type, target_id, metadata
     ) VALUES ('auth', $1, $2, $3, $4, $5, $6::jsonb)`,
    [
      actorUser ? actorUser.id : null,
      actorLabel,
      action,
      targetType || null,
      targetId ? String(targetId) : null,
      JSON.stringify(metadata),
    ]
  );
}

async function createSessionRecord(client, config, userId) {
  const rawToken = randomToken(32);
  const tokenHash = sha256(rawToken);
  const csrfSecret = randomToken(32);
  const now = Date.now();
  const expiresAt = new Date(now + SLIDING_TTL_MS);
  const absoluteExpiresAt = new Date(now + ABSOLUTE_TTL_MS);

  const res = await client.query(
    `INSERT INTO sessions (user_id, token_hash, csrf_secret, expires_at, absolute_expires_at)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, expires_at, absolute_expires_at`,
    [userId, tokenHash, csrfSecret, expiresAt, absoluteExpiresAt]
  );

  const row = res.rows[0];
  return {
    sessionId: row.id,
    signedToken: signValue(rawToken, config.signKey),
    csrfSecret,
    expiresAt: new Date(row.expires_at),
    absoluteExpiresAt: new Date(row.absolute_expires_at),
  };
}

async function getSessionInfo(pool, config, req) {
  const oidcEnabled = Boolean(config && config.oidc && config.oidc.enabled);
  if (!req.user || !req.session) {
    return {
      authenticated: false,
      oidcEnabled,
    };
  }

  const workspaces = await workspaceService.listUserWorkspaces(pool, req.user.id);
  const validWorkspaceIds = new Set(workspaces.map((w) => w.id));

  const prefRes = await pool.query(
    'SELECT active_workspace_id FROM user_preferences WHERE user_id = $1 LIMIT 1',
    [req.user.id]
  );
  let activeWorkspaceId = prefRes.rowCount > 0 ? prefRes.rows[0].active_workspace_id : null;
  if (activeWorkspaceId && !validWorkspaceIds.has(activeWorkspaceId)) {
    await pool.query(
      'UPDATE user_preferences SET active_workspace_id = NULL, updated_at = now() WHERE user_id = $1',
      [req.user.id]
    );
    activeWorkspaceId = null;
  }

  return {
    authenticated: true,
    user: req.user,
    csrfToken: req.session.csrfSecret,
    workspaces,
    activeWorkspaceId,
    oidcEnabled,
  };
}

async function loginLocal(pool, config, { email, password, existingSessionId = null }) {
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  if (!cleanEmail || typeof password !== 'string' || !password) {
    throw httpError(400, 'Email and password are required');
  }

  const userRes = await pool.query(
    `SELECT id, email, display_name, password_hash, is_platform_admin, is_structure_staff, status
     FROM users
     WHERE lower(email) = lower($1)
     LIMIT 1`,
    [cleanEmail]
  );

  if (userRes.rowCount === 0) {
    await verifyPassword(password, DUMMY_PASSWORD_HASH).catch(() => false);
    throw httpError(401, 'Invalid email or password');
  }

  const user = userRes.rows[0];
  if (user.status !== 'active' || !user.password_hash) {
    await verifyPassword(password, DUMMY_PASSWORD_HASH).catch(() => false);
    throw httpError(401, 'Invalid email or password');
  }

  const valid = await verifyPassword(password, user.password_hash);
  if (!valid) {
    throw httpError(401, 'Invalid email or password');
  }

  const session = await withTransaction(pool, async (client) => {
    if (existingSessionId) {
      await client.query(
        'UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
        [existingSessionId]
      );
    }

    await client.query(
      `INSERT INTO auth_identities (user_id, provider, provider_subject, verified_email)
       VALUES ($1, 'local', $2, $3)
       ON CONFLICT (provider, provider_subject) DO NOTHING`,
      [user.id, user.id, user.email]
    );

    await workspaceService.ensurePersonalWorkspace(client, user);
    const createdSession = await createSessionRecord(client, config, user.id);

    await recordAuthEvent(client, {
      actorUser: user,
      action: 'login_success',
      targetType: 'user',
      targetId: user.id,
      metadata: { provider: 'local' },
    });

    return createdSession;
  });

  const workspaces = await workspaceService.listUserWorkspaces(pool, user.id);
  if (existingSessionId) {
    notifyCollabRevokeSession(existingSessionId, 'Session replaced by new login');
  }
  return {
    session,
    user: formatUser(user),
    csrfToken: session.csrfSecret,
    workspaces,
  };
}

async function logoutSession(pool, { sessionId, user }) {
  await withTransaction(pool, async (client) => {
    await client.query(
      'UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
      [sessionId]
    );
    await recordAuthEvent(client, {
      actorUser: user,
      action: 'logout',
      targetType: 'session',
      targetId: sessionId,
      metadata: {},
    });
  });
  notifyCollabRevokeSession(sessionId, 'Session logged out');
  return { ok: true };
}

async function setupAccount(pool, config, { token, displayName, password, existingSessionId = null }) {
  if (typeof token !== 'string' || !token.trim()) {
    throw httpError(400, 'Setup token is required');
  }
  const cleanName = validateDisplayName(displayName);
  validatePasswordPolicy(password);
  const passwordHash = await hashPassword(password);
  const tokenHash = sha256(token.trim());

  const { user, session } = await withTransaction(pool, async (client) => {
    // 1. Check auth_recovery_tokens (purpose = 'account_setup')
    const recRes = await client.query(
      `SELECT * FROM auth_recovery_tokens
       WHERE token_hash = $1 AND purpose = 'account_setup'
       FOR UPDATE`,
      [tokenHash]
    );

    if (recRes.rowCount > 0) {
      const rec = recRes.rows[0];
      if (rec.used_at !== null || new Date(rec.expires_at).getTime() <= Date.now()) {
        throw httpError(400, 'Invalid or expired setup token');
      }

      const uRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [rec.user_id]);
      if (uRes.rowCount === 0) {
        throw httpError(400, 'Invalid or expired setup token');
      }
      const existing = uRes.rows[0];
      if (existing.status === 'disabled') {
        throw httpError(403, 'Account is disabled');
      }
      if (existing.status === 'active' && existing.password_hash) {
        throw httpError(409, 'Account is already active; please sign in');
      }

      const upd = await client.query(
        `UPDATE users
         SET display_name = $2, password_hash = $3, status = 'active', updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [existing.id, cleanName, passwordHash]
      );
      const activeUser = upd.rows[0];

      await client.query(
        `INSERT INTO auth_identities (user_id, provider, provider_subject, verified_email)
         VALUES ($1, 'local', $2, $3)
         ON CONFLICT (provider, provider_subject) DO NOTHING`,
        [activeUser.id, activeUser.id, activeUser.email]
      );
      await client.query('UPDATE auth_recovery_tokens SET used_at = now() WHERE id = $1', [rec.id]);
      await workspaceService.ensurePersonalWorkspace(client, activeUser);

      if (existingSessionId) {
        await client.query(
          'UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
          [existingSessionId]
        );
      }
      const createdSession = await createSessionRecord(client, config, activeUser.id);

      await recordAuthEvent(client, {
        actorUser: activeUser,
        action: 'account_setup_completed',
        targetType: 'user',
        targetId: activeUser.id,
        metadata: { source: 'account_setup_token' },
      });

      return { user: activeUser, session: createdSession };
    }

    // 2. Check workspace_invitations
    const invRes = await client.query(
      'SELECT * FROM workspace_invitations WHERE token_hash = $1 FOR UPDATE',
      [tokenHash]
    );
    if (invRes.rowCount === 0) {
      throw httpError(400, 'Invalid or expired setup token');
    }
    const inv = invRes.rows[0];
    if (
      inv.revoked_at !== null ||
      inv.accepted_at !== null ||
      new Date(inv.expires_at).getTime() <= Date.now()
    ) {
      throw httpError(400, 'Invalid or expired setup token');
    }

    const existingUserRes = await client.query(
      'SELECT * FROM users WHERE lower(email) = lower($1) FOR UPDATE',
      [inv.invited_email]
    );

    let activeUser;
    if (existingUserRes.rowCount > 0) {
      const existing = existingUserRes.rows[0];
      if (existing.status === 'disabled') {
        throw httpError(403, 'Account is disabled');
      }
      if (existing.status === 'active' && existing.password_hash) {
        throw httpError(409, 'Account is already active; sign in to accept invitation');
      }
      const upd = await client.query(
        `UPDATE users
         SET display_name = $2, password_hash = $3, status = 'active', updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [existing.id, cleanName, passwordHash]
      );
      activeUser = upd.rows[0];
    } else {
      const ins = await client.query(
        `INSERT INTO users (email, display_name, password_hash, is_platform_admin, status)
         VALUES ($1, $2, $3, false, 'active')
         RETURNING *`,
        [inv.invited_email, cleanName, passwordHash]
      );
      activeUser = ins.rows[0];
    }

    await client.query(
      `INSERT INTO auth_identities (user_id, provider, provider_subject, verified_email)
       VALUES ($1, 'local', $2, $3)
       ON CONFLICT (provider, provider_subject) DO NOTHING`,
      [activeUser.id, activeUser.id, activeUser.email]
    );

    await client.query(
      'UPDATE workspace_invitations SET accepted_at = now(), accepted_by = $2 WHERE id = $1',
      [inv.id, activeUser.id]
    );

    await client.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role, capabilities)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (workspace_id, user_id)
       DO UPDATE SET role = EXCLUDED.role, capabilities = EXCLUDED.capabilities, updated_at = now()`,
      [inv.workspace_id, activeUser.id, inv.role, JSON.stringify(inv.capabilities || {})]
    );

    await workspaceService.ensurePersonalWorkspace(client, activeUser);

    if (existingSessionId) {
      await client.query(
        'UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
        [existingSessionId]
      );
    }
    const createdSession = await createSessionRecord(client, config, activeUser.id);

    await recordAuthEvent(client, {
      actorUser: activeUser,
      action: 'account_setup_completed',
      targetType: 'user',
      targetId: activeUser.id,
      metadata: { source: 'workspace_invitation', workspaceId: inv.workspace_id },
    });

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('membership', $1, $2, $3, 'invitation_accepted', 'workspace_invitation', $4, $5::jsonb)`,
      [
        inv.workspace_id,
        activeUser.id,
        activeUser.display_name,
        inv.id,
        JSON.stringify({ userId: activeUser.id, role: inv.role }),
      ]
    );

    return { user: activeUser, session: createdSession };
  });

  const workspaces = await workspaceService.listUserWorkspaces(pool, user.id);
  return {
    session,
    user: formatUser(user),
    csrfToken: session.csrfSecret,
    workspaces,
  };
}

async function requestRecovery(pool, config, mailer, { email }) {
  const cleanEmail = validateEmail(email);

  const issued = await withTransaction(pool, async (client) => {
    const userRes = await client.query(
      `SELECT id, email, display_name, status
       FROM users
       WHERE lower(email) = lower($1)
       LIMIT 1`,
      [cleanEmail]
    );

    if (userRes.rowCount === 0) {
      return null;
    }

    const user = userRes.rows[0];
    if (user.status !== 'active') {
      return null;
    }

    const rawToken = randomToken(32);
    const tokenHash = sha256(rawToken);
    const expiresAt = new Date(Date.now() + RECOVERY_TOKEN_TTL_MS);

    await client.query(
      `INSERT INTO auth_recovery_tokens (user_id, token_hash, purpose, expires_at)
       VALUES ($1, $2, 'password_reset', $3)`,
      [user.id, tokenHash, expiresAt]
    );

    await recordAuthEvent(client, {
      actorUser: user,
      action: 'recovery_requested',
      targetType: 'user',
      targetId: user.id,
      metadata: {},
    });

    return {
      email: user.email,
      resetUrl: `${config.origin}/#reset/${rawToken}`,
    };
  });

  if (issued && mailer) {
    await mailer.sendRecoveryEmail({ to: issued.email, url: issued.resetUrl });
  }

  return { ok: true };
}

async function confirmRecovery(pool, { token, newPassword }) {
  if (typeof token !== 'string' || !token.trim()) {
    throw httpError(400, 'Recovery token is required');
  }
  validatePasswordPolicy(newPassword);
  const passwordHash = await hashPassword(newPassword);
  const tokenHash = sha256(token.trim());

  const resetUserId = await withTransaction(pool, async (client) => {
    const recRes = await client.query(
      `SELECT * FROM auth_recovery_tokens
       WHERE token_hash = $1 AND purpose = 'password_reset'
       FOR UPDATE`,
      [tokenHash]
    );

    if (recRes.rowCount === 0) {
      throw httpError(400, 'Invalid or expired recovery token');
    }
    const rec = recRes.rows[0];
    if (rec.used_at !== null || new Date(rec.expires_at).getTime() <= Date.now()) {
      throw httpError(400, 'Invalid or expired recovery token');
    }

    const userRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [rec.user_id]);
    if (userRes.rowCount === 0 || userRes.rows[0].status !== 'active') {
      throw httpError(400, 'Invalid or expired recovery token');
    }
    const user = userRes.rows[0];

    await client.query(
      'UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1',
      [user.id, passwordHash]
    );
    await client.query(
      `INSERT INTO auth_identities (user_id, provider, provider_subject, verified_email)
       VALUES ($1, 'local', $2, $3)
       ON CONFLICT (provider, provider_subject) DO NOTHING`,
      [user.id, user.id, user.email]
    );
    await client.query('UPDATE auth_recovery_tokens SET used_at = now() WHERE id = $1', [rec.id]);

    // Revoke all active sessions for this user
    await client.query(
      'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
      [user.id]
    );

    await recordAuthEvent(client, {
      actorUser: user,
      action: 'password_reset_completed',
      targetType: 'user',
      targetId: user.id,
      metadata: {},
    });
    return user.id;
  });

  notifyCollabRevokeUser(resetUserId, 'Password reset revoked active sessions');
  return { ok: true };
}

// --- OIDC / SSO Adapter ---

function parseJwtParts(token) {
  if (typeof token !== 'string') {
    throw httpError(401, 'Invalid ID token');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw httpError(401, 'Malformed ID token');
  }
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const signature = Buffer.from(parts[2], 'base64url');
    return {
      signingInput: `${parts[0]}.${parts[1]}`,
      header,
      claims,
      signature,
    };
  } catch {
    throw httpError(401, 'Malformed ID token');
  }
}

function verifyJwtWithJwk(parsed, jwk) {
  const { header, signingInput, signature } = parsed;
  const alg = header && header.alg;
  if (!alg || alg === 'none') {
    throw httpError(401, 'Unsupported ID token algorithm');
  }

  const algMap = {
    RS256: { digest: 'RSA-SHA256', dsaEncoding: undefined },
    RS384: { digest: 'RSA-SHA384', dsaEncoding: undefined },
    RS512: { digest: 'RSA-SHA512', dsaEncoding: undefined },
    ES256: { digest: 'sha256', dsaEncoding: 'ieee-p1363' },
    ES384: { digest: 'sha384', dsaEncoding: 'ieee-p1363' },
    EdDSA: { digest: null, dsaEncoding: undefined },
  };
  const spec = algMap[alg];
  if (!spec) {
    throw httpError(401, `Unsupported ID token algorithm: ${alg}`);
  }

  let publicKey;
  try {
    publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    throw httpError(401, 'Invalid OIDC signing key');
  }

  const ok = crypto.verify(
    spec.digest,
    Buffer.from(signingInput, 'utf8'),
    spec.dsaEncoding ? { key: publicKey, dsaEncoding: spec.dsaEncoding } : publicKey,
    signature
  );
  if (!ok) {
    throw httpError(401, 'Invalid ID token signature');
  }
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function createOidcClient({ config, fetchImpl = globalThis.fetch }) {
  let cachedDiscovery = null;
  let cachedDiscoveryAt = 0;
  let cachedJwks = null;

  function normalizeIssuer(iss) {
    return String(iss || '').replace(/\/+$/, '');
  }

  async function getDiscovery() {
    if (!config.oidc || !config.oidc.enabled) {
      throw httpError(404, 'OIDC is not enabled');
    }
    const now = Date.now();
    if (cachedDiscovery && now - cachedDiscoveryAt < 5 * 60 * 1000) {
      return cachedDiscovery;
    }
    const issuerBase = normalizeIssuer(config.oidc.issuer);
    const resp = await fetchImpl(`${issuerBase}/.well-known/openid-configuration`);
    if (!resp.ok) {
      throw httpError(502, 'Failed to fetch OIDC discovery metadata');
    }
    const doc = await resp.json();
    if (
      !doc ||
      !doc.authorization_endpoint ||
      !doc.token_endpoint ||
      !doc.jwks_uri ||
      normalizeIssuer(doc.issuer) !== issuerBase
    ) {
      throw httpError(502, 'Invalid OIDC discovery metadata');
    }
    cachedDiscovery = doc;
    cachedDiscoveryAt = now;
    return doc;
  }

  async function getJwks(jwksUri, forceRefresh = false) {
    if (!forceRefresh && cachedJwks) {
      return cachedJwks;
    }
    const resp = await fetchImpl(jwksUri);
    if (!resp.ok) {
      throw httpError(502, 'Failed to fetch OIDC JWKS');
    }
    const data = await resp.json();
    if (!data || !Array.isArray(data.keys)) {
      throw httpError(502, 'Invalid OIDC JWKS response');
    }
    cachedJwks = data.keys;
    return cachedJwks;
  }

  async function buildStart() {
    const discovery = await getDiscovery();
    const state = randomToken(24);
    const nonce = randomToken(24);
    const codeVerifier = randomToken(32);
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    const cookiePayload = Buffer.from(
      JSON.stringify({
        state,
        nonce,
        codeVerifier,
        exp: Date.now() + OIDC_STATE_TTL_MS,
      }),
      'utf8'
    ).toString('base64url');

    const stateCookieValue = signValue(cookiePayload, config.signKey);

    const authUrl = new URL(discovery.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', config.oidc.clientId);
    authUrl.searchParams.set('redirect_uri', config.oidc.redirectUri);
    authUrl.searchParams.set('scope', 'openid email profile');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    return {
      authorizeUrl: authUrl.toString(),
      stateCookieValue,
    };
  }

  async function exchangeAndVerify({ code, state, stateCookieValue }) {
    if (!code || typeof code !== 'string' || !state || typeof state !== 'string') {
      throw httpError(400, 'Missing OIDC authorization code or state');
    }
    if (!stateCookieValue || typeof stateCookieValue !== 'string') {
      throw httpError(400, 'Missing OIDC state cookie');
    }

    const verifiedB64 = verifySignedValue(stateCookieValue, config.signKey);
    if (!verifiedB64) {
      throw httpError(400, 'Invalid OIDC state signature');
    }

    let parsedState;
    try {
      parsedState = JSON.parse(Buffer.from(verifiedB64, 'base64url').toString('utf8'));
    } catch {
      throw httpError(400, 'Malformed OIDC state');
    }

    if (!parsedState || typeof parsedState.exp !== 'number' || parsedState.exp <= Date.now()) {
      throw httpError(401, 'OIDC login state expired');
    }
    if (!safeEqualStrings(state, parsedState.state)) {
      throw httpError(400, 'OIDC state mismatch');
    }

    const discovery = await getDiscovery();

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: config.oidc.redirectUri,
      client_id: config.oidc.clientId,
      client_secret: config.oidc.clientSecret,
      code_verifier: parsedState.codeVerifier,
    });

    const tokenResp = await fetchImpl(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!tokenResp.ok) {
      throw httpError(401, 'OIDC code exchange failed');
    }

    const tokenJson = await tokenResp.json();
    if (!tokenJson || typeof tokenJson.id_token !== 'string') {
      throw httpError(401, 'OIDC token response missing id_token');
    }

    const parsedJwt = parseJwtParts(tokenJson.id_token);
    let keys = await getJwks(discovery.jwks_uri, false);
    let jwk = keys.find((k) => (!parsedJwt.header.kid || k.kid === parsedJwt.header.kid));
    if (!jwk) {
      keys = await getJwks(discovery.jwks_uri, true);
      jwk = keys.find((k) => (!parsedJwt.header.kid || k.kid === parsedJwt.header.kid));
    }
    if (!jwk) {
      throw httpError(401, 'Matching OIDC signing key not found');
    }

    verifyJwtWithJwk(parsedJwt, jwk);

    const claims = parsedJwt.claims || {};
    const expectedIss = normalizeIssuer(config.oidc.issuer);
    if (normalizeIssuer(claims.iss) !== expectedIss) {
      throw httpError(401, 'OIDC ID token issuer mismatch');
    }

    const audValid =
      claims.aud === config.oidc.clientId ||
      (Array.isArray(claims.aud) &&
        claims.aud.includes(config.oidc.clientId) &&
        (!claims.azp || claims.azp === config.oidc.clientId));
    if (!audValid) {
      throw httpError(401, 'OIDC ID token audience mismatch');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp + 60 <= nowSec) {
      throw httpError(401, 'OIDC ID token expired');
    }

    if (!safeEqualStrings(claims.nonce, parsedState.nonce)) {
      throw httpError(401, 'OIDC ID token nonce mismatch');
    }

    if (typeof claims.sub !== 'string' || !claims.sub) {
      throw httpError(401, 'OIDC ID token missing sub');
    }

    let email = typeof claims.email === 'string' ? claims.email.trim() : '';
    let emailVerified = claims.email_verified;

    if (emailVerified === false) {
      throw httpError(401, 'OIDC email is not verified');
    }

    if ((!email || emailVerified !== true) && discovery.userinfo_endpoint && tokenJson.access_token) {
      const uiResp = await fetchImpl(discovery.userinfo_endpoint, {
        headers: { authorization: `Bearer ${tokenJson.access_token}` },
      });
      if (uiResp.ok) {
        const ui = await uiResp.json();
        if (ui && ui.sub === claims.sub) {
          if (!email && typeof ui.email === 'string') email = ui.email.trim();
          if (ui.email_verified !== undefined) emailVerified = ui.email_verified;
        }
      }
    }

    if (!email || emailVerified !== true) {
      throw httpError(401, 'OIDC verified email is required');
    }

    const displayName =
      (typeof claims.name === 'string' && claims.name.trim()) ||
      email.split('@')[0];

    return {
      issuer: expectedIss,
      sub: claims.sub,
      email,
      displayName,
    };
  }

  return {
    buildStart,
    exchangeAndVerify,
  };
}

async function loginWithOidcIdentity(pool, config, identity, { existingSessionId = null } = {}) {
  const provider = `oidc:${identity.issuer}`;

  const { user, session } = await withTransaction(pool, async (client) => {
    const idRes = await client.query(
      'SELECT user_id FROM auth_identities WHERE provider = $1 AND provider_subject = $2 LIMIT 1',
      [provider, identity.sub]
    );

    let targetUser = null;
    if (idRes.rowCount > 0) {
      const uRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [idRes.rows[0].user_id]);
      if (uRes.rowCount > 0) {
        targetUser = uRes.rows[0];
      }
    }

    if (!targetUser) {
      const byEmail = await client.query(
        'SELECT * FROM users WHERE lower(email) = lower($1) FOR UPDATE',
        [identity.email]
      );
      if (byEmail.rowCount > 0) {
        targetUser = byEmail.rows[0];
      }
    }

    if (targetUser) {
      if (targetUser.status === 'disabled') {
        throw httpError(403, 'Account is disabled');
      }
      if (targetUser.status !== 'active') {
        const upd = await client.query(
          `UPDATE users
           SET status = 'active',
               display_name = CASE WHEN display_name = '' THEN $2 ELSE display_name END,
               updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [targetUser.id, identity.displayName]
        );
        targetUser = upd.rows[0];
      }
    } else {
      const ins = await client.query(
        `INSERT INTO users (email, display_name, status, is_platform_admin)
         VALUES ($1, $2, 'active', false)
         RETURNING *`,
        [identity.email, identity.displayName]
      );
      targetUser = ins.rows[0];
    }

    await client.query(
      `INSERT INTO auth_identities (user_id, provider, provider_subject, verified_email)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (provider, provider_subject)
       DO UPDATE SET verified_email = EXCLUDED.verified_email`,
      [targetUser.id, provider, identity.sub, identity.email]
    );

    await workspaceService.ensurePersonalWorkspace(client, targetUser);

    if (existingSessionId) {
      await client.query(
        'UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
        [existingSessionId]
      );
    }
    const createdSession = await createSessionRecord(client, config, targetUser.id);

    await recordAuthEvent(client, {
      actorUser: targetUser,
      action: 'oidc_login_success',
      targetType: 'user',
      targetId: targetUser.id,
      metadata: { provider },
    });

    return { user: targetUser, session: createdSession };
  });

  const workspaces = await workspaceService.listUserWorkspaces(pool, user.id);
  return {
    session,
    user: formatUser(user),
    csrfToken: session.csrfSecret,
    workspaces,
  };
}

// --- Platform Admin User Management ---

async function adminListUsers(pool) {
  const usersRes = await pool.query(
    `SELECT id, email, display_name, is_platform_admin, is_structure_staff, status, created_at, updated_at
     FROM users
     ORDER BY created_at ASC`
  );

  const memRes = await pool.query(
    `SELECT wm.user_id, wm.workspace_id, wm.role, w.name AS workspace_name, w.kind AS workspace_kind
     FROM workspace_memberships wm
     JOIN workspaces w ON w.id = wm.workspace_id
     ORDER BY w.kind ASC, w.name ASC`
  );

  const membershipsByUser = new Map();
  for (const row of memRes.rows) {
    if (!membershipsByUser.has(row.user_id)) {
      membershipsByUser.set(row.user_id, []);
    }
    membershipsByUser.get(row.user_id).push({
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
      workspaceKind: row.workspace_kind,
      role: row.role,
    });
  }

  return usersRes.rows.map((u) => ({
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    isPlatformAdmin: Boolean(u.is_platform_admin),
    isStructureStaff: Boolean(u.is_structure_staff),
    status: u.status,
    createdAt: u.created_at,
    updatedAt: u.updated_at,
    workspaces: membershipsByUser.get(u.id) || [],
  }));
}

async function adminCreateUser(
  pool,
  config,
  mailer,
  { actorUser, email, displayName, isPlatformAdmin = false, workspaceId = null, role = 'editor' }
) {
  const cleanEmail = validateEmail(email);
  const cleanName = validateDisplayName(displayName);
  if (typeof isPlatformAdmin !== 'boolean') {
    throw httpError(400, 'isPlatformAdmin must be a boolean');
  }
  if (workspaceId !== null && workspaceId !== undefined && !isUuid(workspaceId)) {
    throw httpError(400, 'Invalid workspaceId');
  }
  if (workspaceId) {
    validateRole(role);
  }

  const created = await withTransaction(pool, async (client) => {
    const existing = await client.query(
      'SELECT id FROM users WHERE lower(email) = lower($1) LIMIT 1',
      [cleanEmail]
    );
    if (existing.rowCount > 0) {
      throw httpError(409, 'A user with this email already exists');
    }

    if (workspaceId) {
      const wsRes = await client.query('SELECT id, kind FROM workspaces WHERE id = $1', [workspaceId]);
      if (wsRes.rowCount === 0) {
        throw httpError(404, 'Workspace not found');
      }
      if (wsRes.rows[0].kind !== 'team') {
        throw httpError(400, 'Initial workspace must be a team workspace');
      }
    }

    const userRes = await client.query(
      `INSERT INTO users (email, display_name, is_platform_admin, status)
       VALUES ($1, $2, $3, 'invited')
       RETURNING id, email, display_name, is_platform_admin, status, created_at, updated_at`,
      [cleanEmail, cleanName, isPlatformAdmin]
    );
    const user = userRes.rows[0];

    await workspaceService.ensurePersonalWorkspace(client, user);

    if (workspaceId) {
      await client.query(
        `INSERT INTO workspace_memberships (workspace_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (workspace_id, user_id) DO NOTHING`,
        [workspaceId, user.id, role]
      );
      await client.query(
        `INSERT INTO editorial_events (
           event_category, workspace_id, actor_user_id, actor_label, action,
           target_type, target_id, metadata
         ) VALUES ('membership', $1, $2, $3, 'member_added_on_invite', 'user', $4, $5::jsonb)`,
        [
          workspaceId,
          actorUser.id,
          actorUser.displayName || actorUser.email,
          user.id,
          JSON.stringify({ role }),
        ]
      );
    }

    const rawToken = randomToken(32);
    const tokenHash = sha256(rawToken);
    const expiresAt = new Date(Date.now() + SETUP_TOKEN_TTL_MS);

    await client.query(
      `INSERT INTO auth_recovery_tokens (user_id, token_hash, purpose, expires_at)
       VALUES ($1, $2, 'account_setup', $3)`,
      [user.id, tokenHash, expiresAt]
    );

    await recordAuthEvent(client, {
      actorUser,
      action: 'user_invited',
      targetType: 'user',
      targetId: user.id,
      metadata: {
        email: user.email.toLowerCase(),
        isPlatformAdmin: Boolean(user.is_platform_admin),
        workspaceId: workspaceId || null,
      },
    });

    const hashFragment = `#setup/${rawToken}`;
    const setupUrl = `${config.origin}/${hashFragment}`;

    return {
      user: {
        id: user.id,
        email: user.email,
        displayName: user.display_name,
        isPlatformAdmin: Boolean(user.is_platform_admin),
        status: user.status,
        createdAt: user.created_at,
        updatedAt: user.updated_at,
      },
      setupUrl,
      hashFragment,
    };
  });

  if (mailer) {
    await mailer.sendSetupEmail({
      to: created.user.email,
      displayName: created.user.displayName,
      url: created.setupUrl,
    });
  }

  return created;
}

async function adminUpdateUser(pool, { actorUser, targetUserId, status, isPlatformAdmin, isStructureStaff }) {
  if (!isUuid(targetUserId)) {
    throw httpError(404, 'User not found');
  }
  if (status !== undefined && status !== 'active' && status !== 'disabled') {
    throw httpError(400, "Status must be 'active' or 'disabled'");
  }
  if (isPlatformAdmin !== undefined && typeof isPlatformAdmin !== 'boolean') {
    throw httpError(400, 'isPlatformAdmin must be a boolean');
  }
  if (isStructureStaff !== undefined && typeof isStructureStaff !== 'boolean') {
    throw httpError(400, 'isStructureStaff must be a boolean');
  }
  if (status === undefined && isPlatformAdmin === undefined && isStructureStaff === undefined) {
    throw httpError(400, 'No updates specified');
  }

  const updatedUser = await withTransaction(pool, async (client) => {
    const targetRes = await client.query('SELECT * FROM users WHERE id = $1 FOR NO KEY UPDATE', [targetUserId]);
    if (targetRes.rowCount === 0) {
      throw httpError(404, 'User not found');
    }
    const target = targetRes.rows[0];

    const nextStatus = status !== undefined ? status : target.status;
    const nextStaff = isStructureStaff ?? target.is_structure_staff;
    const nextAdmin = isPlatformAdmin !== undefined ? isPlatformAdmin : Boolean(target.is_platform_admin);

    if (
      target.is_platform_admin &&
      target.status === 'active' &&
      (!nextAdmin || nextStatus !== 'active')
    ) {
      const adminsRes = await client.query(
        `SELECT id FROM users
         WHERE is_platform_admin = true AND status = 'active'
         FOR NO KEY UPDATE`
      );
      if (adminsRes.rows.length <= 1) {
        throw httpError(409, 'Cannot disable or demote the last active platform administrator');
      }
    }

    if (nextStatus === 'disabled') {
      const ownedWorkspaces = await client.query(
        `SELECT w.id
         FROM workspaces w
         JOIN workspace_memberships wm ON wm.workspace_id = w.id
         WHERE wm.user_id = $1
           AND wm.role = 'owner'
           AND w.kind = 'team'
         ORDER BY w.id
         FOR UPDATE OF w`,
        [targetUserId]
      );
      if (ownedWorkspaces.rowCount > 0) {
        const ownedWorkspaceIds = ownedWorkspaces.rows.map((r) => r.id);
        const lackingActiveOwner = await client.query(
          `SELECT w.id
           FROM workspaces w
           WHERE w.id = ANY($1::uuid[])
             AND NOT EXISTS (
               SELECT 1
               FROM workspace_memberships wm2
               JOIN users u ON u.id = wm2.user_id
               WHERE wm2.workspace_id = w.id
                 AND wm2.role = 'owner'
                 AND wm2.user_id <> $2
                 AND u.status = 'active'
             )
           LIMIT 1`,
          [ownedWorkspaceIds, targetUserId]
        );
        if (lackingActiveOwner.rowCount > 0) {
          throw httpError(409, 'Transfer workspace ownership before disabling last active owner');
        }
      }

      await client.query(
        'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [targetUserId]
      );
    }

    const upd = await client.query(
      `UPDATE users
       SET status = $2, is_platform_admin = $3, is_structure_staff = $4, updated_at = now()
       WHERE id = $1
       RETURNING id, email, display_name, is_platform_admin, is_structure_staff, status, created_at, updated_at`,
      [targetUserId, nextStatus, nextAdmin, nextStaff]
    );
    const updated = upd.rows[0];

    await recordAuthEvent(client, {
      actorUser,
      action: 'admin_user_updated',
      targetType: 'user',
      targetId: targetUserId,
      metadata: {
        previousStatus: target.status,
        status: nextStatus,
        previousIsPlatformAdmin: Boolean(target.is_platform_admin),
        isPlatformAdmin: nextAdmin,
        previousIsStructureStaff: target.is_structure_staff,
        isStructureStaff: nextStaff,
      },
    });

    return {
      id: updated.id,
      email: updated.email,
      displayName: updated.display_name,
      isPlatformAdmin: Boolean(updated.is_platform_admin),
      isStructureStaff: updated.is_structure_staff,
      status: updated.status,
      createdAt: updated.created_at,
      updatedAt: updated.updated_at,
    };
  });

  if (updatedUser.status !== 'active') {
    notifyCollabRevokeUser(targetUserId, 'User account disabled');
  }
  return updatedUser;
}

async function adminIssueRecovery(pool, config, mailer, { actorUser, targetUserId }) {
  if (!isUuid(targetUserId)) {
    throw httpError(404, 'User not found');
  }

  const issued = await withTransaction(pool, async (client) => {
    const userRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [targetUserId]);
    if (userRes.rowCount === 0) {
      throw httpError(404, 'User not found');
    }
    const user = userRes.rows[0];
    if (user.status === 'disabled') {
      throw httpError(409, 'Cannot issue recovery for a disabled user');
    }

    const purpose = user.status === 'active' ? 'password_reset' : 'account_setup';
    const ttlMs = purpose === 'password_reset' ? RECOVERY_TOKEN_TTL_MS : SETUP_TOKEN_TTL_MS;
    const rawToken = randomToken(32);
    const tokenHash = sha256(rawToken);
    const expiresAt = new Date(Date.now() + ttlMs);

    await client.query(
      `INSERT INTO auth_recovery_tokens (user_id, token_hash, purpose, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [user.id, tokenHash, purpose, expiresAt]
    );

    await recordAuthEvent(client, {
      actorUser,
      action: 'admin_recovery_issued',
      targetType: 'user',
      targetId: user.id,
      metadata: { purpose },
    });

    const hashFragment = purpose === 'password_reset' ? `#reset/${rawToken}` : `#setup/${rawToken}`;
    const resetUrl = `${config.origin}/${hashFragment}`;
    return {
      email: user.email,
      displayName: user.display_name,
      purpose,
      resetUrl,
      hashFragment,
      expiresAt,
    };
  });

  if (mailer) {
    if (issued.purpose === 'password_reset') {
      await mailer.sendRecoveryEmail({ to: issued.email, url: issued.resetUrl });
    } else {
      await mailer.sendSetupEmail({
        to: issued.email,
        displayName: issued.displayName,
        url: issued.resetUrl,
      });
    }
  }

  return {
    purpose: issued.purpose,
    resetUrl: issued.resetUrl,
    hashFragment: issued.hashFragment,
    expiresAt: issued.expiresAt,
  };
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  validatePasswordPolicy,
  validateDisplayName,
  getSessionInfo,
  loginLocal,
  logoutSession,
  setupAccount,
  requestRecovery,
  confirmRecovery,
  createOidcClient,
  loginWithOidcIdentity,
  adminListUsers,
  adminCreateUser,
  adminUpdateUser,
  adminIssueRecovery,
};
