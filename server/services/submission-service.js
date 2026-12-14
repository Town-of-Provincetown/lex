'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { canonicalDigest, canonicalSort } = require('../lib/crypto');
const { withTransaction } = require('../db/pool');
const {
  loadEditionCatalog,
  validateOverlayGroupsAgainstCatalog,
} = require('../lib/structure-validator');
const { collectionMeta, titleAt } = require('../seed/topics');
const defaultWorkspaceService = require('./workspace-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_COLLECTIONS = new Set(['g', 'p', 'h', 'z']);
const VALID_STATUSES = new Set([
  'pending_review',
  'returned',
  'approved',
  'invalidated',
  'published',
  'superseded',
]);
const MAX_PROPOSED_NOTE_LENGTH = 500;
const MAX_DECISION_NOTE_LENGTH = 2000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;
const EMAIL_LIKE_RE = /@|[^\s@]+@[^\s@]+\.[^\s@]+/;

function sanitizeNonPiiLabel(label, fallback = 'Town Staff') {
  if (typeof label !== 'string') return fallback;
  const trimmed = label.trim();
  if (!trimmed || UUID_RE.test(trimmed) || EMAIL_LIKE_RE.test(trimmed)) {
    return fallback;
  }
  return trimmed.slice(0, 120) || fallback;
}

async function assertSourceEditionActive(client, sourceEditionId) {
  const res = await client.query(
    `SELECT se.*, pe.edition_status AS public_edition_status
     FROM source_editions se
     LEFT JOIN public_editions pe ON pe.id = se.id
     WHERE se.id = $1
     LIMIT 1`,
    [sourceEditionId]
  );
  if (res.rowCount === 0) {
    throw httpError(404, 'Source edition not found');
  }
  const se = res.rows[0];
  if (!se.is_current_public || (se.public_edition_status && se.public_edition_status !== 'effective')) {
    throw httpError(409, 'Target edition has been superseded; rebase on the current effective edition.');
  }
  return se;
}

const TYPE_LABELS = new Map([
  ['group', 'Visual group'],
  ['ol', 'Ordered list'],
  ['ul', 'Unordered list'],
  ['blockquote', 'Quotation'],
  ['h3', 'Heading'],
  ['p', 'Paragraph'],
  ['aside', 'Note'],
]);

function httpError(status, message, extra = null) {
  const err = new Error(message);
  err.status = status;
  if (extra) err.extra = extra;
  return err;
}

function assertUuid(value, label = 'ID') {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw httpError(400, `Invalid ${label}`);
  }
  return value;
}

function canonicalSame(a, b) {
  return JSON.stringify(canonicalSort(a)) === JSON.stringify(canonicalSort(b));
}

function describeGroup(group) {
  const isList = group.type === 'ol' || group.type === 'ul';
  return {
    type: group.type,
    children: [...group.children],
    parent: isList ? group.parent : null,
    numbering: 'preserve',
    citation: isList ? 'parent' : 'individual',
  };
}

function snapshotGroups(groups, posByBlockId) {
  return [...groups]
    .map(describeGroup)
    .sort((a, b) => posByBlockId.get(a.children[0]) - posByBlockId.get(b.children[0]));
}

function deltaGroups(before, after) {
  const diff = (a, b) => a.filter((x) => !b.some((y) => canonicalSame(x, y)));
  return { remove: diff(before, after), add: diff(after, before) };
}

function buildPosMap(catalog) {
  const posByBlockId = new Map();
  for (const row of catalog.rows) {
    posByBlockId.set(row.block_id, row.stream_index);
  }
  return posByBlockId;
}

function applyDeltaWithCatalog(catalog, prior, patch) {
  if (
    !patch ||
    !Array.isArray(patch.remove) ||
    !Array.isArray(patch.add) ||
    patch.remove.length + patch.add.length === 0
  ) {
    throw httpError(409, 'Invalid or empty structural change');
  }
  const rest = prior.filter((r) => !patch.remove.some((x) => canonicalSame(x, r)));
  let validated;
  try {
    validated = validateOverlayGroupsAgainstCatalog(
      rest.concat(patch.add),
      catalog.provisionsById,
      catalog.ambiguousSet,
      catalog.collectionCode,
      catalog.sectionsByNum
    );
  } catch (err) {
    throw httpError(409, `Structure conflicts with current public layout: ${err.message}`);
  }
  const posByBlockId = buildPosMap(catalog);
  const next = snapshotGroups(validated, posByBlockId);
  if (!canonicalSame(deltaGroups(prior, next), { remove: patch.remove, add: patch.add })) {
    throw httpError(409, 'Conflicting edits. Reconcile against the latest public revision.');
  }
  return next;
}

