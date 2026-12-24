'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const documentService = require('../services/document-service');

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
      const documents = await documentService.listDocuments({
        pool,
        workspaceService,
        userId: req.user.id,
        workspaceId: req.query.workspaceId || null,
        collection: req.query.collection || null,
        scopeType: req.query.scopeType || null,
      });
      res.status(200).json({ documents });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', requireAuth, requireCsrf, defaultAuth.requireStructureStaff, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await documentService.createDocument({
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
      const result = await documentService.getDocument({
        pool,
        workspaceService,
        userId: req.user.id,
        documentId: req.params.id,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/revisions', requireAuth, requireCsrf, defaultAuth.requireStructureStaff, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await documentService.commitRevision({
        pool,
        workspaceService,
        user: req.user,
        documentId: req.params.id,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/revisions', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await documentService.listRevisions({
        pool,
        workspaceService,
        userId: req.user.id,
        documentId: req.params.id,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/restore', requireAuth, requireCsrf, defaultAuth.requireStructureStaff, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await documentService.restoreRevision({
        pool,
        workspaceService,
        user: req.user,
        documentId: req.params.id,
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
