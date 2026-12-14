'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const baselineService = require('../services/baseline-service');

function createRouter({
  pool: injectedPool,
  workspaceService = defaultWorkspaceService,
  authMiddleware = defaultAuth,
  extractor,
  fetchImpl,
  dnsLookup,
  allowedHosts,
} = {}) {
  const router = express.Router();
  const { requireAuth, requireCsrf } = authMiddleware;
  const getPool = (req) => injectedPool || req.app?.locals?.pool;

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await baselineService.listBaselines({
        pool,
        workspaceService,
        userId: req.user.id,
        workspaceId: req.query.workspaceId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/import', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await baselineService.importBaseline({
        pool,
        workspaceService,
        user: req.user,
        body: req.body,
        extractor,
        fetchImpl,
        dnsLookup,
        allowedHosts,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:editionId', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await baselineService.getBaseline({
        pool,
        workspaceService,
        userId: req.user.id,
        editionId: req.params.editionId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:editionId/pdf', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await baselineService.getBaselinePdf({
        pool,
        workspaceService,
        userId: req.user.id,
        editionId: req.params.editionId,
      });
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', `inline; filename="${result.filename}"`);
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Cache-Control', 'no-store, private');
      res.status(200).send(result.pdfBytes);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:editionId/corrections', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await baselineService.recordCorrection({
        pool,
        workspaceService,
        user: req.user,
        editionId: req.params.editionId,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:editionId/confirm', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await baselineService.confirmBaseline({
        pool,
        workspaceService,
        user: req.user,
        editionId: req.params.editionId,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:editionId/diff/:otherEditionId', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await baselineService.diffBaselines({
        pool,
        workspaceService,
        userId: req.user.id,
        editionId: req.params.editionId,
        otherEditionId: req.params.otherEditionId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = {
  createRouter,
};