function computeSubmissionDigest({
  sourceEditionId,
  basePublicRevisionSha = null,
  overlayGroups,
  patch,
  proposedNote,
  restoreTargetSha = null,
}) {
  return canonicalDigest({
    sourceEditionId,
    basePublicRevisionSha: basePublicRevisionSha ?? null,
    overlayGroups,
    patch,
    proposedNote,
    restoreTargetSha: restoreTargetSha ?? null,
  });
}

function formatSubmission(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    documentId: row.document_id ?? null,
    documentRevisionId: row.document_revision_id,
    collectionCode: row.collection_code,
    sourceEditionId: row.source_edition_id,
    basePublicRevisionSha: row.base_public_revision_sha ?? null,
    restoreTargetSha: row.restore_target_sha ?? null,
    proposedNote: row.proposed_note,
    patch: row.patch_json,
    overlayGroups: row.overlay_groups_json,
    submissionDigest: row.submission_digest,
    status: row.status,
    invalidationReason: row.invalidation_reason || '',
    submittedBy: row.submitted_by,
    submittedByLabel: row.submitted_by_label,
    submittedAt: row.submitted_at instanceof Date ? row.submitted_at.toISOString() : row.submitted_at,
    decidedBy: row.decided_by ?? null,
    decidedByLabel: row.decided_by_label ?? null,
    decidedAt: row.decided_at instanceof Date ? row.decided_at.toISOString() : row.decided_at ?? null,
    decisionNote: row.decision_note || '',
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function formatStateLabel(groups, blockId) {
  const g = (groups || []).find((row) => Array.isArray(row.children) && row.children.includes(blockId));
  if (!g) return 'Source block';
  const typeLabel = TYPE_LABELS.get(g.type) || g.type;
  return g.parent ? `${typeLabel} · § ${g.parent}` : typeLabel;
}

function buildComparison({ catalog, patch, collectionCode }) {
  const remove = (patch && patch.remove) || [];
  const add = (patch && patch.add) || [];
  const affectedIds = new Set([...remove, ...add].flatMap((g) => g.children || []));

  const sectionBuckets = new Map();
  for (const row of catalog.rows) {
    if (!affectedIds.has(row.block_id)) continue;
    const sectionLabel = row.owner_num ? `§ ${row.owner_num}` : titleAt(collectionCode, row.page_num);
    if (!sectionBuckets.has(sectionLabel)) {
      sectionBuckets.set(sectionLabel, []);
    }
    sectionBuckets.get(sectionLabel).push({
      blockId: row.block_id,
      provisionNum: row.provision_num || null,
      ownerNum: row.owner_num || null,
      pageNum: row.page_num,
      streamIndex: row.stream_index,
      text: row.text_content,
      beforeState: formatStateLabel(remove, row.block_id),
      afterState: formatStateLabel(add, row.block_id),
    });
  }

  return [...sectionBuckets.entries()].map(([sectionLabel, provisions]) => ({
    sectionLabel,
    provisions,
  }));
}

function loadHistoryFromFilesystem(config, collectionCode, headSha) {
  if (!config || !config.jurisdictionsDir || !collectionMeta[collectionCode]) {
    return null;
  }
  const folderPath = path.join(config.jurisdictionsDir, collectionMeta[collectionCode].folder);
  const historyDir = path.join(folderPath, 'history');
  if (!fs.existsSync(historyDir)) return null;

  const byRevision = new Map();
  for (const name of fs.readdirSync(historyDir)) {
    if (!name.endsWith('.json')) continue;
    const revSha = name.slice(0, -5);
    const data = JSON.parse(fs.readFileSync(path.join(historyDir, name), 'utf8'));
    byRevision.set(revSha, { ...data, revision: revSha });
  }

  const chain = [];
  let cursor = headSha;
  while (cursor !== null && cursor !== undefined) {
    const ev = byRevision.get(cursor);
    if (!ev) return null;
    chain.push(ev);
    cursor = ev.base ?? null;
  }
  return chain.reverse();
}

async function loadPublishedHistoryChain(client, { sourceEdition, config }) {
  const headSha = sourceEdition.published_head_sha ?? null;
  if (!headSha) {
    return [];
  }

  const evRes = await client.query(
    `SELECT revision_sha, metadata, actor_label, git_commit, created_at
     FROM editorial_events
     WHERE event_category = 'published_editorial'
       AND source_edition_id = $1
       AND revision_sha IS NOT NULL
     ORDER BY created_at ASC, id ASC`,
    [sourceEdition.id]
  );

  const byRev = new Map();
  for (const row of evRes.rows) {
    const meta = row.metadata || {};
    byRev.set(row.revision_sha, {
      revision: row.revision_sha,
      base: meta.base ?? null,
      remove: Array.isArray(meta.remove) ? meta.remove : [],
      add: Array.isArray(meta.add) ? meta.add : [],
      restore: meta.restore ?? null,
      note: meta.note || '',
      actor: row.actor_label,
      commit: row.git_commit || null,
      time: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    });
  }

  const chain = [];
  let cursor = headSha;
  const visited = new Set();
  let complete = true;
  while (cursor !== null && cursor !== undefined) {
    if (visited.has(cursor)) {
      complete = false;
      break;
    }
    visited.add(cursor);
    const ev = byRev.get(cursor);
    if (!ev) {
      complete = false;
      break;
    }
    chain.push(ev);
    cursor = ev.base ?? null;
  }

  if (complete) {
    return chain.reverse();
  }

  const fsChain = loadHistoryFromFilesystem(config, sourceEdition.collection_code, headSha);
  if (fsChain) {
    return fsChain;
  }

  throw httpError(409, 'Current public editorial history chain could not be reconciled');
}

async function replayActivePublicGroups(client, { catalog, sourceEdition, config }) {
  const history = await loadPublishedHistoryChain(client, { sourceEdition, config });
  let active = [];
  for (const ev of history) {
    active = applyDeltaWithCatalog(catalog, active, {
      remove: ev.remove || [],
      add: ev.add || [],
    });
  }
  return { history, activeGroups: active };
}

function assertRoleAndCapability({
  workspaceService,
  membership,
  capability,
  collectionCode,
  roleAllowlistKey = null,
}) {
  if (!membership) {
    throw httpError(403, 'Access denied');
  }
  const caps = Array.isArray(capability) ? capability : [capability];
  const hasCap = caps.some((c) => workspaceService.hasCapability(membership, c, collectionCode));
  if (!hasCap) {
    throw httpError(403, 'Access denied');
  }
  const policy = workspaceService.resolveCollectionPolicy(membership.release_policy, collectionCode);
  if (roleAllowlistKey && Array.isArray(policy[roleAllowlistKey])) {
    if (!policy[roleAllowlistKey].includes(membership.role)) {
      throw httpError(403, `Workspace collection policy restricts this action to roles: ${policy[roleAllowlistKey].join(', ')}`);
    }
  }
  return policy;
}

async function resolveCurrentPublicSourceEdition(client, collectionCode) {
  const res = await client.query(
    `SELECT se.*
     FROM source_editions se
     LEFT JOIN public_editions pe ON pe.source_edition_id = se.id AND pe.edition_status = 'effective'
     WHERE se.collection_code = $1
     ORDER BY (CASE WHEN pe.id IS NOT NULL THEN 0 ELSE 1 END), se.is_current_public DESC, se.edition_date DESC
     LIMIT 1`,
    [collectionCode]
  );
  if (res.rowCount === 0) {
    throw httpError(404, `No source edition found for collection ${collectionCode}`);
  }
  return res.rows[0];
}

async function listSubmissions({
  pool,
  workspaceService = defaultWorkspaceService,
  userId,
  workspaceId = null,
  collectionCode = null,
  status = null,
}) {
  if (collectionCode !== null && collectionCode !== undefined && collectionCode !== '') {
    if (!VALID_COLLECTIONS.has(collectionCode)) {
      throw httpError(400, 'Invalid collectionCode');
    }
  } else {
    collectionCode = null;
  }

  if (status !== null && status !== undefined && status !== '') {
    if (!VALID_STATUSES.has(status)) {
      throw httpError(400, 'Invalid submission status');
    }
  } else {
    status = null;
  }

  if (workspaceId !== null && workspaceId !== undefined && workspaceId !== '') {
    assertUuid(workspaceId, 'workspaceId');
    const membership = await workspaceService.getMembership(workspaceId, userId, { pool });
    if (!membership) {
      throw httpError(403, 'Access denied');
    }
  } else {
    workspaceId = null;
  }

  const params = [userId];
  const conditions = [
    `EXISTS (
      SELECT 1 FROM workspace_memberships wm
      WHERE wm.workspace_id = ss.workspace_id AND wm.user_id = $1
    )`,
  ];
  if (workspaceId) {
    params.push(workspaceId);
    conditions.push(`ss.workspace_id = $${params.length}`);
  }
  if (collectionCode) {
    params.push(collectionCode);
    conditions.push(`ss.collection_code = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`ss.status = $${params.length}`);
  }

  const res = await pool.query(
    `SELECT ss.*, d.title AS document_title, se.edition_date, se.title AS source_edition_title, se.published_head_sha
     FROM structure_submissions ss
     LEFT JOIN documents d ON d.id = ss.document_id
     JOIN source_editions se ON se.id = ss.source_edition_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY ss.updated_at DESC, ss.submitted_at DESC`,
    params
  );

  return res.rows.map((row) => ({
    ...formatSubmission(row),
    documentTitle: row.document_title || null,
    sourceEditionTitle: row.source_edition_title,
    editionDate:
      row.edition_date instanceof Date ? row.edition_date.toISOString().slice(0, 10) : String(row.edition_date).slice(0, 10),
    currentPublicRevisionSha: row.published_head_sha ?? null,
  }));
}

async function getSubmission({
  pool,
  workspaceService = defaultWorkspaceService,
  userId,
  submissionId,
}) {
  assertUuid(submissionId, 'submissionId');

  const res = await pool.query(
    `SELECT ss.*, d.title AS document_title, d.current_revision_id AS document_current_revision_id,
            se.edition_date, se.title AS source_edition_title, se.published_head_sha,
            dr.revision_number AS document_revision_number, dr.actor_label AS revision_actor_label
     FROM structure_submissions ss
     LEFT JOIN documents d ON d.id = ss.document_id
     JOIN document_revisions dr ON dr.id = ss.document_revision_id
     JOIN source_editions se ON se.id = ss.source_edition_id
     WHERE ss.id = $1
     LIMIT 1`,
    [submissionId]
  );
  if (res.rowCount === 0) {
    throw httpError(404, 'Submission not found');
  }
  const row = res.rows[0];
  const membership = await workspaceService.getMembership(row.workspace_id, userId, { pool });
  if (!membership) {
    throw httpError(403, 'Access denied');
  }

  const catalog = await loadEditionCatalog({ pool, sourceEditionId: row.source_edition_id });
  const comparison = buildComparison({
    catalog,
    patch: row.patch_json,
    collectionCode: row.collection_code,
  });

  return {
    submission: {
      ...formatSubmission(row),
      documentTitle: row.document_title || null,
      documentRevisionNumber: row.document_revision_number,
      revisionActorLabel: row.revision_actor_label,
      isCurrentDraftRevision:
        row.document_current_revision_id === null ||
        row.document_current_revision_id === row.document_revision_id,
    },
    sourceEdition: {
      id: row.source_edition_id,
      collectionCode: row.collection_code,
      title: row.source_edition_title,
      editionDate:
        row.edition_date instanceof Date ? row.edition_date.toISOString().slice(0, 10) : String(row.edition_date).slice(0, 10),
      publishedHeadSha: row.published_head_sha ?? null,
    },
    currentPublicRevisionSha: row.published_head_sha ?? null,
    comparison,
  };
}

async function submitForReview({
  pool,
  config = null,
  workspaceService = defaultWorkspaceService,
  user,
  body,
}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }
  const { documentId, proposedNote, idempotencyKey = null } = body;
  assertUuid(documentId, 'documentId');

  if (typeof proposedNote !== 'string') {
    throw httpError(400, 'proposedNote must be a string');
  }
  const cleanNote = proposedNote.trim();
  if (!cleanNote) {
    throw httpError(422, 'An editorial note is required');
  }
  if (cleanNote.length > MAX_PROPOSED_NOTE_LENGTH) {
    throw httpError(422, `proposedNote exceeds ${MAX_PROPOSED_NOTE_LENGTH} characters`);
  }

  let cleanIdempotencyKey = null;
  if (idempotencyKey !== null && idempotencyKey !== undefined) {
    if (
      typeof idempotencyKey !== 'string' ||
      !idempotencyKey.trim() ||
      idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
    ) {
      throw httpError(400, 'Invalid idempotencyKey');
    }
    cleanIdempotencyKey = idempotencyKey;
  }

  return withTransaction(pool, async (client) => {
    // Deadlock-free lock order: documents FOR UPDATE -> structure_submissions FOR UPDATE -> source_editions
    const { document, membership } = await workspaceService.assertDocumentAccess(
      user.id,
      documentId,
      null,
      { client, forUpdate: true }
    );
    if (document.archived_at) {
      throw httpError(404, 'Document not found');
    }
    if (document.scope_type !== 'workspace') {
      throw httpError(422, 'Only workspace drafts can be submitted for publication review');
    }

    assertRoleAndCapability({
      workspaceService,
      membership,
      capability: 'submit',
      collectionCode: document.collection_code,
      roleAllowlistKey: 'submitRoles',
    });

    const activeSubsRes = await client.query(
      `SELECT id, status FROM structure_submissions
       WHERE document_id = $1 AND status IN ('pending_review', 'approved')
       ORDER BY id ASC
       FOR UPDATE`,
      [documentId]
    );

    if (cleanIdempotencyKey) {
      const dupRes = await client.query(
        `SELECT * FROM structure_submissions
         WHERE workspace_id = $1 AND idempotency_key = $2
         LIMIT 1`,
        [document.workspace_id, cleanIdempotencyKey]
      );
      if (dupRes.rowCount > 0) {
        const subRow = dupRes.rows[0];
        const catalog = await loadEditionCatalog({ client, sourceEditionId: subRow.source_edition_id });
        return {
          status: 200,
          body: {
            submission: formatSubmission(subRow),
            comparison: buildComparison({
              catalog,
              patch: subRow.patch_json,
              collectionCode: subRow.collection_code,
            }),
          },
        };
      }
    }

    if (!document.current_revision_id) {
      throw httpError(422, 'Document has no committed revision');
    }
    const revRes = await client.query('SELECT * FROM document_revisions WHERE id = $1', [
      document.current_revision_id,
    ]);
    if (revRes.rowCount === 0) {
      throw httpError(404, 'Current document revision not found');
    }
    const currentRev = revRes.rows[0];

    const catalog = await loadEditionCatalog({
      client,
      sourceEditionId: document.source_edition_id,
    });
    const sourceEdition = await assertSourceEditionActive(client, document.source_edition_id);

    const currentHead = sourceEdition.published_head_sha ?? null;
    const draftBase = currentRev.base_public_revision_sha ?? null;
    if (draftBase !== currentHead) {
      throw httpError(409, 'Draft base revision is stale; reconcile against the current public layout');
    }

    const posByBlockId = buildPosMap(catalog);
    const validatedDraft = validateOverlayGroupsAgainstCatalog(
      currentRev.overlay_groups || [],
      catalog.provisionsById,
      catalog.ambiguousSet,
      catalog.collectionCode,
      catalog.sectionsByNum
    );
    const draftGroups = snapshotGroups(validatedDraft, posByBlockId);

    const { activeGroups } = await replayActivePublicGroups(client, {
      catalog,
      sourceEdition,
      config,
    });

    const patch = deltaGroups(activeGroups, draftGroups);
    if (patch.remove.length === 0 && patch.add.length === 0) {
      throw httpError(422, 'No structural changes compared to current public layout');
    }

    const submissionDigest = computeSubmissionDigest({
      sourceEditionId: document.source_edition_id,
      basePublicRevisionSha: currentHead,
      overlayGroups: draftGroups,
      patch,
      proposedNote: cleanNote,
      restoreTargetSha: null,
    });

    // Supersede any existing active submission for this document on resubmit or note change
    if (activeSubsRes.rowCount > 0) {
      const priorIds = activeSubsRes.rows.map((r) => r.id);
      await client.query(
        `UPDATE structure_submissions
         SET status = 'superseded',
             invalidation_reason = 'resubmitted_or_note_changed',
             updated_at = now()
         WHERE id = ANY($1::uuid[])`,
        [priorIds]
      );
    }

    const actorLabel = sanitizeNonPiiLabel(user && (user.displayName || user.display_name), 'Town Staff');
    const insRes = await client.query(
      `INSERT INTO structure_submissions (
         workspace_id, document_id, document_revision_id, collection_code,
         source_edition_id, base_public_revision_sha, restore_target_sha,
         proposed_note, patch_json, overlay_groups_json, submission_digest,
         status, submitted_by, submitted_by_label, idempotency_key
       ) VALUES (
         $1, $2, $3, $4,
         $5, $6, NULL,
         $7, $8::jsonb, $9::jsonb, $10,
         'pending_review', $11, $12, $13
       )
       RETURNING *`,
      [
        document.workspace_id,
        document.id,
        currentRev.id,
        document.collection_code,
        document.source_edition_id,
        currentHead,
        cleanNote,
        JSON.stringify(patch),
        JSON.stringify(draftGroups),
        submissionDigest,
        user.id,
        actorLabel,
        cleanIdempotencyKey,
      ]
    );
    const subRow = insRes.rows[0];

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, document_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id, metadata
       ) VALUES ('submission', $1, $2, $3, $4, $5, 'submission_created', 'structure_submission', $6, $7::jsonb)`,
      [
        document.workspace_id,
        document.id,
        document.source_edition_id,
        user.id,
        actorLabel,
        subRow.id,
        JSON.stringify({
          collectionCode: document.collection_code,
          submissionDigest,
          basePublicRevisionSha: currentHead,
          supersededCount: activeSubsRes.rowCount,
        }),
      ]
    );

    return {
      status: 201,
      body: {
        submission: formatSubmission(subRow),
        comparison: buildComparison({
          catalog,
          patch,
          collectionCode: document.collection_code,
        }),
      },
    };
  });
}

