'use strict';

const crypto = require('node:crypto');
const { sha256, verifySignedValue } = require('../lib/crypto');
const workspaceService = require('../services/workspace-service');

const SESSION_COOKIE_NAME = 'lex_session';
const OIDC_STATE_COOKIE_NAME = 'lex_oidc_state';
const SLIDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RENEW_THRESHOLD_MS = 6 * 24 * 60 * 60 * 1000;
const ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function setSessionCookie(res, signedToken, expiresAt, config) {
  const expDate = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  const maxAge = Math.max(0, expDate.getTime() - Date.now());
  res.cookie(SESSION_COOKIE_NAME, signedToken, {
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure: Boolean(config && config.secureCookie),
    expires: expDate,
    maxAge,
  });
}

function clearSessionCookie(res, config) {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure: Boolean(config && config.secureCookie),
  });
}

function extractRequestOrigin(req) {
  const originHeader = req.get('origin');
  if (originHeader !== undefined) {
    if (!originHeader || originHeader === 'null') return null;
    try {
      return new URL(originHeader).origin;
    } catch {
      return null;
    }
  }
  const refererHeader = req.get('referer');
  if (refererHeader !== undefined) {
    if (!refererHeader) return null;
    try {
      return new URL(refererHeader).origin;
    } catch {
      return null;
    }
  }
  return undefined;
}

async function attachSession(req, res, next) {
  req.user = null;
  req.session = null;

  try {
    const cookieVal = req.cookies && req.cookies[SESSION_COOKIE_NAME];
    if (!cookieVal || typeof cookieVal !== 'string') {
      return next();
    }

    const { pool, config } = (req.app && req.app.locals) || {};
    if (!config || !config.signKey) {
      return next();
    }

    // Verify HMAC signature strictly before querying PostgreSQL
    const rawToken = verifySignedValue(cookieVal, config.signKey);
    if (!rawToken) {
      clearSessionCookie(res, config);
      return next();
    }

    if (!pool) {
      return next();
    }

    const tokenHash = sha256(rawToken);
    const result = await pool.query(
      `SELECT
         s.id AS session_id,
         s.user_id,
         s.csrf_secret,
         s.expires_at,
         s.absolute_expires_at,
         s.revoked_at,
         u.email,
         u.display_name,
         u.is_platform_admin,
         u.is_structure_staff,
         u.status AS user_status
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1
       LIMIT 1`,
      [tokenHash]
    );

    if (result.rowCount === 0) {
      clearSessionCookie(res, config);
      return next();
    }

    const row = result.rows[0];
    const nowMs = Date.now();
    let expiresAt = new Date(row.expires_at);
    const absoluteExpiresAt = new Date(row.absolute_expires_at);

    if (
      row.revoked_at !== null ||
      expiresAt.getTime() <= nowMs ||
      absoluteExpiresAt.getTime() <= nowMs ||
      row.user_status !== 'active'
    ) {
      clearSessionCookie(res, config);
      return next();
    }

    if (expiresAt.getTime() - nowMs < RENEW_THRESHOLD_MS) {
      const upd = await pool.query(
        `UPDATE sessions
         SET expires_at = LEAST(now() + interval '7 days', absolute_expires_at),
             last_seen_at = now()
         WHERE id = $1
           AND revoked_at IS NULL
           AND expires_at > now()
           AND absolute_expires_at > now()
         RETURNING expires_at`,
        [row.session_id]
      );
      if (upd.rowCount === 0) {
        clearSessionCookie(res, config);
        return next();
      }
      expiresAt = new Date(upd.rows[0].expires_at);
      setSessionCookie(res, cookieVal, expiresAt, config);
    }

    req.user = {
      id: row.user_id,
      email: row.email,
      displayName: row.display_name,
      isPlatformAdmin: Boolean(row.is_platform_admin),
      isStructureStaff: Boolean(row.is_structure_staff),
    };
    req.session = {
      id: row.session_id,
      csrfSecret: row.csrf_secret,
      expiresAt: expiresAt.toISOString(),
      absoluteExpiresAt: absoluteExpiresAt.toISOString(),
    };

    return next();
  } catch (err) {
    return next(err);
  }
}

function requireStructureStaff(req, res, next) {
  if (!req.user?.isPlatformAdmin && !req.user?.isStructureStaff) {
    return res.status(403).json({ error: 'Structure requires staff access' });
  }
  return next();
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  return next();
}

function requireSameOrigin(req, res, next) {
  const config = req.app && req.app.locals && req.app.locals.config;
  const expectedOrigin = config && config.origin;
  const reqOrigin = extractRequestOrigin(req);

  if (!reqOrigin || !expectedOrigin || reqOrigin !== expectedOrigin) {
    return res.status(403).json({ error: 'Invalid request origin' });
  }
  return next();
}

function requireCsrf(req, res, next) {
  if (!req.user || !req.session || !req.session.csrfSecret) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const config = req.app && req.app.locals && req.app.locals.config;
  const expectedOrigin = config && config.origin;
  const reqOrigin = extractRequestOrigin(req);

  if (reqOrigin === null) {
    return res.status(403).json({ error: 'Invalid request origin' });
  }
  if (reqOrigin !== undefined) {
    if (!expectedOrigin || reqOrigin !== expectedOrigin) {
      return res.status(403).json({ error: 'Invalid request origin' });
    }
  } else if (config && config.isProd) {
    return res.status(403).json({ error: 'Origin header required' });
  }

  const token = req.get('x-csrf-token');
  if (typeof token !== 'string' || !token) {
    return res.status(403).json({ error: 'Invalid CSRF token' });
  }

  const providedBuf = Buffer.from(token, 'utf8');
  const expectedBuf = Buffer.from(req.session.csrfSecret, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return res.status(403).json({ error: 'Invalid CSRF token' });
  }

  return next();
}

function requireWorkspaceCapability(workspaceIdParam, capability) {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const workspaceId = req.params && req.params[workspaceIdParam];
      const pool = req.app && req.app.locals && req.app.locals.pool;
      const membership = await workspaceService.getMembership(workspaceId, req.user.id, { pool });
      if (!membership || (capability && !workspaceService.hasCapability(membership, capability))) {
        return res.status(403).json({ error: 'Access denied' });
      }
      req.workspaceMembership = membership;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

function requirePlatformAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (!req.user.isPlatformAdmin) {
    return res.status(403).json({ error: 'Platform administrator access required' });
  }
  return next();
}

module.exports = {
  SESSION_COOKIE_NAME,
  OIDC_STATE_COOKIE_NAME,
  SLIDING_TTL_MS,
  RENEW_THRESHOLD_MS,
  ABSOLUTE_TTL_MS,
  setSessionCookie,
  clearSessionCookie,
  extractRequestOrigin,
  attachSession,
  requireAuth,
  requireStructureStaff,
  requireSameOrigin,
  requireCsrf,
  requireWorkspaceCapability,
  requirePlatformAdmin,
};
