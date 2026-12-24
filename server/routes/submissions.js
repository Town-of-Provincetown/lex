'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const submissionService = require('../services/submission-service');

function createRouter({
  pool: injectedPool,
  config: injectedConfig,
  workspaceService = defaultWorkspaceService,
  authMiddleware = defaultAuth,
} = {}) {
  const router = express.Router();
  const { requireAuth, requireCsrf } = authMiddleware;
  const getPool = (req) => injectedPool || req.app?.locals?.pool;
  const getConfig = (req) => injectedConfig || req.app?.locals?.config;

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const submissions = await submissionService.listSubmissions({
        pool,
        workspaceService,
        userId: req.user.id,
        workspaceId: req.query.workspaceId || null,
        collectionCode: req.query.collectionCode || null,
        status: req.query.status || null,
      });
      res.status(200).json({ submissions });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', requireAuth, requireCsrf, defaultAuth.requireStructureStaff, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const config = getConfig(req);
      const result = await submissionService.submitForReview({
        pool,
        config,
        workspaceService,
        user: req.user,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/reverse', requireAuth, requireCsrf, defaultAuth.requireStructureStaff, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const config = getConfig(req);
      const result = await submissionService.submitReversal({
        pool,
        config,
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
      const result = await submissionService.getSubmission({
        pool,
        workspaceService,
        userId: req.user.id,
        submissionId: req.params.id,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/return', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await submissionService.returnSubmission({
        pool,
        workspaceService,
        user: req.user,
        submissionId: req.params.id,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/approve', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await submissionService.approveSubmission({
        pool,
        workspaceService,
        user: req.user,
        submissionId: req.params.id,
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