async function lockSubmissionInOrder(client, submissionId) {
  const preRes = await client.query(
    'SELECT id, document_id, workspace_id FROM structure_submissions WHERE id = $1 LIMIT 1',
    [submissionId]
  );
  if (preRes.rowCount === 0) {
    throw httpError(404, 'Submission not found');
  }
  const pre = preRes.rows[0];

  let docRow = null;
  if (pre.document_id) {
    const docRes = await client.query('SELECT * FROM documents WHERE id = $1 FOR UPDATE', [
      pre.document_id,
    ]);
    docRow = docRes.rows[0] || null;
  }

  const subRes = await client.query('SELECT * FROM structure_submissions WHERE id = $1 FOR UPDATE', [
    submissionId,
  ]);
  if (subRes.rowCount === 0) {
    throw httpError(404, 'Submission not found');
  }
  return { submission: subRes.rows[0], document: docRow };
}

async function returnSubmission({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  submissionId,
  body,
}) {
  assertUuid(submissionId, 'submissionId');
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }
  const { decisionNote } = body;
  if (typeof decisionNote !== 'string') {
    throw httpError(400, 'decisionNote must be a string');
  }
  const cleanNote = decisionNote.trim();
  if (!cleanNote) {
    throw httpError(422, 'A private return reason (decisionNote) is required');
  }
  if (cleanNote.length > MAX_DECISION_NOTE_LENGTH) {
    throw httpError(422, `decisionNote exceeds ${MAX_DECISION_NOTE_LENGTH} characters`);
  }

  return withTransaction(pool, async (client) => {
    const { submission } = await lockSubmissionInOrder(client, submissionId);

    const membership = await workspaceService.getMembership(submission.workspace_id, user.id, {
      client,
    });
    assertRoleAndCapability({
      workspaceService,
      membership,
      capability: ['review', 'approval'],
      collectionCode: submission.collection_code,
      roleAllowlistKey: 'reviewRoles',
    });

    if (!['pending_review', 'approved'].includes(submission.status)) {
      throw httpError(409, `Cannot return submission in status "${submission.status}"`);
    }

    const actorLabel = sanitizeNonPiiLabel(user && (user.displayName || user.display_name), 'Town Staff');
    const upd = await client.query(
      `UPDATE structure_submissions
       SET status = 'returned',
           decided_by = $2,
           decided_by_label = $3,
           decided_at = now(),
           decision_note = $4,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [submission.id, user.id, actorLabel, cleanNote]
    );
    const updated = upd.rows[0];

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, document_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id, metadata
       ) VALUES ('submission', $1, $2, $3, $4, $5, 'submission_returned', 'structure_submission', $6, $7::jsonb)`,
      [
        submission.workspace_id,
        submission.document_id,
        submission.source_edition_id,
        user.id,
        actorLabel,
        submission.id,
        JSON.stringify({
          collectionCode: submission.collection_code,
          submissionDigest: submission.submission_digest,
        }),
      ]
    );

    return {
      status: 200,
      body: {
        submission: formatSubmission(updated),
      },
    };
  });
}

