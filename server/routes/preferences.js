'use strict';

const express = require('express');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const { UUID_RE, VALID_COLLECTIONS } = require('../services/document-service');

function formatPreferences(row) {
  if (!row) {
    return {
      lastCollection: null,
      lastTopicSlug: null,
      lastBlockId: null,
      lastScrollY: 0,
      lastHash: null,
      activeWorkspaceId: null,
      uiPreferences: {},
      updatedAt: null,
    };
  }
  return {
    lastCollection: row.last_collection ?? null,
    lastTopicSlug: row.last_topic_slug ?? null,
    lastBlockId: row.last_block_id ?? null,
    lastScrollY: row.last_scroll_y ?? 0,
    lastHash: row.last_hash ?? null,
    activeWorkspaceId: row.active_workspace_id ?? null,
    uiPreferences:
      row.ui_preferences && typeof row.ui_preferences === 'object' ? row.ui_preferences : {},
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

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
      const prefRes = await pool.query('SELECT * FROM user_preferences WHERE user_id = $1', [
        req.user.id,
      ]);
      if (prefRes.rowCount === 0) {
        return res.status(200).json(formatPreferences(null));
      }
      const row = prefRes.rows[0];
      if (row.active_workspace_id) {
        const membership = await workspaceService.getMembership(
          row.active_workspace_id,
          req.user.id,
          { pool }
        );
        if (!membership) {
          const cleared = await pool.query(
            `UPDATE user_preferences
             SET active_workspace_id = NULL, updated_at = now()
             WHERE user_id = $1
             RETURNING *`,
            [req.user.id]
          );
          return res.status(200).json(formatPreferences(cleared.rows[0]));
        }
      }
      return res.status(200).json(formatPreferences(row));
    } catch (err) {
      return next(err);
    }
  });

  router.put('/', requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const pool = getPool(req);
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({ error: 'Request body must be a JSON object' });
      }

      const {
        lastCollection = null,
        lastTopicSlug = null,
        lastBlockId = null,
        lastScrollY = 0,
        lastHash = null,
        activeWorkspaceId = null,
        uiPreferences = {},
      } = body;

      if (lastCollection !== null && !VALID_COLLECTIONS.has(lastCollection)) {
        return res.status(400).json({ error: 'Invalid lastCollection' });
      }
      if (!Number.isInteger(lastScrollY) || lastScrollY < 0) {
        return res.status(400).json({ error: 'lastScrollY must be a non-negative integer' });
      }
      for (const [key, val] of [
        ['lastTopicSlug', lastTopicSlug],
        ['lastBlockId', lastBlockId],
        ['lastHash', lastHash],
      ]) {
        if (val !== null && (typeof val !== 'string' || val.length > 500)) {
          return res.status(400).json({ error: `Invalid ${key}` });
        }
      }
      if (
        !uiPreferences ||
        typeof uiPreferences !== 'object' ||
        Array.isArray(uiPreferences)
      ) {
        return res.status(400).json({ error: 'uiPreferences must be an object' });
      }

      if (activeWorkspaceId !== null) {
        if (typeof activeWorkspaceId !== 'string' || !UUID_RE.test(activeWorkspaceId)) {
          return res.status(400).json({ error: 'Invalid activeWorkspaceId' });
        }
        const membership = await workspaceService.getMembership(activeWorkspaceId, req.user.id, {
          pool,
        });
        if (!membership) {
          return res.status(403).json({ error: 'Access denied' });
        }
      }

      const upsertRes = await pool.query(
        `INSERT INTO user_preferences (
           user_id, last_collection, last_topic_slug, last_block_id,
           last_scroll_y, last_hash, active_workspace_id, ui_preferences, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, now())
         ON CONFLICT (user_id) DO UPDATE SET
           last_collection = EXCLUDED.last_collection,
           last_topic_slug = EXCLUDED.last_topic_slug,
           last_block_id = EXCLUDED.last_block_id,
           last_scroll_y = EXCLUDED.last_scroll_y,
           last_hash = EXCLUDED.last_hash,
           active_workspace_id = EXCLUDED.active_workspace_id,
           ui_preferences = EXCLUDED.ui_preferences,
           updated_at = now()
         RETURNING *`,
        [
          req.user.id,
          lastCollection,
          lastTopicSlug,
          lastBlockId,
          lastScrollY,
          lastHash,
          activeWorkspaceId,
          JSON.stringify(uiPreferences),
        ]
      );

      return res.status(200).json(formatPreferences(upsertRes.rows[0]));
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createRouter,
  formatPreferences,
};
