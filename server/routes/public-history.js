'use strict';

const express = require('express');
const { withTransaction } = require('../db/pool');
const defaultAuth = require('../middleware/auth');
const defaultWorkspaceService = require('../services/workspace-service');
const publicationService = require('../services/publication-service');
const enactedAmendmentService = require('../services/enacted-amendment-service');
const gitArchiveService = require('../services/git-archive-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_COLLECTIONS = new Set(['g', 'p', 'h', 'z']);
const VALID_FLAG_STATUSES = new Set(['flagged', 'reverified', 'dismissed']);

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function assertUuid(value, label = 'ID') {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw httpError(400, `Invalid ${label}`);
  }
  return value;
}

function sanitizePublicSourceEvidence(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clone = JSON.parse(JSON.stringify(raw));
  gitArchiveService.assertNoPrivateData(clone, 'public_source_evidence');
  return clone;
}

function formatPublicFlag(row) {
  return {
    id: row.id,
    collectionCode: row.collection_code,
    sourceEditionId: row.source_edition_id,
    provisionNum: row.provision_num || null,
    blockId: row.block_id || null,
    triggerType: row.trigger_type,
    triggerRevisionSha: row.trigger_revision_sha || null,
    status: row.status,
    reason: row.reason,
    resolvedAt: row.resolved_at instanceof Date ? row.resolved_at.toISOString() : row.resolved_at ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

function formatWorkspaceFlag(row) {
  return {
    ...formatPublicFlag(row),
    workspaceId: row.workspace_id || null,
    enactedAmendmentId: row.enacted_amendment_id || null,
    scenarioId: row.scenario_id || null,
    assessmentId: row.assessment_id || null,
  };
}

function createRouter({
  pool: injectedPool,
  config: injectedConfig,
  logger: injectedLogger,
  workspaceService = defaultWorkspaceService,
  authMiddleware = defaultAuth,
} = {}) {
  const router = express.Router();
  const { requireAuth, requireCsrf } = authMiddleware;
  const getPool = (req) => (req.app && req.app.locals && req.app.locals.pool) || injectedPool;
  const getConfig = (req) => (req.app && req.app.locals && req.app.locals.config) || injectedConfig;
  const getLogger = (req) => (req.app && req.app.locals && req.app.locals.logger) || injectedLogger;

  // Mounted at /api/public -> GET /api/public/history
  router.get('/history', async (req, res, next) => {
    if (!req.baseUrl || !req.baseUrl.endsWith('/public')) {
      return next();
    }
    try {
      const pool = getPool(req);
      const config = getConfig(req);
      const logger = getLogger(req);
      const collectionCode = req.query.collectionCode ? String(req.query.collectionCode).trim() : null;
      if (collectionCode && !VALID_COLLECTIONS.has(collectionCode)) {
        throw httpError(400, 'Invalid collectionCode');
      }

      // Dynamically activate any adopted editions whose effective_date <= today
      await publicationService.ensureEffectiveEditionsActivated({
        pool,
        config,
        logger,
      });

      const params = [];
      const colFilter = collectionCode ? (params.push(collectionCode), `WHERE collection_code = $${params.length}`) : '';

      const editionsRes = await pool.query(
        `SELECT id, collection_code, edition_date, approval_date, effective_date,
                edition_status, redistribution_status, title, source_url,
                published_head_sha, source_evidence_json
         FROM public_editions
         ${colFilter}
         ORDER BY collection_code ASC, edition_date DESC`,
        params
      );

      const edParams = [];
      const edFilter = collectionCode
        ? (edParams.push(collectionCode), `AND se.collection_code = $${edParams.length}`)
        : '';
      const editorialRes = await pool.query(
        `SELECT ee.id, ee.source_edition_id, se.collection_code, ee.actor_label,
                ee.metadata, ee.revision_sha, ee.created_at
         FROM editorial_events ee
         JOIN source_editions se ON se.id = ee.source_edition_id
         WHERE ee.event_category = 'published_editorial'
           AND ee.revision_sha IS NOT NULL
           ${edFilter}
         ORDER BY ee.created_at DESC, ee.id DESC`,
        edParams
      );

      const enactParams = [];
      const enactFilter = collectionCode
        ? (enactParams.push(collectionCode), `AND ea.collection_code = $${enactParams.length}`)
        : '';
      const enactmentsRes = await pool.query(
        `SELECT ea.id, ea.collection_code, ea.target_edition_date, ea.approval_date,
                ea.effective_date, ea.enacting_authority, ea.vote_record,
                ea.source_evidence_json, ea.adopted_digest, ea.updated_at,
                pe.edition_status
         FROM enacted_amendments ea
         LEFT JOIN public_editions pe
           ON pe.collection_code = ea.collection_code AND pe.edition_date = ea.target_edition_date
         WHERE ea.certification_status = 'published'
           ${enactFilter}
         ORDER BY ea.target_edition_date DESC, ea.updated_at DESC`,
        enactParams
      );

      const flagParams = [];
      const flagFilter = collectionCode
        ? (flagParams.push(collectionCode), `WHERE collection_code = $${flagParams.length}`)
        : '';
      const flagsRes = await pool.query(
        `SELECT id, collection_code, source_edition_id, provision_num, block_id,
                trigger_type, trigger_revision_sha, status, reason, resolved_at, created_at
         FROM verification_flags
         ${flagFilter}
         ORDER BY created_at DESC`,
        flagParams
      );

      res.set('Cache-Control', 'public, max-age=30, must-revalidate');
      res.removeHeader('Vary');

      return res.status(200).json({
        editions: editionsRes.rows.map((r) => ({
          id: r.id,
          collectionCode: r.collection_code,
          editionDate: enactedAmendmentService.formatDateCol(r.edition_date),
          approvalDate: enactedAmendmentService.formatDateCol(r.approval_date),
          effectiveDate: enactedAmendmentService.formatDateCol(r.effective_date),
          editionStatus: r.edition_status,
          redistributionStatus: r.redistribution_status,
          title: r.title,
          sourceUrl: r.source_url || '',
          publishedHeadSha: r.published_head_sha || null,
          enactingAuthority: r.source_evidence_json?.enactingAuthority || null,
          renumberAliases: r.source_evidence_json?.renumberAliases || {},
        })),
        editorialEvents: editorialRes.rows.map((r) => {
          const m = r.metadata || {};
          return {
            id: r.id,
            collectionCode: r.collection_code,
            sourceEditionId: r.source_edition_id,
            revisionSha: r.revision_sha,
            base: m.base ?? null,
            restore: m.restore ?? null,
            note: m.note || '',
            actorLabel: r.actor_label,
            remove: Array.isArray(m.remove) ? m.remove : [],
            add: Array.isArray(m.add) ? m.add : [],
            createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
          };
        }),
        legislativeEnactments: enactmentsRes.rows.map((r) => ({
          id: r.id,
          collectionCode: r.collection_code,
          targetEditionDate: enactedAmendmentService.formatDateCol(r.target_edition_date),
          approvalDate: enactedAmendmentService.formatDateCol(r.approval_date),
          effectiveDate: enactedAmendmentService.formatDateCol(r.effective_date),
          editionStatus: r.edition_status || 'effective',
          enactingAuthority: r.enacting_authority,
          voteRecord: r.vote_record || '',
          sourceEvidence: sanitizePublicSourceEvidence(r.source_evidence_json),
          adoptedDigest: r.adopted_digest,
          publishedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : r.updated_at,
        })),
        verificationFlags: flagsRes.rows.map(formatPublicFlag),
      });
    } catch (err) {
      return next(err);
    }
  });

  // Mounted at /api/verification-flags -> GET /api/verification-flags
  router.get('/', requireAuth, async (req, res, next) => {
    if (!req.baseUrl || !req.baseUrl.endsWith('/verification-flags')) {
      return next();
    }
    try {
      const pool = getPool(req);
      const workspaceId = req.query.workspaceId ? assertUuid(req.query.workspaceId, 'workspaceId') : null;
      const collectionCode = req.query.collectionCode ? String(req.query.collectionCode).trim() : null;
      const status = req.query.status ? String(req.query.status).trim() : null;

      if (collectionCode && !VALID_COLLECTIONS.has(collectionCode)) {
        throw httpError(400, 'Invalid collectionCode');
      }
      if (status && !VALID_FLAG_STATUSES.has(status)) {
        throw httpError(400, 'Invalid status');
      }
      if (workspaceId) {
        const membership = await workspaceService.getMembership(workspaceId, req.user.id, { pool });
        if (!membership || membership.workspace_kind === 'personal') {
          throw httpError(403, 'Access denied');
        }
      }

      const params = [req.user.id];
      const conditions = [
        `EXISTS (
          SELECT 1
          FROM workspace_memberships wm
          JOIN workspaces w ON w.id = wm.workspace_id
          WHERE wm.user_id = $1
            AND w.kind <> 'personal'
            AND wm.workspace_id = COALESCE(vf.workspace_id, rls.workspace_id, ea.workspace_id)
        )`,
      ];
      if (workspaceId) {
        params.push(workspaceId);
        conditions.push(`COALESCE(vf.workspace_id, rls.workspace_id, ea.workspace_id) = $${params.length}`);
      }
      if (collectionCode) {
        params.push(collectionCode);
        conditions.push(`vf.collection_code = $${params.length}`);
      }
      if (status) {
        params.push(status);
        conditions.push(`vf.status = $${params.length}`);
      }

      const resDb = await pool.query(
        `SELECT vf.*
         FROM verification_flags vf
         LEFT JOIN rule_lab_scenarios rls ON rls.id = vf.scenario_id
         LEFT JOIN enacted_amendments ea ON ea.id = vf.enacted_amendment_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY vf.created_at DESC`,
        params
      );

      return res.status(200).json({
        flags: resDb.rows.map(formatWorkspaceFlag),
      });
    } catch (err) {
      return next(err);
    }
  });

  // Mounted at /api/verification-flags -> POST /api/verification-flags/:id/reverify
  router.post('/:id/reverify', requireAuth, requireCsrf, async (req, res, next) => {
    if (!req.baseUrl || !req.baseUrl.endsWith('/verification-flags')) {
      return next();
    }
    try {
      const pool = getPool(req);
      const flagId = assertUuid(req.params.id, 'flagId');
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const nextStatus = body.status ? String(body.status).trim() : 'reverified';
      if (nextStatus !== 'reverified' && nextStatus !== 'dismissed') {
        throw httpError(400, 'status must be "reverified" or "dismissed"');
      }
      const requestedWorkspaceId = body.workspaceId ? assertUuid(body.workspaceId, 'workspaceId') : null;

      const result = await withTransaction(pool, async (client) => {
        const fRes = await client.query('SELECT * FROM verification_flags WHERE id = $1 FOR UPDATE', [
          flagId,
        ]);
        if (fRes.rowCount === 0) {
          throw httpError(404, 'Verification flag not found');
        }
        const flag = fRes.rows[0];

        let scenarioWorkspaceId = null;
        if (flag.scenario_id) {
          const sRes = await client.query('SELECT workspace_id FROM rule_lab_scenarios WHERE id = $1', [
            flag.scenario_id,
          ]);
          if (sRes.rowCount > 0) {
            scenarioWorkspaceId = sRes.rows[0].workspace_id;
          }
        }
        let enactedWorkspaceId = null;
        if (flag.enacted_amendment_id) {
          const eaRes = await client.query('SELECT workspace_id FROM enacted_amendments WHERE id = $1', [
            flag.enacted_amendment_id,
          ]);
          if (eaRes.rowCount > 0) {
            enactedWorkspaceId = eaRes.rows[0].workspace_id;
          }
        }

        const owningWorkspaceId = flag.workspace_id || scenarioWorkspaceId || enactedWorkspaceId || null;
        if (owningWorkspaceId && requestedWorkspaceId && requestedWorkspaceId !== owningWorkspaceId) {
          throw httpError(403, 'Access denied');
        }

        let targetWorkspaceId = owningWorkspaceId || requestedWorkspaceId || null;
        let membership = null;
        if (targetWorkspaceId) {
          membership = await workspaceService.getMembership(targetWorkspaceId, req.user.id, { client });
          if (!membership || membership.workspace_kind === 'personal') {
            throw httpError(403, 'Access denied');
          }
        } else {
          // Legacy unscoped flag without workspace_id/scenario_id/enacted_amendment_id:
          // never authorize via personal workspaces.
          const mRes = await client.query(
            `SELECT wm.workspace_id, wm.user_id, wm.role, wm.capabilities, w.release_policy, w.kind AS workspace_kind
             FROM workspace_memberships wm
             JOIN workspaces w ON w.id = wm.workspace_id
             WHERE wm.user_id = $1 AND w.kind <> 'personal'`,
            [req.user.id]
          );
          membership =
            mRes.rows.find(
              (m) =>
                workspaceService.hasCapability(m, 'review', flag.collection_code) ||
                workspaceService.hasCapability(m, 'approval', flag.collection_code)
            ) || null;
          if (membership) {
            targetWorkspaceId = membership.workspace_id;
          }
        }

        if (
          !membership ||
          membership.workspace_kind === 'personal' ||
          (!workspaceService.hasCapability(membership, 'review', flag.collection_code) &&
            !workspaceService.hasCapability(membership, 'approval', flag.collection_code))
        ) {
          throw httpError(403, 'Access denied');
        }

        const upd = await client.query(
          `UPDATE verification_flags
           SET status = $2,
               resolved_by = $3,
               resolved_at = now()
           WHERE id = $1
           RETURNING *`,
          [flag.id, nextStatus, req.user.id]
        );
        const updated = upd.rows[0];
        const actorLabel = req.user.displayName || req.user.email || 'Reviewer';

        await client.query(
          `INSERT INTO editorial_events (
             event_category, workspace_id, source_edition_id,
             actor_user_id, actor_label, action, target_type, target_id, metadata
           ) VALUES ('verification', $1, $2, $3, $4, 'verification_flag_resolved', 'verification_flag', $5, $6::jsonb)`,
          [
            targetWorkspaceId,
            flag.source_edition_id,
            req.user.id,
            actorLabel,
            flag.id,
            JSON.stringify({
              collectionCode: flag.collection_code,
              provisionNum: flag.provision_num,
              status: nextStatus,
            }),
          ]
        );

        return formatWorkspaceFlag(updated);
      });

      return res.status(200).json({ flag: result });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createRouter,
};
