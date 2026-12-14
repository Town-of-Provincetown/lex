'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const amendmentService = require('../services/amendment-service');

function createRouter({
  pool: injectedPool,
  workspaceService = defaultWorkspaceService,
  authMiddleware = defaultAuth,
} = {}) {
  const router = express.Router();
  const { requireAuth, requireCsrf } = authMiddleware;
  const getPool = (req) => injectedPool || req.app?.locals?.pool;
  const getHub = (req) => req.app?.locals?.collabHub || null;

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.listDrafts({
        pool,
        workspaceService,
        userId: req.user.id,
        workspaceId: req.query.workspaceId,
        baselineEditionId: req.query.baselineEditionId || null,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.createDraft({
        pool,
        workspaceService,
        user: req.user,
        body: req.body,
        collabHub: getHub(req),
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  // Must be registered BEFORE '/:draftId' so 'compare' never matches ':draftId'
  router.get('/compare', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.compareDrafts({
        pool,
        workspaceService,
        userId: req.user.id,
        query: req.query,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:draftId', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.getDraft({
        pool,
        workspaceService,
        userId: req.user.id,
        draftId: req.params.draftId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/revisions', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.commitRevision({
        pool,
        workspaceService,
        user: req.user,
        draftId: req.params.draftId,
        body: req.body,
        collabHub: getHub(req),
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:draftId/revisions', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.listRevisions({
        pool,
        workspaceService,
        userId: req.user.id,
        draftId: req.params.draftId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:draftId/revisions/:revId', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.getRevision({
        pool,
        workspaceService,
        userId: req.user.id,
        draftId: req.params.draftId,
        revId: req.params.revId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/fork', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.forkDraft({
        pool,
        workspaceService,
        user: req.user,
        draftId: req.params.draftId,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/restore', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.restoreDraft({
        pool,
        workspaceService,
        user: req.user,
        draftId: req.params.draftId,
        body: req.body,
        collabHub: getHub(req),
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/checkpoint', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.checkpointDraft({
        pool,
        workspaceService,
        user: req.user,
        draftId: req.params.draftId,
        body: req.body,
        collabHub: getHub(req),
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:draftId/ops', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.listOps({
        pool,
        workspaceService,
        userId: req.user.id,
        draftId: req.params.draftId,
        afterSeq: req.query.afterSeq,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/ops', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await amendmentService.appendOps({
        pool,
        workspaceService,
        user: req.user,
        draftId: req.params.draftId,
        body: req.body,
        collabHub: getHub(req),
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      if (err && err.code === 'RESYNC_REQUIRED') {
        return res.status(409).json({
          error: err.message,
          code: 'RESYNC_REQUIRED',
          ...(err.extra || {}),
        });
      }
      next(err);
    }
  });

  return router;
}

module.exports = {
  createRouter,
};
