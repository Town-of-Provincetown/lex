'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const approvalService = require('../services/approval-service');

function createRouter({
  pool: injectedPool,
  workspaceService = defaultWorkspaceService,
  authMiddleware = defaultAuth,
} = {}) {
  const router = express.Router();
  const { requireAuth, requireCsrf } = authMiddleware;
  const getPool = (req) => injectedPool || req.app?.locals?.pool;

  router.get('/:draftId/approval-status', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await approvalService.getApprovalStatus(pool, {
        workspaceService,
        userId: req.user.id,
        draftId: req.params.draftId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:draftId/approve', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const result = await approvalService.approveRevision(pool, {
        workspaceService,
        userId: req.user.id,
        user: req.user,
        draftId: req.params.draftId,
        revisionId: body.revisionId,
        approvalNote: body.approvalNote,
        exceptions: body.exceptions,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      if (err && err.status === 422 && err.extra) {
        return res.status(422).json({
          error: err.message,
          ...err.extra,
        });
      }
      next(err);
    }
  });

  router.post('/:draftId/export', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const result = await approvalService.createExportPackage(pool, {
        workspaceService,
        userId: req.user.id,
        user: req.user,
        draftId: req.params.draftId,
        revisionId: body.revisionId || null,
        requireApproved: Boolean(body.requireApproved),
        includeInternalComments: Boolean(body.includeInternalComments),
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:draftId/exports', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await approvalService.listExportPackages(pool, {
        workspaceService,
        userId: req.user.id,
        draftId: req.params.draftId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:draftId/exports/:exportId/download/:artifact', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const file = await approvalService.downloadExportArtifact(pool, {
        workspaceService,
        userId: req.user.id,
        draftId: req.params.draftId,
        exportId: req.params.exportId,
        artifact: req.params.artifact,
      });
      res.set('Content-Type', file.contentType);
      res.set('Content-Disposition', `attachment; filename="${file.filename}"`);
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Cache-Control', 'no-store, private');
      res.set('Vary', 'Cookie');
      res.status(200).send(file.bytes);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = {
  createRouter,
};
