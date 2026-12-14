'use strict';

const express = require('express');
const {
  OIDC_STATE_COOKIE_NAME,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  requireSameOrigin,
  requireCsrf,
} = require('../middleware/auth');
const { createAuthRateLimitMiddleware } = require('../middleware/rate-limit');
const { createMailer } = require('../services/mailer');
const authService = require('../services/auth-service');

function createRouter(deps = {}) {
  const router = express.Router();

  const getDeps = (req) => ({
    pool: deps.pool || (req.app && req.app.locals && req.app.locals.pool),
    config: deps.config || (req.app && req.app.locals && req.app.locals.config),
    logger: deps.logger || (req.app && req.app.locals && req.app.locals.logger),
  });

  const rateLimitOpts = deps.rateLimit || {};
  const loginLimiter = createAuthRateLimitMiddleware({
    keyPrefix: 'login',
    windowMs: rateLimitOpts.windowMs ?? 15 * 60 * 1000,
    maxPerIp: rateLimitOpts.maxPerIp ?? 25,
    maxPerEmail: rateLimitOpts.maxPerEmail ?? 8,
  });
  const recoveryLimiter = createAuthRateLimitMiddleware({
    keyPrefix: 'recovery',
    windowMs: rateLimitOpts.windowMs ?? 15 * 60 * 1000,
    maxPerIp: rateLimitOpts.maxPerIp ?? 25,
    maxPerEmail: rateLimitOpts.maxPerEmail ?? 8,
  });
  const setupLimiter = createAuthRateLimitMiddleware({
    keyPrefix: 'setup',
    windowMs: rateLimitOpts.windowMs ?? 15 * 60 * 1000,
    maxPerIp: rateLimitOpts.maxPerIp ?? 25,
    maxPerEmail: rateLimitOpts.maxPerEmail ?? 8,
  });

  let oidcClientCache = null;
  function getOidcClient(config) {
    if (deps.oidcClient) return deps.oidcClient;
    if (!oidcClientCache) {
      oidcClientCache = authService.createOidcClient({
        config,
        fetchImpl: deps.oidcFetch || globalThis.fetch,
      });
    }
    return oidcClientCache;
  }

  router.get('/session', async (req, res, next) => {
    try {
      const { pool, config } = getDeps(req);
      const info = await authService.getSessionInfo(pool, config, req);
      res.status(200).json(info);
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', requireSameOrigin, loginLimiter, async (req, res, next) => {
    try {
      const { pool, config } = getDeps(req);
      const { email, password } = req.body || {};
      const result = await authService.loginLocal(pool, config, {
        email,
        password,
        existingSessionId: req.session ? req.session.id : null,
      });
      setSessionCookie(res, result.session.signedToken, result.session.expiresAt, config);
      res.status(200).json({
        user: result.user,
        csrfToken: result.csrfToken,
        workspaces: result.workspaces,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const { pool, config } = getDeps(req);
      await authService.logoutSession(pool, {
        sessionId: req.session.id,
        user: req.user,
      });
      clearSessionCookie(res, config);
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/setup', requireSameOrigin, setupLimiter, async (req, res, next) => {
    try {
      const { pool, config } = getDeps(req);
      const { token, displayName, password } = req.body || {};
      const result = await authService.setupAccount(pool, config, {
        token,
        displayName,
        password,
        existingSessionId: req.session ? req.session.id : null,
      });
      setSessionCookie(res, result.session.signedToken, result.session.expiresAt, config);
      res.status(200).json({
        user: result.user,
        csrfToken: result.csrfToken,
        workspaces: result.workspaces,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/recovery/request', requireSameOrigin, recoveryLimiter, async (req, res, next) => {
    try {
      const { pool, config, logger } = getDeps(req);
      const mailer = deps.mailer || createMailer(config, logger);
      const { email } = req.body || {};
      const result = await authService.requestRecovery(pool, config, mailer, { email });
      res.status(202).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/recovery/confirm', requireSameOrigin, recoveryLimiter, async (req, res, next) => {
    try {
      const { pool, config } = getDeps(req);
      const { token, newPassword } = req.body || {};
      const result = await authService.confirmRecovery(pool, { token, newPassword });
      clearSessionCookie(res, config);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/oidc/start', async (req, res, next) => {
    try {
      const { config } = getDeps(req);
      if (!config || !config.oidc || !config.oidc.enabled) {
        return res.status(404).json({ error: 'OIDC is not enabled' });
      }
      const oidcClient = getOidcClient(config);
      const { authorizeUrl, stateCookieValue } = await oidcClient.buildStart();
      res.cookie(OIDC_STATE_COOKIE_NAME, stateCookieValue, {
        httpOnly: true,
        path: '/',
        sameSite: 'lax',
        secure: Boolean(config.secureCookie),
        maxAge: 10 * 60 * 1000,
      });
      return res.redirect(302, authorizeUrl);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/oidc/callback', async (req, res, next) => {
    const { pool, config } = getDeps(req);
    try {
      if (!config || !config.oidc || !config.oidc.enabled) {
        return res.status(404).json({ error: 'OIDC is not enabled' });
      }
      res.clearCookie(OIDC_STATE_COOKIE_NAME, {
        httpOnly: true,
        path: '/',
        sameSite: 'lax',
        secure: Boolean(config.secureCookie),
      });

      if (req.query && req.query.error) {
        return res.status(401).json({ error: 'OIDC authentication failed' });
      }

      const oidcClient = getOidcClient(config);
      const identity = await oidcClient.exchangeAndVerify({
        code: req.query && req.query.code,
        state: req.query && req.query.state,
        stateCookieValue: req.cookies && req.cookies[OIDC_STATE_COOKIE_NAME],
      });

      const result = await authService.loginWithOidcIdentity(pool, config, identity, {
        existingSessionId: req.session ? req.session.id : null,
      });

      setSessionCookie(res, result.session.signedToken, result.session.expiresAt, config);
      return res.redirect(302, '/');
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createRouter,
};
