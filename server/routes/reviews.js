'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const reviewService = require('../services/review-service');

function createRouter({
  pool: injectedPool,
  workspaceService = defaultWorkspaceService,
  authMiddleware = defaultAuth,
} = {}) {
  const router = express.Router();
  const { requireAuth, requireCsrf } = authMiddleware;
  const getPool = (req) => injectedPool || req.app?.locals?.pool;
  const getHub = (req) => req.app?.locals?.collabHub || null;

  router.get('/:draftId/review-items', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await reviewService.getReviewItems(pool, {
        workspaceService,
        userId: req.user.id,
        draftId: req.params.draftId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/review-cursor', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const payload = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await reviewService.updateReviewCursor(pool, {
        workspaceService,
        userId: req.user.id,
        draftId: req.params.draftId,
        revisionId: payload.revisionId || null,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/threads', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await reviewService.createThread({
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

  router.post('/:draftId/threads/:threadId/comments', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await reviewService.addComment({
        pool,
        workspaceService,
        user: req.user,
        draftId: req.params.draftId,
        threadId: req.params.threadId,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/threads/:threadId/resolve', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await reviewService.resolveThread({
        pool,
        workspaceService,
        user: req.user,
        draftId: req.params.draftId,
        threadId: req.params.threadId,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/threads/:threadId/reopen', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await reviewService.reopenThread({
        pool,
        workspaceService,
        user: req.user,
        draftId: req.params.draftId,
        threadId: req.params.threadId,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/suggestions', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await reviewService.createSuggestion({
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

  router.post('/:draftId/suggestions/:sugId/decision', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await reviewService.decideSuggestion({
        pool,
        workspaceService,
        user: req.user,
        draftId: req.params.draftId,
        sugId: req.params.sugId,
        body: req.body,
        collabHub: getHub(req),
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