async function approveSubmission({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  submissionId,
  body = {},
}) {
  assertUuid(submissionId, 'submissionId');
  if (body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body))) {
    throw httpError(400, 'Request body must be a JSON object');
  }
  const { expectedDigest, decisionNote = '' } = body || {};
  if (decisionNote !== undefined && decisionNote !== null && typeof decisionNote !== 'string') {
    throw httpError(400, 'decisionNote must be a string');
  }
  const cleanNote = typeof decisionNote === 'string' ? decisionNote.trim() : '';
  if (cleanNote.length > MAX_DECISION_NOTE_LENGTH) {
    throw httpError(422, `decisionNote exceeds ${MAX_DECISION_NOTE_LENGTH} characters`);
  }

  return withTransaction(pool, async (client) => {
    const { submission, document } = await lockSubmissionInOrder(client, submissionId);

    const membership = await workspaceService.getMembership(submission.workspace_id, user.id, {
      client,
    });
    const policy = assertRoleAndCapability({
      workspaceService,
      membership,
      capability: 'approval',
      collectionCode: submission.collection_code,
      roleAllowlistKey: 'approveRoles',
    });

    if (submission.status !== 'pending_review') {
      throw httpError(409, `Cannot approve submission in status "${submission.status}"`);
    }

    if (expectedDigest !== undefined && expectedDigest !== submission.submission_digest) {
      throw httpError(409, 'Submission digest mismatch; reload the latest submission');
    }

    const recomputedDigest = computeSubmissionDigest({
      sourceEditionId: submission.source_edition_id,
      basePublicRevisionSha: submission.base_public_revision_sha ?? null,
      overlayGroups: submission.overlay_groups_json,
      patch: submission.patch_json,
      proposedNote: submission.proposed_note,
      restoreTargetSha: submission.restore_target_sha ?? null,
    });
    if (recomputedDigest !== submission.submission_digest) {
      throw httpError(409, 'Submission digest verification failed');
    }

    if (document && document.current_revision_id !== submission.document_revision_id) {
      throw httpError(409, 'Draft has changed since submission; resubmit the latest revision');
    }

    const sourceEdition = await assertSourceEditionActive(client, submission.source_edition_id);
    if ((submission.base_public_revision_sha ?? null) !== (sourceEdition.published_head_sha ?? null)) {
      throw httpError(409, 'Public base revision has advanced; reconcile and resubmit');
    }

    const catalog = await loadEditionCatalog({
      client,
      sourceEditionId: submission.source_edition_id,
    });
    validateOverlayGroupsAgainstCatalog(
      submission.overlay_groups_json || [],
      catalog.provisionsById,
      catalog.ambiguousSet,
      catalog.collectionCode,
      catalog.sectionsByNum
    );

    const revRes = await client.query(
      'SELECT actor_user_id FROM document_revisions WHERE id = $1 LIMIT 1',
      [submission.document_revision_id]
    );
    const revisionActorId = revRes.rowCount > 0 ? revRes.rows[0].actor_user_id : null;

    if (!policy.allowSelfApproval) {
      if (user.id === submission.submitted_by || (revisionActorId && user.id === revisionActorId)) {
        throw httpError(403, 'Self-approval is disallowed by workspace release policy');
      }
    }

    const actorLabel = sanitizeNonPiiLabel(user && (user.displayName || user.display_name), 'Town Staff');
    const upd = await client.query(
      `UPDATE structure_submissions
       SET status = 'approved',
           decided_by = $2,
           decided_by_label = $3,
           decided_at = now(),
           decision_note = $4,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [submission.id, user.id, actorLabel, cleanNote]
    );
    const updated = upd.rows[0];

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, document_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id, metadata
       ) VALUES ('submission', $1, $2, $3, $4, $5, 'submission_approved', 'structure_submission', $6, $7::jsonb)`,
      [
        submission.workspace_id,
        submission.document_id,
        submission.source_edition_id,
        user.id,
        actorLabel,
        submission.id,
        JSON.stringify({
          collectionCode: submission.collection_code,
          submissionDigest: submission.submission_digest,
        }),
      ]
    );

    return {
      status: 200,
      body: {
        submission: formatSubmission(updated),
      },
    };
  });
}

