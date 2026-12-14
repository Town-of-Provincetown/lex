'use strict';

const { canonicalDigest } = require('../lib/crypto');
const { withTransaction } = require('../db/pool');
const { validateOverlayGroups } = require('../lib/structure-validator');
const defaultWorkspaceService = require('./workspace-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_COLLECTIONS = new Set(['g', 'p', 'h', 'z']);
const VALID_SCOPES = new Set(['personal', 'workspace']);
const MAX_NOTE_LENGTH = 500;
const MAX_TITLE_LENGTH = 300;
const MAX_EDITORIAL_EVENTS = 5000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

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

function formatDocument(row) {
  if (!row) return null;
  return {
    id: row.id,
    scopeType: row.scope_type,
    workspaceId: row.workspace_id ?? null,
    workspaceName: row.workspace_name ?? null,
    ownerUserId: row.owner_user_id ?? null,
    collectionCode: row.collection_code,
    sourceEditionId: row.source_edition_id,
    primaryProvisionId: row.primary_provision_id ?? null,
    title: row.title,
    currentRevisionId: row.current_revision_id ?? null,
    currentRevisionNumber: row.current_revision_number,
    lastActorLabel: row.last_actor_label ?? null,
    basePublicRevisionSha: row.base_public_revision_sha ?? null,
    contentDigest: row.content_digest ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function formatRevision(row, { includeEvents = true } = {}) {
  if (!row) return null;
  const out = {
    id: row.id,
    documentId: row.document_id,
    revisionNumber: row.revision_number,
    parentRevisionId: row.parent_revision_id ?? null,
    sourceEditionId: row.source_edition_id,
    basePublicRevisionSha: row.base_public_revision_sha ?? null,
    actorUserId: row.actor_user_id ?? null,
    actorLabel: row.actor_label,
    operation: row.operation,
    restoredFromRevisionId: row.restored_from_revision_id ?? null,
    note: row.note ?? '',
    contentDigest: row.content_digest,
    overlayGroups: row.overlay_groups || [],
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
  if (includeEvents) {
    out.editorialEvents = row.editorial_events || [];
  }
  return out;
}

function validateNoteAndEvents(note, editorialEvents) {
  const normalizedNote = note === undefined || note === null ? '' : note;
  if (typeof normalizedNote !== 'string') {
    throw httpError(400, 'note must be a string');
  }
  if (normalizedNote.length > MAX_NOTE_LENGTH) {
    throw httpError(422, `note exceeds ${MAX_NOTE_LENGTH} characters`);
  }

  const normalizedEvents = editorialEvents === undefined || editorialEvents === null ? [] : editorialEvents;
  if (!Array.isArray(normalizedEvents)) {
    throw httpError(400, 'editorialEvents must be an array');
  }
  if (normalizedEvents.length > MAX_EDITORIAL_EVENTS) {
    throw httpError(422, `editorialEvents exceeds ${MAX_EDITORIAL_EVENTS} entries`);
  }

  return { note: normalizedNote, editorialEvents: normalizedEvents };
}

async function fetchDocumentWithMeta(db, documentId) {
  const res = await db.query(
    `SELECT
       d.id, d.scope_type, d.workspace_id, d.owner_user_id, d.collection_code,
       d.source_edition_id, d.primary_provision_id, d.title,
       d.current_revision_id, d.current_revision_number, d.archived_at,
       d.created_at, d.updated_at,
       w.name AS workspace_name,
       r.actor_label AS last_actor_label,
       r.base_public_revision_sha,
       r.content_digest
     FROM documents d
     LEFT JOIN workspaces w ON w.id = d.workspace_id
     LEFT JOIN document_revisions r ON r.id = d.current_revision_id
     WHERE d.id = $1`,
    [documentId]
  );
  return res.rows[0] || null;
}

async function listDocuments({
  pool,
  workspaceService = defaultWorkspaceService,
  userId,
  workspaceId = null,
  collection = null,
  scopeType = null,
}) {
  if (collection !== null && collection !== undefined && collection !== '') {
    if (!VALID_COLLECTIONS.has(collection)) {
      throw httpError(400, 'Invalid collection code');
    }
  } else {
    collection = null;
  }

  if (scopeType !== null && scopeType !== undefined && scopeType !== '') {
    if (!VALID_SCOPES.has(scopeType)) {
      throw httpError(400, 'Invalid scopeType');
    }
  } else {
    scopeType = null;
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
    'd.archived_at IS NULL',
    `(
      (d.scope_type = 'personal' AND d.owner_user_id = $1)
      OR (
        d.scope_type = 'workspace'
        AND EXISTS (
          SELECT 1 FROM workspace_memberships wm
          WHERE wm.workspace_id = d.workspace_id AND wm.user_id = $1
        )
      )
    )`,
  ];

  if (scopeType) {
    params.push(scopeType);
    conditions.push(`d.scope_type = $${params.length}`);
  }
  if (workspaceId) {
    params.push(workspaceId);
    conditions.push(`d.scope_type = 'workspace' AND d.workspace_id = $${params.length}`);
  }
  if (collection) {
    params.push(collection);
    conditions.push(`d.collection_code = $${params.length}`);
  }

  const sql = `
    SELECT
      d.id, d.scope_type, d.workspace_id, d.owner_user_id, d.collection_code,
      d.source_edition_id, d.primary_provision_id, d.title,
      d.current_revision_id, d.current_revision_number,
      d.created_at, d.updated_at,
      w.name AS workspace_name,
      r.actor_label AS last_actor_label,
      r.base_public_revision_sha,
      r.content_digest
    FROM documents d
    LEFT JOIN workspaces w ON w.id = d.workspace_id
    LEFT JOIN document_revisions r ON r.id = d.current_revision_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY d.updated_at DESC, d.created_at DESC
  `;

  const res = await pool.query(sql, params);
  return res.rows.map(formatDocument);
}

async function createDocument({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  body,
}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }

  const {
    scopeType,
    workspaceId = null,
    collectionCode,
    sourceEditionId,
    primaryProvisionId = null,
    title,
    initialGroups = [],
    editorialEvents,
    note,
    idempotencyKey = null,
    basePublicRevisionSha,
  } = body;

  if (!VALID_SCOPES.has(scopeType)) {
    throw httpError(400, 'scopeType must be "personal" or "workspace"');
  }
  if (!VALID_COLLECTIONS.has(collectionCode)) {
    throw httpError(400, 'Invalid collectionCode');
  }
  if (typeof sourceEditionId !== 'string' || !sourceEditionId.trim()) {
    throw httpError(400, 'sourceEditionId is required');
  }
  if (typeof title !== 'string' || !title.trim()) {
    throw httpError(400, 'title is required');
  }
  const cleanTitle = title.trim();
  if (cleanTitle.length > MAX_TITLE_LENGTH) {
    throw httpError(422, `title exceeds ${MAX_TITLE_LENGTH} characters`);
  }

  if (primaryProvisionId !== null && primaryProvisionId !== undefined) {
    if (typeof primaryProvisionId !== 'string' || primaryProvisionId.length > 120) {
      throw httpError(400, 'Invalid primaryProvisionId');
    }
  }

  if (scopeType === 'workspace') {
    assertUuid(workspaceId, 'workspaceId');
  } else if (workspaceId !== null && workspaceId !== undefined) {
    throw httpError(400, 'workspaceId must be null for personal documents');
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

  if (
    basePublicRevisionSha !== undefined &&
    basePublicRevisionSha !== null &&
    typeof basePublicRevisionSha !== 'string'
  ) {
    throw httpError(400, 'basePublicRevisionSha must be a string or null');
  }

  const { note: cleanNote, editorialEvents: cleanEvents } = validateNoteAndEvents(
    note,
    editorialEvents
  );

  return withTransaction(pool, async (client) => {
    if (scopeType === 'workspace') {
      const membership = await workspaceService.getMembership(workspaceId, user.id, { client });
      if (!membership || !workspaceService.hasCapability(membership, 'structural_editing', collectionCode)) {
        throw httpError(403, 'Access denied');
      }
    }

    if (cleanIdempotencyKey) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `doc-create:${user.id}:${cleanIdempotencyKey}`,
      ]);
      const dupRes = await client.query(
        `SELECT r.*, d.id AS doc_id
         FROM document_revisions r
         JOIN documents d ON d.id = r.document_id
         WHERE r.operation = 'create'
           AND r.idempotency_key = $1
           AND r.actor_user_id = $2
           AND d.scope_type = $3
           AND d.workspace_id IS NOT DISTINCT FROM $4
         LIMIT 1`,
        [cleanIdempotencyKey, user.id, scopeType, scopeType === 'workspace' ? workspaceId : null]
      );
      if (dupRes.rowCount > 0) {
        const revRow = dupRes.rows[0];
        const docRow = await fetchDocumentWithMeta(client, revRow.document_id);
        return {
          status: 200,
          body: {
            document: formatDocument(docRow),
            currentRevision: formatRevision(revRow),
          },
        };
      }
    }

    const edRes = await client.query(
      'SELECT id, collection_code, published_head_sha FROM source_editions WHERE id = $1',
      [sourceEditionId]
    );
    if (edRes.rowCount === 0 || edRes.rows[0].collection_code !== collectionCode) {
      throw httpError(422, 'Unknown or mismatched sourceEditionId');
    }
    const editionRow = edRes.rows[0];

    const normalizedGroups = await validateOverlayGroups({
      client,
      sourceEditionId,
      overlayGroups: initialGroups,
    });

    const baseSha =
      basePublicRevisionSha !== undefined
        ? basePublicRevisionSha
        : editionRow.published_head_sha ?? null;

    const contentDigest = canonicalDigest({
      sourceEditionId,
      basePublicRevisionSha: baseSha,
      overlayGroups: normalizedGroups,
    });

    const actorLabel = user.displayName || user.email || 'User';

    const docIns = await client.query(
      `INSERT INTO documents (
         scope_type, workspace_id, owner_user_id, collection_code,
         source_edition_id, primary_provision_id, title, current_revision_number
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 1)
       RETURNING *`,
      [
        scopeType,
        scopeType === 'workspace' ? workspaceId : null,
        user.id,
        collectionCode,
        sourceEditionId,
        primaryProvisionId || null,
        cleanTitle,
      ]
    );
    const docRow = docIns.rows[0];

    const revIns = await client.query(
      `INSERT INTO document_revisions (
         document_id, revision_number, parent_revision_id, source_edition_id,
         base_public_revision_sha, actor_user_id, actor_label, idempotency_key,
         operation, note, overlay_groups, editorial_events, content_digest
       ) VALUES ($1, 1, NULL, $2, $3, $4, $5, $6, 'create', $7, $8::jsonb, $9::jsonb, $10)
       RETURNING *`,
      [
        docRow.id,
        sourceEditionId,
        baseSha,
        user.id,
        actorLabel,
        cleanIdempotencyKey,
        cleanNote,
        JSON.stringify(normalizedGroups),
        JSON.stringify(cleanEvents),
        contentDigest,
      ]
    );
    const revRow = revIns.rows[0];

    await client.query(
      'UPDATE documents SET current_revision_id = $2, updated_at = now() WHERE id = $1',
      [docRow.id, revRow.id]
    );

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, document_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id, metadata
       ) VALUES ('document_lifecycle', $1, $2, $3, $4, $5, 'document_created', 'document', $6, $7::jsonb)`,
      [
        scopeType === 'workspace' ? workspaceId : null,
        docRow.id,
        sourceEditionId,
        user.id,
        actorLabel,
        docRow.id,
        JSON.stringify({
          scopeType,
          collectionCode,
          revisionNumber: 1,
          contentDigest,
          groupCount: normalizedGroups.length,
        }),
      ]
    );

    const fullDoc = await fetchDocumentWithMeta(client, docRow.id);
    return {
      status: 201,
      body: {
        document: formatDocument(fullDoc),
        currentRevision: formatRevision(revRow),
      },
    };
  });
}

async function getDocument({
  pool,
  workspaceService = defaultWorkspaceService,
  userId,
  documentId,
}) {
  assertUuid(documentId, 'documentId');
  const { document } = await workspaceService.assertDocumentAccess(userId, documentId, null, {
    pool,
  });
  if (document.archived_at) {
    throw httpError(404, 'Document not found');
  }

  const fullDoc = await fetchDocumentWithMeta(pool, documentId);
  if (!fullDoc || fullDoc.archived_at) {
    throw httpError(404, 'Document not found');
  }

  const revRes = fullDoc.current_revision_id
    ? await pool.query('SELECT * FROM document_revisions WHERE id = $1', [
        fullDoc.current_revision_id,
      ])
    : { rows: [] };

  return {
    document: formatDocument(fullDoc),
    currentRevision: formatRevision(revRes.rows[0] || null),
  };
}

async function invalidateActiveSubmissionsForDocument(client, documentId) {
  // Deadlock-free lock order: caller already holds documents FOR UPDATE -> now lock structure_submissions FOR UPDATE.
  const activeRes = await client.query(
    `SELECT id FROM structure_submissions
     WHERE document_id = $1 AND status IN ('pending_review', 'approved')
     ORDER BY id ASC
     FOR UPDATE`,
    [documentId]
  );
  if (activeRes.rowCount > 0) {
    const ids = activeRes.rows.map((r) => r.id);
    await client.query(
      `UPDATE structure_submissions
       SET status = 'invalidated',
           invalidation_reason = 'draft_changed',
           updated_at = now()
       WHERE id = ANY($1::uuid[])`,
      [ids]
    );
  }
  return activeRes.rowCount;
}

async function commitRevision({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  documentId,
  body,
}) {
  assertUuid(documentId, 'documentId');
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }

  const {
    expectedRevision,
    idempotencyKey,
    sourceEditionId,
    basePublicRevisionSha = null,
    overlayGroups,
    editorialEvents,
    note,
  } = body;

  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw httpError(400, 'expectedRevision must be a non-negative integer');
  }
  if (
    typeof idempotencyKey !== 'string' ||
    !idempotencyKey.trim() ||
    idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
  ) {
    throw httpError(400, 'idempotencyKey is required');
  }
  if (typeof sourceEditionId !== 'string' || !sourceEditionId.trim()) {
    throw httpError(400, 'sourceEditionId is required');
  }
  if (basePublicRevisionSha !== null && typeof basePublicRevisionSha !== 'string') {
    throw httpError(400, 'basePublicRevisionSha must be a string or null');
  }

  const { note: cleanNote, editorialEvents: cleanEvents } = validateNoteAndEvents(
    note,
    editorialEvents
  );

  return withTransaction(pool, async (client) => {
    const { document } = await workspaceService.assertDocumentAccess(
      user.id,
      documentId,
      'structural_editing',
      { client, forUpdate: true }
    );
    if (document.archived_at) {
      throw httpError(404, 'Document not found');
    }

    const dupRes = await client.query(
      'SELECT * FROM document_revisions WHERE document_id = $1 AND idempotency_key = $2',
      [documentId, idempotencyKey]
    );
    if (dupRes.rowCount > 0) {
      const existingRev = dupRes.rows[0];
      const fullDoc = await fetchDocumentWithMeta(client, documentId);
      const formattedRev = formatRevision(existingRev);
      return {
        status: 200,
        body: {
          document: formatDocument(fullDoc),
          revision: formattedRev,
          currentRevision: formattedRev,
        },
      };
    }

    const currentNumber = document.current_revision_number;
    if (currentNumber !== expectedRevision) {
      const curRevRes = document.current_revision_id
        ? await client.query('SELECT * FROM document_revisions WHERE id = $1', [
            document.current_revision_id,
          ])
        : { rows: [] };
      return {
        status: 409,
        body: {
          error: 'Revision conflict',
          expectedRevision,
          currentRevision: formatRevision(curRevRes.rows[0] || null),
        },
      };
    }

    if (sourceEditionId !== document.source_edition_id) {
      throw httpError(422, 'sourceEditionId does not match document source edition');
    }

    const normalizedGroups = await validateOverlayGroups({
      client,
      sourceEditionId,
      overlayGroups,
    });

    const contentDigest = canonicalDigest({
      sourceEditionId,
      basePublicRevisionSha,
      overlayGroups: normalizedGroups,
    });

    const nextRevisionNumber = currentNumber + 1;
    const actorLabel = user.displayName || user.email || 'User';

    const revIns = await client.query(
      `INSERT INTO document_revisions (
         document_id, revision_number, parent_revision_id, source_edition_id,
         base_public_revision_sha, actor_user_id, actor_label, idempotency_key,
         operation, note, overlay_groups, editorial_events, content_digest
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'edit', $9, $10::jsonb, $11::jsonb, $12)
       RETURNING *`,
      [
        documentId,
        nextRevisionNumber,
        document.current_revision_id || null,
        sourceEditionId,
        basePublicRevisionSha,
        user.id,
        actorLabel,
        idempotencyKey,
        cleanNote,
        JSON.stringify(normalizedGroups),
        JSON.stringify(cleanEvents),
        contentDigest,
      ]
    );
    const newRev = revIns.rows[0];

    await client.query(
      `UPDATE documents
       SET current_revision_id = $2,
           current_revision_number = $3,
           updated_at = now()
       WHERE id = $1`,
      [documentId, newRev.id, nextRevisionNumber]
    );

    await invalidateActiveSubmissionsForDocument(client, documentId);

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, document_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id, metadata
       ) VALUES ('document_lifecycle', $1, $2, $3, $4, $5, 'revision_committed', 'document', $6, $7::jsonb)`,
      [
        document.scope_type === 'workspace' ? document.workspace_id : null,
        documentId,
        sourceEditionId,
        user.id,
        actorLabel,
        documentId,
        JSON.stringify({
          revisionNumber: nextRevisionNumber,
          contentDigest,
          groupCount: normalizedGroups.length,
        }),
      ]
    );

    const fullDoc = await fetchDocumentWithMeta(client, documentId);
    const formattedRev = formatRevision(newRev);
    return {
      status: 201,
      body: {
        document: formatDocument(fullDoc),
        revision: formattedRev,
        currentRevision: formattedRev,
      },
    };
  });
}

