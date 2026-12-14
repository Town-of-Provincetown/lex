'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const enactedAmendmentService = require('../services/enacted-amendment-service');

function createRouter({
  pool: injectedPool,
  workspaceService = defaultWorkspaceService,
  authMiddleware = defaultAuth,
} = {}) {
  const router = express.Router();
  const { requireAuth, requireCsrf } = authMiddleware;
  const getPool = (req) => injectedPool || req.app?.locals?.pool;

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await enactedAmendmentService.listEnactedAmendments({
        pool,
        workspaceService,
        userId: req.user.id,
        workspaceId: req.query.workspaceId || null,
        collectionCode: req.query.collectionCode || null,
        status: req.query.status || null,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await enactedAmendmentService.intakeEnactedAmendment({
        pool,
        workspaceService,
        user: req.user,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await enactedAmendmentService.getEnactedAmendment({
        pool,
        workspaceService,
        userId: req.user.id,
        enactedAmendmentId: req.params.id,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/reconcile', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await enactedAmendmentService.reconcileEnactedAmendment({
        pool,
        workspaceService,
        user: req.user,
        enactedAmendmentId: req.params.id,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/certify', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await enactedAmendmentService.certifyEnactedAmendment({
        pool,
        workspaceService,
        user: req.user,
        enactedAmendmentId: req.params.id,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = {
  createRouter,
};
