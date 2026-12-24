'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const importService = require('../services/import-service');

function createRouter({
  pool: injectedPool,
  workspaceService = defaultWorkspaceService,
  authMiddleware = defaultAuth,
} = {}) {
  const router = express.Router();
  const { requireAuth, requireCsrf } = authMiddleware;
  const getPool = (req) => injectedPool || req.app?.locals?.pool;

  router.post('/preview', requireAuth, requireCsrf, defaultAuth.requireStructureStaff, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({ error: 'Request body must be a JSON object' });
      }
      if (body.payload === undefined) {
        return res.status(400).json({ error: 'payload is required' });
      }
      const result = await importService.previewImport({
        pool,
        userId: req.user.id,
        payload: body.payload,
        originLabel: body.originLabel ?? null,
      });
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/commit', requireAuth, requireCsrf, defaultAuth.requireStructureStaff, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await importService.commitImport({
        pool,
        workspaceService,
        user: req.user,
        body: req.body,
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createRouter,
};
