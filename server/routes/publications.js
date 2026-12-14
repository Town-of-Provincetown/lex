'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const publicationService = require('../services/publication-service');

function resolveRequestOrigin(req) {
  const host = typeof req.get === 'function' ? req.get('host') : null;
  if (!host) return null;
  const proto = req.protocol || 'http';
  return `${proto}://${host}`;
}

function createRouter({
  pool: injectedPool,
  config: injectedConfig,
  workspaceService = defaultWorkspaceService,
  authMiddleware = defaultAuth,
  fetchImpl,
  outDir,
  verifyHook,
} = {}) {
  const router = express.Router();
  const { requireAuth, requireCsrf } = authMiddleware;
  const getPool = (req) => (req.app && req.app.locals && req.app.locals.pool) || injectedPool;
  const getConfig = (req) => (req.app && req.app.locals && req.app.locals.config) || injectedConfig;

  router.get('/capabilities', requireAuth, (req, res) => {
    const config = getConfig(req);
    res.status(200).json(publicationService.getCapabilities(config));
  });

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await publicationService.listPublicationJobs({
        pool,
        workspaceService,
        userId: req.user.id,
        workspaceId: req.query.workspaceId || null,
        collectionCode: req.query.collectionCode || null,
        status: req.query.status || null,
        targetType: req.query.targetType || null,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const config = getConfig(req);
      const wait = req.query.wait === 'true' || req.query.wait === '1' || req.body?.wait === true;
      const result = await publicationService.publishTarget({
        pool,
        config,
        workspaceService,
        user: req.user,
        body: req.body,
        requestOrigin: resolveRequestOrigin(req),
        wait,
        outDir: outDir || req.app?.locals?.prototypeOutDir || null,
        fetchImpl,
        verifyHook,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:jobId', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await publicationService.getPublicationJob({
        pool,
        workspaceService,
        userId: req.user.id,
        jobId: req.params.jobId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:jobId/retry', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const config = getConfig(req);
      const wait = req.query.wait === 'true' || req.query.wait === '1' || req.body?.wait === true;
      const result = await publicationService.retryPublicationJob({
        pool,
        config,
        workspaceService,
        user: req.user,
        jobId: req.params.jobId,
        requestOrigin: resolveRequestOrigin(req),
        wait,
        outDir: outDir || req.app?.locals?.prototypeOutDir || null,
        fetchImpl,
        verifyHook,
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