async function listRevisions({
  pool,
  workspaceService = defaultWorkspaceService,
  userId,
  documentId,
}) {
  assertUuid(documentId, 'documentId');
  const { document } = await workspaceService.assertDocumentAccess(userId, documentId, null, {
    pool,
  });
  if (document.archived_at) {
    throw httpError(404, 'Document not found');
  }

  const res = await pool.query(
    `SELECT *
     FROM document_revisions
     WHERE document_id = $1
     ORDER BY revision_number DESC`,
    [documentId]
  );

  return {
    documentId,
    revisions: res.rows.map((r) => formatRevision(r, { includeEvents: false })),
  };
}

async function restoreRevision({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  documentId,
  body,
}) {
  assertUuid(documentId, 'documentId');
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }

  const { targetRevisionId, expectedRevision, idempotencyKey, note } = body;
  assertUuid(targetRevisionId, 'targetRevisionId');
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw httpError(400, 'expectedRevision must be a non-negative integer');
  }
  if (
    typeof idempotencyKey !== 'string' ||
    !idempotencyKey.trim() ||
    idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
  ) {
    throw httpError(400, 'idempotencyKey is required');
  }
  const { note: cleanNote } = validateNoteAndEvents(note, []);

  return withTransaction(pool, async (client) => {
    const { document } = await workspaceService.assertDocumentAccess(
      user.id,
      documentId,
      'structural_editing',
      { client, forUpdate: true }
    );
    if (document.archived_at) {
      throw httpError(404, 'Document not found');
    }

    const dupRes = await client.query(
      'SELECT * FROM document_revisions WHERE document_id = $1 AND idempotency_key = $2',
      [documentId, idempotencyKey]
    );
    if (dupRes.rowCount > 0) {
      const existingRev = dupRes.rows[0];
      const fullDoc = await fetchDocumentWithMeta(client, documentId);
      const formattedRev = formatRevision(existingRev);
      return {
        status: 200,
        body: {
          document: formatDocument(fullDoc),
          revision: formattedRev,
          currentRevision: formattedRev,
        },
      };
    }

    const targetRes = await client.query(
      'SELECT * FROM document_revisions WHERE id = $1 AND document_id = $2',
      [targetRevisionId, documentId]
    );
    if (targetRes.rowCount === 0) {
      throw httpError(404, 'Target revision not found');
    }
    const targetRev = targetRes.rows[0];

    const currentNumber = document.current_revision_number;
    if (currentNumber !== expectedRevision) {
      const curRevRes = document.current_revision_id
        ? await client.query('SELECT * FROM document_revisions WHERE id = $1', [
            document.current_revision_id,
          ])
        : { rows: [] };
      return {
        status: 409,
        body: {
          error: 'Revision conflict',
          expectedRevision,
          currentRevision: formatRevision(curRevRes.rows[0] || null),
        },
      };
    }

    const normalizedGroups = await validateOverlayGroups({
      client,
      sourceEditionId: targetRev.source_edition_id,
      overlayGroups: targetRev.overlay_groups || [],
    });

    const contentDigest = canonicalDigest({
      sourceEditionId: targetRev.source_edition_id,
      basePublicRevisionSha: targetRev.base_public_revision_sha ?? null,
      overlayGroups: normalizedGroups,
    });

    const nextRevisionNumber = currentNumber + 1;
    const actorLabel = user.displayName || user.email || 'User';
    const restoreNote = cleanNote || `Restored revision ${targetRev.revision_number}`;

    const revIns = await client.query(
      `INSERT INTO document_revisions (
         document_id, revision_number, parent_revision_id, source_edition_id,
         base_public_revision_sha, actor_user_id, actor_label, idempotency_key,
         operation, restored_from_revision_id, note, overlay_groups, editorial_events, content_digest
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'restore', $9, $10, $11::jsonb, $12::jsonb, $13)
       RETURNING *`,
      [
        documentId,
        nextRevisionNumber,
        document.current_revision_id || null,
        targetRev.source_edition_id,
        targetRev.base_public_revision_sha ?? null,
        user.id,
        actorLabel,
        idempotencyKey,
        targetRevisionId,
        restoreNote,
        JSON.stringify(normalizedGroups),
        JSON.stringify(targetRev.editorial_events || []),
        contentDigest,
      ]
    );
    const newRev = revIns.rows[0];

    await client.query(
      `UPDATE documents
       SET current_revision_id = $2,
           current_revision_number = $3,
           updated_at = now()
       WHERE id = $1`,
      [documentId, newRev.id, nextRevisionNumber]
    );

    await invalidateActiveSubmissionsForDocument(client, documentId);

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, document_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id, metadata
       ) VALUES ('document_lifecycle', $1, $2, $3, $4, $5, 'revision_restored', 'document', $6, $7::jsonb)`,
      [
        document.scope_type === 'workspace' ? document.workspace_id : null,
        documentId,
        targetRev.source_edition_id,
        user.id,
        actorLabel,
        documentId,
        JSON.stringify({
          revisionNumber: nextRevisionNumber,
          restoredFromRevisionId: targetRevisionId,
          contentDigest,
        }),
      ]
    );

    const fullDoc = await fetchDocumentWithMeta(client, documentId);
    const formattedRev = formatRevision(newRev);
    return {
      status: 201,
      body: {
        document: formatDocument(fullDoc),
        revision: formattedRev,
        currentRevision: formattedRev,
      },
    };
  });
}

module.exports = {
  UUID_RE,
  VALID_COLLECTIONS,
  VALID_SCOPES,
  formatDocument,
  formatRevision,
  listDocuments,
  createDocument,
  getDocument,
  commitRevision,
  listRevisions,
  restoreRevision,
};