async function submitReversal({
  pool,
  config = null,
  workspaceService = defaultWorkspaceService,
  user,
  body,
}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }
  const {
    workspaceId,
    collectionCode,
    targetRevisionSha,
    expectedBaseSha = null,
    proposedNote,
    idempotencyKey = null,
  } = body;

  assertUuid(workspaceId, 'workspaceId');
  if (!VALID_COLLECTIONS.has(collectionCode)) {
    throw httpError(400, 'Invalid collectionCode');
  }
  if (typeof targetRevisionSha !== 'string' || !targetRevisionSha.trim()) {
    throw httpError(400, 'targetRevisionSha is required');
  }
  if (expectedBaseSha !== null && typeof expectedBaseSha !== 'string') {
    throw httpError(400, 'expectedBaseSha must be a string or null');
  }
  if (typeof proposedNote !== 'string') {
    throw httpError(400, 'proposedNote must be a string');
  }
  const cleanNote = proposedNote.trim();
  if (!cleanNote) {
    throw httpError(422, 'An editorial note is required');
  }
  if (cleanNote.length > MAX_PROPOSED_NOTE_LENGTH) {
    throw httpError(422, `proposedNote exceeds ${MAX_PROPOSED_NOTE_LENGTH} characters`);
  }

  let cleanIdempotencyKey = null;
  if (idempotencyKey !== null && idempotencyKey !== undefined) {
    if (
      typeof idempotencyKey !== 'string' ||
      !idempotencyKey.trim() ||
      idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
    ) {
      throw httpError(400, 'Invalid idempotencyKey');
    }
    cleanIdempotencyKey = idempotencyKey;
  }

  return withTransaction(pool, async (client) => {
    const membership = await workspaceService.getMembership(workspaceId, user.id, { client });
    assertRoleAndCapability({
      workspaceService,
      membership,
      capability: 'submit',
      collectionCode,
      roleAllowlistKey: 'submitRoles',
    });

    if (cleanIdempotencyKey) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `sub-reverse:${workspaceId}:${cleanIdempotencyKey}`,
      ]);
      const dupRes = await client.query(
        `SELECT * FROM structure_submissions
         WHERE workspace_id = $1 AND idempotency_key = $2
         LIMIT 1`,
        [workspaceId, cleanIdempotencyKey]
      );
      if (dupRes.rowCount > 0) {
        const subRow = dupRes.rows[0];
        const catalog = await loadEditionCatalog({ client, sourceEditionId: subRow.source_edition_id });
        return {
          status: 200,
          body: {
            submission: formatSubmission(subRow),
            comparison: buildComparison({
              catalog,
              patch: subRow.patch_json,
              collectionCode: subRow.collection_code,
            }),
          },
        };
      }
    }

    const resolvedEdition = await resolveCurrentPublicSourceEdition(client, collectionCode);
    const sourceEdition = await assertSourceEditionActive(client, resolvedEdition.id);
    const currentHead = sourceEdition.published_head_sha ?? null;
    if ((expectedBaseSha ?? null) !== currentHead) {
      throw httpError(409, 'Public base revision has advanced; reload before reversing');
    }

    const catalog = await loadEditionCatalog({ client, sourceEditionId: sourceEdition.id });
    const { history, activeGroups } = await replayActivePublicGroups(client, {
      catalog,
      sourceEdition,
      config,
    });

    const targetEvent = history.find((ev) => ev.revision === targetRevisionSha);
    if (!targetEvent) {
      throw httpError(404, 'Target published revision not found');
    }

    if (history.some((ev) => ev.restore === targetRevisionSha)) {
      throw httpError(409, 'Target revision has already been reversed');
    }

    const dupActiveReversal = await client.query(
      `SELECT id FROM structure_submissions
       WHERE workspace_id = $1
         AND collection_code = $2
         AND restore_target_sha = $3
         AND status IN ('pending_review', 'approved')
       LIMIT 1`,
      [workspaceId, collectionCode, targetRevisionSha]
    );
    if (dupActiveReversal.rowCount > 0) {
      throw httpError(409, 'A reversal submission for this revision is already active');
    }

    const inversePatch = {
      remove: Array.isArray(targetEvent.add) ? targetEvent.add : [],
      add: Array.isArray(targetEvent.remove) ? targetEvent.remove : [],
    };
    const nextGroups = applyDeltaWithCatalog(catalog, activeGroups, inversePatch);
    const submissionDigest = computeSubmissionDigest({
      sourceEditionId: sourceEdition.id,
      basePublicRevisionSha: currentHead,
      overlayGroups: nextGroups,
      patch: inversePatch,
      proposedNote: cleanNote,
      restoreTargetSha: targetRevisionSha,
    });

    const actorLabel = sanitizeNonPiiLabel(user && (user.displayName || user.display_name), 'Town Staff');
    const docDigest = canonicalDigest({
      sourceEditionId: sourceEdition.id,
      basePublicRevisionSha: currentHead,
      overlayGroups: nextGroups,
    });

    const docIns = await client.query(
      `INSERT INTO documents (
         scope_type, workspace_id, owner_user_id, collection_code,
         source_edition_id, primary_provision_id, title, current_revision_number
       ) VALUES ('workspace', $1, $2, $3, $4, NULL, $5, 1)
       RETURNING *`,
      [
        workspaceId,
        user.id,
        collectionCode,
        sourceEdition.id,
        `Reversal of ${targetRevisionSha.slice(0, 8)}`,
      ]
    );
    const docRow = docIns.rows[0];

    const revIns = await client.query(
      `INSERT INTO document_revisions (
         document_id, revision_number, parent_revision_id, source_edition_id,
         base_public_revision_sha, actor_user_id, actor_label, idempotency_key,
         operation, note, overlay_groups, editorial_events, content_digest
       ) VALUES ($1, 1, NULL, $2, $3, $4, $5, NULL, 'create', $6, $7::jsonb, '[]'::jsonb, $8)
       RETURNING *`,
      [
        docRow.id,
        sourceEdition.id,
        currentHead,
        user.id,
        actorLabel,
        cleanNote,
        JSON.stringify(nextGroups),
        docDigest,
      ]
    );
    const revRow = revIns.rows[0];

    await client.query(
      'UPDATE documents SET current_revision_id = $2, updated_at = now() WHERE id = $1',
      [docRow.id, revRow.id]
    );

    const subIns = await client.query(
      `INSERT INTO structure_submissions (
         workspace_id, document_id, document_revision_id, collection_code,
         source_edition_id, base_public_revision_sha, restore_target_sha,
         proposed_note, patch_json, overlay_groups_json, submission_digest,
         status, submitted_by, submitted_by_label, idempotency_key
       ) VALUES (
         $1, $2, $3, $4,
         $5, $6, $7,
         $8, $9::jsonb, $10::jsonb, $11,
         'pending_review', $12, $13, $14
       )
       RETURNING *`,
      [
        workspaceId,
        docRow.id,
        revRow.id,
        collectionCode,
        sourceEdition.id,
        currentHead,
        targetRevisionSha,
        cleanNote,
        JSON.stringify(inversePatch),
        JSON.stringify(nextGroups),
        submissionDigest,
        user.id,
        actorLabel,
        cleanIdempotencyKey,
      ]
    );
    const subRow = subIns.rows[0];

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, document_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id, metadata
       ) VALUES ('submission', $1, $2, $3, $4, $5, 'reversal_submitted', 'structure_submission', $6, $7::jsonb)`,
      [
        workspaceId,
        docRow.id,
        sourceEdition.id,
        user.id,
        actorLabel,
        subRow.id,
        JSON.stringify({
          collectionCode,
          restoreTargetSha: targetRevisionSha,
          submissionDigest,
          basePublicRevisionSha: currentHead,
        }),
      ]
    );

    return {
      status: 201,
      body: {
        submission: formatSubmission(subRow),
        documentId: docRow.id,
        comparison: buildComparison({
          catalog,
          patch: inversePatch,
          collectionCode,
        }),
      },
    };
  });
}

module.exports = {
  computeSubmissionDigest,
  formatSubmission,
  buildComparison,
  deltaGroups,
  applyDeltaWithCatalog,
  loadPublishedHistoryChain,
  replayActivePublicGroups,
  listSubmissions,
  getSubmission,
  submitForReview,
  returnSubmission,
  approveSubmission,
  submitReversal,
};
