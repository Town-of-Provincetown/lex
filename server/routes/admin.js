'use strict';

const express = require('express');
const {
  requireAuth,
  requireCsrf,
  requirePlatformAdmin,
} = require('../middleware/auth');
const { createMailer } = require('../services/mailer');
const authService = require('../services/auth-service');

function createRouter(deps = {}) {
  const router = express.Router();

  const getDeps = (req) => ({
    pool: deps.pool || (req.app && req.app.locals && req.app.locals.pool),
    config: deps.config || (req.app && req.app.locals && req.app.locals.config),
    logger: deps.logger || (req.app && req.app.locals && req.app.locals.logger),
  });

  router.use(requireAuth, requirePlatformAdmin);

  router.get('/users', async (req, res, next) => {
    try {
      const { pool } = getDeps(req);
      const users = await authService.adminListUsers(pool);
      res.status(200).json({ users });
    } catch (err) {
      next(err);
    }
  });

  router.post('/users', requireCsrf, async (req, res, next) => {
    try {
      const { pool, config, logger } = getDeps(req);
      const mailer = deps.mailer || createMailer(config, logger);
      const { email, displayName, isPlatformAdmin, workspaceId, role } = req.body || {};
      const result = await authService.adminCreateUser(pool, config, mailer, {
        actorUser: req.user,
        email,
        displayName,
        isPlatformAdmin: isPlatformAdmin !== undefined ? isPlatformAdmin : false,
        workspaceId: workspaceId || null,
        role: role || 'editor',
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/users/:id', requireCsrf, async (req, res, next) => {
    try {
      const { pool } = getDeps(req);
      const { status, isPlatformAdmin, isStructureStaff } = req.body || {};
      const user = await authService.adminUpdateUser(pool, {
        actorUser: req.user,
        targetUserId: req.params.id,
        status,
        isPlatformAdmin,
        isStructureStaff,
      });
      res.status(200).json({ user });
    } catch (err) {
      next(err);
    }
  });

  router.post('/users/:id/recovery', requireCsrf, async (req, res, next) => {
    try {
      const { pool, config, logger } = getDeps(req);
      const mailer = deps.mailer || createMailer(config, logger);
      const result = await authService.adminIssueRecovery(pool, config, mailer, {
        actorUser: req.user,
        targetUserId: req.params.id,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = {
  createRouter,
};
