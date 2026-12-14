'use strict';

const express = require('express');
const {
  requireAuth,
  requireCsrf,
  requireWorkspaceCapability,
} = require('../middleware/auth');
const { createMailer } = require('../services/mailer');
const workspaceService = require('../services/workspace-service');

function createRouter(deps = {}) {
  const router = express.Router();

  const getDeps = (req) => ({
    pool: deps.pool || (req.app && req.app.locals && req.app.locals.pool),
    config: deps.config || (req.app && req.app.locals && req.app.locals.config),
    logger: deps.logger || (req.app && req.app.locals && req.app.locals.logger),
  });

  router.use(requireAuth);

  router.get('/', async (req, res, next) => {
    try {
      const { pool } = getDeps(req);
      const workspaces = await workspaceService.listUserWorkspaces(pool, req.user.id);
      res.status(200).json({ workspaces });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', requireCsrf, async (req, res, next) => {
    try {
      const { pool } = getDeps(req);
      const { name, slug, releasePolicy } = req.body || {};
      const workspace = await workspaceService.createTeamWorkspace(pool, {
        user: req.user,
        name,
        slug,
        releasePolicy,
      });
      res.status(201).json({ workspace });
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/:id/policy',
    requireWorkspaceCapability('id', null),
    async (req, res, next) => {
      try {
        res.status(200).json({
          workspaceId: req.workspaceMembership.workspace_id,
          releasePolicy: req.workspaceMembership.release_policy || workspaceService.DEFAULT_RELEASE_POLICY,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.patch(
    '/:id/policy',
    requireCsrf,
    requireWorkspaceCapability('id', 'admin'),
    async (req, res, next) => {
      try {
        const { pool } = getDeps(req);
        const { releasePolicy } = req.body || {};
        const workspace = await workspaceService.updateReleasePolicy(pool, {
          workspaceId: req.params.id,
          actorUser: req.user,
          releasePolicy,
        });
        res.status(200).json({ workspace });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/:id/members',
    requireWorkspaceCapability('id', null),
    async (req, res, next) => {
      try {
        const { pool } = getDeps(req);
        const members = await workspaceService.listMembers(pool, req.params.id);
        res.status(200).json({ members });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/:id/invitations',
    requireWorkspaceCapability('id', 'admin'),
    async (req, res, next) => {
      try {
        const { pool } = getDeps(req);
        const invitations = await workspaceService.listInvitations(pool, req.params.id);
        res.status(200).json({ invitations });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/:id/audit',
    requireWorkspaceCapability('id', 'admin'),
    async (req, res, next) => {
      try {
        const { pool } = getDeps(req);
        const events = await workspaceService.listMembershipAuditEvents(pool, req.params.id);
        res.status(200).json({ events });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/:id/invitations',
    requireCsrf,
    requireWorkspaceCapability('id', 'admin'),
    async (req, res, next) => {
      try {
        const { pool, config, logger } = getDeps(req);
        const mailer = deps.mailer || createMailer(config, logger);
        const body = req.body || {};
        const invitedEmail = body.invitedEmail !== undefined ? body.invitedEmail : body.email;
        const result = await workspaceService.createInvitation(pool, config, mailer, {
          workspaceId: req.params.id,
          actorUser: req.user,
          invitedEmail,
          role: body.role,
          capabilities: body.capabilities,
        });
        res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    '/:id/invitations/:inviteId',
    requireCsrf,
    requireWorkspaceCapability('id', 'admin'),
    async (req, res, next) => {
      try {
        const { pool } = getDeps(req);
        const result = await workspaceService.revokeInvitation(pool, {
          workspaceId: req.params.id,
          inviteId: req.params.inviteId,
          actorUser: req.user,
        });
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.patch(
    '/:id/members/:userId',
    requireCsrf,
    requireWorkspaceCapability('id', 'admin'),
    async (req, res, next) => {
      try {
        const { pool } = getDeps(req);
        const { role, capabilities } = req.body || {};
        const member = await workspaceService.updateMember(pool, {
          workspaceId: req.params.id,
          targetUserId: req.params.userId,
          actorUser: req.user,
          role,
          capabilities,
        });
        res.status(200).json({ member });
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    '/:id/members/:userId',
    requireCsrf,
    requireWorkspaceCapability('id', 'admin'),
    async (req, res, next) => {
      try {
        const { pool } = getDeps(req);
        const result = await workspaceService.removeMember(pool, {
          workspaceId: req.params.id,
          targetUserId: req.params.userId,
          actorUser: req.user,
        });
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

function createInvitationsRouter(deps = {}) {
  const router = express.Router();

  const getPool = (req) => deps.pool || (req.app && req.app.locals && req.app.locals.pool);

  router.post('/accept', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const { token } = req.body || {};
      const membership = await workspaceService.acceptInvitation(pool, {
        user: req.user,
        token,
      });
      res.status(200).json({ membership });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = {
  createRouter,
  createInvitationsRouter,
};
