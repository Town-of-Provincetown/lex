'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const ruleLabService = require('../services/rule-lab-service');

function createRouter({
  pool: injectedPool,
  workspaceService = defaultWorkspaceService,
  authMiddleware = defaultAuth,
} = {}) {
  const router = express.Router();
  const { requireAuth, requireCsrf } = authMiddleware;
  const getPool = (req) => injectedPool || req.app?.locals?.pool;

  router.get('/scenarios', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await ruleLabService.listScenarios(pool, {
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

  router.post('/scenarios', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const result = await ruleLabService.createScenario(pool, {
        workspaceService,
        user: req.user,
        userId: req.user.id,
        workspaceId: body.workspaceId,
        baselineEditionId: body.baselineEditionId,
        title: body.title,
        category: body.category,
        facts: body.facts,
        citedProvisions: body.citedProvisions,
        assumptions: body.assumptions,
        expectedOutcome: body.expectedOutcome,
        isSynthetic: body.isSynthetic,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/scenarios/seed-defaults', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const result = await ruleLabService.seedDefaultScenarios(pool, {
        workspaceService,
        user: req.user,
        userId: req.user.id,
        workspaceId: body.workspaceId,
        baselineEditionId: body.baselineEditionId,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.put('/assessments', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const result = await ruleLabService.upsertAssessment(pool, {
        workspaceService,
        user: req.user,
        userId: req.user.id,
        scenarioId: body.scenarioId,
        targetType: body.targetType,
        baselineEditionId: body.baselineEditionId,
        draftId: body.draftId,
        revisionId: body.revisionId,
        assessmentState: body.assessmentState,
        outcomeLabel: body.outcomeLabel,
        reviewerNotes: body.reviewerNotes,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.get('/compare', requireAuth, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const result = await ruleLabService.compareScenarios(pool, {
        workspaceService,
        userId: req.user.id,
        workspaceId: req.query.workspaceId,
        baselineEditionId: req.query.baselineEditionId,
        draftIds: req.query.draftIds,
        revisionIds: req.query.revisionIds,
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
