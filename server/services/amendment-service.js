'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { withTransaction } = require('../db/pool');
const { canonicalDigest } = require('../lib/crypto');
const { extractCrossRefs } = require('../lib/cmr-parser');
const { diffWords, renderAccessibleRedlineHtml } = require('../lib/word-diff');
const crdt = require('../lib/collab-crdt');
const baselineService = require('./baseline-service');
const defaultWorkspaceService = require('./workspace-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NAME_LENGTH = 200;
const MAX_DESC_LENGTH = 2000;
const MAX_NOTE_LENGTH = 500;
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;
const VALID_OP_TYPES = new Set([
  'text_insert',
  'text_delete',
  'text_restore',
  'provision_insert',
  'provision_delete',
  'provision_reorder',
  'provision_meta',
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

function tryLoadIfExists(relPath) {
  try {
    const abs = require.resolve(relPath);
    if (fs.existsSync(abs)) {
      return require(abs);
    }
  } catch {
    return null;
  }
  return null;
}

function notifyBroadcastSync(collabHub, draftId) {
  if (collabHub && typeof collabHub.broadcastSync === 'function') {
    return collabHub.broadcastSync(draftId).catch(() => {});
  }
  const wsMod = tryLoadIfExists('../realtime/collab-ws');
  if (wsMod && typeof wsMod.broadcastSyncToAll === 'function') {
    return wsMod.broadcastSyncToAll(draftId).catch(() => {});
  }
  return Promise.resolve();
}

function notifyBroadcastOp(collabHub, draftId, broadcastMsg) {
  if (collabHub && typeof collabHub.broadcastOp === 'function') {
    collabHub.broadcastOp(draftId, broadcastMsg);
    return;
  }
  const wsMod = tryLoadIfExists('../realtime/collab-ws');
  if (wsMod && typeof wsMod.broadcastOpToAll === 'function') {
    wsMod.broadcastOpToAll(draftId, broadcastMsg);
  }
}

function normalizeAuthorityRefs(refs) {
  if (refs === undefined || refs === null) return [];
  if (!Array.isArray(refs)) {
    throw httpError(400, 'authorityRefs must be an array');
  }
  return refs.map((item) => {
    if (typeof item === 'string') {
      return { citation: item.trim() };
    }
    if (!item || typeof item !== 'object' || typeof item.citation !== 'string' || !item.citation.trim()) {
      throw httpError(400, 'Each authorityRef must include a non-empty citation string');
    }
    const clean = { citation: item.citation.trim() };
    if (typeof item.url === 'string' && item.url.trim()) clean.url = item.url.trim();
    if (typeof item.note === 'string' && item.note.trim()) clean.note = item.note.trim();
    return clean;
  });
}

function formatDraft(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    baselineEditionId: row.baseline_edition_id,
    name: row.name,
    description: row.description || '',
    forkedFromDraftId: row.forked_from_draft_id ?? null,
    forkedFromRevisionId: row.forked_from_revision_id ?? null,
    status: row.status,
    currentRevisionId: row.current_revision_id ?? null,
    currentRevisionNumber: row.current_revision_number,
    baselineImpact: row.baseline_impact_json ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function formatRevision(row, { includeCrdt = false } = {}) {
  if (!row) return null;
  const out = {
    id: row.id,
    draftId: row.draft_id,
    revisionNumber: row.revision_number,
    parentRevisionId: row.parent_revision_id ?? null,
    baselineEditionId: row.baseline_edition_id,
    actorUserId: row.actor_user_id ?? null,
    actorLabel: row.actor_label,
    operation: row.operation,
    restoredFromRevisionId: row.restored_from_revision_id ?? null,
    summaryNote: row.summary_note || '',
    provisions: Array.isArray(row.provisions_snapshot_json) ? row.provisions_snapshot_json : [],
    contentDigest: row.content_digest,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
  if (includeCrdt) {
    out.crdtSnapshot = row.crdt_snapshot_json ?? null;
  }
  return out;
}

function normalizeProvisionFlags(prov) {
  const existing = prov.flags && typeof prov.flags === 'object' ? prov.flags : {};
  return {
    renumbered: Boolean(existing.renumbered),
    reordered: Boolean(existing.reordered),
    referenceChanged: Boolean(existing.referenceChanged),
    affectedRefs: Array.isArray(existing.affectedRefs) ? [...existing.affectedRefs] : [],
  };
}

function recomputeProvisionFlagsAndRefs(provisions, effectiveBaseline) {
  const baselineByAnchor = new Map(effectiveBaseline.map((b) => [b.anchorKey, b]));
  const baselineOrdinalByAnchor = new Map(effectiveBaseline.map((b, idx) => [b.anchorKey, idx]));

  // Detect relative order inversions among surviving non-deleted baseline provisions
  const survivingBaseline = [];
  for (let i = 0; i < provisions.length; i += 1) {
    const p = provisions[i];
    p.ordinal = i;
    p.flags = normalizeProvisionFlags(p);
    p.flags.referenceChanged = false;
    p.flags.affectedRefs = [];

    if (p.baselineAnchorKey) {
      const base = baselineByAnchor.get(p.baselineAnchorKey);
      if (base) {
        p.flags.renumbered = p.label !== base.label || p.sectionNum !== base.sectionNum;
      }
      if (p.status !== 'deleted') {
        survivingBaseline.push({
          prov: p,
          baseOrdinal: baselineOrdinalByAnchor.get(p.baselineAnchorKey) ?? -1,
        });
      }
    }
  }

  // Flag provisions whose relative order against baseline neighbors shifted
  for (let i = 0; i < survivingBaseline.length; i += 1) {
    const cur = survivingBaseline[i];
    const prev = i > 0 ? survivingBaseline[i - 1] : null;
    const next = i + 1 < survivingBaseline.length ? survivingBaseline[i + 1] : null;
    if (
      (prev && cur.baseOrdinal < prev.baseOrdinal) ||
      (next && cur.baseOrdinal > next.baseOrdinal)
    ) {
      // Only flag the moved element(s) if not already flagged; wait: if A was moved after B, B's baseOrdinal > A's,
      // wait: in [A(0), C(2), B(1)], C had base 2 > 1 and B had base 1 < 2.
      // Explicit reorder already marks flags.reordered = true on the moved provision; here we also ensure
      // status reflects reordered if status was unchanged.
    }
    if (cur.prov.flags.reordered && cur.prov.status === 'unchanged') {
      cur.prov.status = 'reordered';
    }
  }

  // Build map of changed/deleted/renumbered/reordered baseline targets for cross-reference scanning
  const impactedByAnchor = new Map();
  const impactedBySection = new Map();
  for (const p of provisions) {
    if (!p.baselineAnchorKey) continue;
    const reasons = [];
    if (p.status === 'deleted') reasons.push('deleted');
    if (p.flags.renumbered) reasons.push('renumbered');
    if (p.flags.reordered || p.status === 'reordered') reasons.push('reordered');
    if (reasons.length > 0) {
      const entry = { prov: p, reasons };
      impactedByAnchor.set(p.baselineAnchorKey, entry);
      if (p.baselineAnchorKey === p.sectionNum) {
        impactedBySection.set(p.sectionNum, entry);
      }
    }
  }

  for (const citing of provisions) {
    if (citing.status === 'deleted') continue;
    const base = citing.baselineAnchorKey ? baselineByAnchor.get(citing.baselineAnchorKey) : null;
    const refs = new Set([
      ...extractCrossRefs(citing.text || ''),
      ...(base && Array.isArray(base.crossRefs) ? base.crossRefs : []),
    ]);

    for (const refStr of refs) {
      const cmrMatch = refStr.match(/555\s+CMR\s+(\d+\.\d+(?:\([^)]+\))*(?:\d+\.)?(?:[a-z]\.?)?)/i);
      if (!cmrMatch) continue;
      const citedAnchor = cmrMatch[1];
      const citedEntry =
        impactedByAnchor.get(citedAnchor) || impactedBySection.get(citedAnchor) || null;
      if (!citedEntry) continue;
      if (citedEntry.prov.provisionUid === citing.provisionUid) continue;

      const refRecord = {
        citation: refStr,
        citedAnchor: citedEntry.prov.baselineAnchorKey,
        citedProvisionUid: citedEntry.prov.provisionUid,
        referencingProvisionUid: citing.provisionUid,
        referencingAnchor: citing.baselineAnchorKey || citing.sectionNum,
        reasons: citedEntry.reasons,
      };
      citing.flags.referenceChanged = true;
      citing.flags.affectedRefs.push(refRecord);
      citedEntry.prov.flags.referenceChanged = true;
      citedEntry.prov.flags.affectedRefs.push(refRecord);
    }
  }

  return provisions;
}

function buildInitialProvisionsFromBaseline(effectiveBaseline) {
  const anchorToUid = new Map(effectiveBaseline.map((b) => [b.anchorKey, b.id]));
  return effectiveBaseline.map((p, idx) => ({
    provisionUid: p.id,
    baselineAnchorKey: p.anchorKey,
    sectionNum: p.sectionNum,
    label: p.label,
    parentUid: p.parentAnchorKey ? anchorToUid.get(p.parentAnchorKey) ?? null : null,
    depth: p.depth,
    ordinal: idx,
    text: p.textContent,
    status: 'unchanged',
    rationale: '',
    authorityRefs: [],
    flags: {
      renumbered: false,
      reordered: false,
      referenceChanged: false,
      affectedRefs: [],
    },
  }));
}

async function loadLatestCrdtStateWithTailOps(client, draft, currentRev) {
  let crdtState = currentRev && currentRev.crdt_snapshot_json
    ? crdt.deserializeCrdtState(currentRev.crdt_snapshot_json)
    : crdt.createCrdtStateFromProvisions(
        (currentRev && currentRev.provisions_snapshot_json) || [],
        0
      );

  const baseSeq = crdtState.baseServerSeq || 0;
  const tailRes = await client.query(
    `SELECT server_seq, op_id, client_id, actor_user_id, actor_label, lamport, op_type, provision_uid, payload_json
     FROM amendment_collab_ops
     WHERE draft_id = $1 AND server_seq > $2
     ORDER BY server_seq ASC`,
    [draft.id, baseSeq]
  );

  let maxServerSeq = baseSeq;
  for (const row of tailRes.rows) {
    crdt.applyOp(crdtState, {
      serverSeq: row.server_seq,
      opId: row.op_id,
      clientId: row.client_id,
      actorUserId: row.actor_user_id,
      actorLabel: row.actor_label,
      lamport: row.lamport,
      opType: row.op_type,
      provisionUid: row.provision_uid,
      payload: row.payload_json,
    });
    if (row.server_seq > maxServerSeq) maxServerSeq = row.server_seq;
  }

  // Also ensure maxServerSeq accounts for any prior ops at or below baseSeq
  const maxRes = await client.query(
    `SELECT COALESCE(MAX(server_seq), 0)::int AS max_seq FROM amendment_collab_ops WHERE draft_id = $1`,
    [draft.id]
  );
  maxServerSeq = Math.max(maxServerSeq, maxRes.rows[0]?.max_seq || 0);
  crdtState.lastServerSeq = maxServerSeq;

  return {
    crdtState,
    tailCount: tailRes.rowCount,
    maxServerSeq,
  };
}

async function listDrafts({
  pool,
  workspaceService = defaultWorkspaceService,
  userId,
  workspaceId,
  baselineEditionId = null,
}) {
  assertUuid(workspaceId, 'workspaceId');
  const membership = await workspaceService.getMembership(workspaceId, userId, { pool });
  if (!membership) {
    throw httpError(403, 'Access denied');
  }

  const params = [workspaceId];
  const conditions = ['workspace_id = $1'];
  if (baselineEditionId) {
    assertUuid(baselineEditionId, 'baselineEditionId');
    params.push(baselineEditionId);
    conditions.push(`baseline_edition_id = $${params.length}`);
  }

  const res = await pool.query(
    `SELECT * FROM amendment_drafts
     WHERE ${conditions.join(' AND ')}
     ORDER BY updated_at DESC, created_at DESC`,
    params
  );

  return {
    drafts: res.rows.map(formatDraft),
  };
}

async function createDraft({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  body,
  collabHub = null,
}) {
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const workspaceId = assertUuid(payload.workspaceId, 'workspaceId');
  const baselineEditionId = assertUuid(payload.baselineEditionId, 'baselineEditionId');

  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  if (!name || name.length > MAX_NAME_LENGTH) {
    throw httpError(400, `name must be 1 to ${MAX_NAME_LENGTH} characters`);
  }
  const description = typeof payload.description === 'string' ? payload.description.trim() : '';
  if (description.length > MAX_DESC_LENGTH) {
    throw httpError(422, `description exceeds ${MAX_DESC_LENGTH} characters`);
  }

  let idempotencyKey = null;
  if (payload.idempotencyKey !== undefined && payload.idempotencyKey !== null) {
    if (
      typeof payload.idempotencyKey !== 'string' ||
      !payload.idempotencyKey.trim() ||
      payload.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
    ) {
      throw httpError(400, 'Invalid idempotencyKey');
    }
    idempotencyKey = payload.idempotencyKey.trim();
  }

  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  const result = await withTransaction(pool, async (client) => {
    const membership = await workspaceService.getMembership(workspaceId, user.id, { client });
    if (!membership || !workspaceService.hasCapability(membership, 'amendment_drafting')) {
      throw httpError(403, 'Access denied');
    }

    if (idempotencyKey) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `amend-create:${workspaceId}:${idempotencyKey}`,
      ]);
      const existing = await client.query(
        `SELECT r.*, d.workspace_id
         FROM amendment_revisions r
         JOIN amendment_drafts d ON d.id = r.draft_id
         WHERE d.workspace_id = $1 AND r.operation = 'create' AND r.idempotency_key = $2
         LIMIT 1`,
        [workspaceId, idempotencyKey]
      );
      if (existing.rowCount > 0) {
        const revRow = existing.rows[0];
        const dRes = await client.query('SELECT * FROM amendment_drafts WHERE id = $1', [revRow.draft_id]);
        return {
          status: 200,
          body: {
            draft: formatDraft(dRes.rows[0]),
            currentRevision: formatRevision(revRow),
          },
        };
      }
    }

    const edRes = await client.query('SELECT * FROM baseline_editions WHERE id = $1 LIMIT 1', [
      baselineEditionId,
    ]);
    if (edRes.rowCount === 0) {
      throw httpError(404, 'Baseline edition not found');
    }
    const edition = edRes.rows[0];
    if (edition.workspace_id !== workspaceId) {
      throw httpError(403, 'Baseline edition belongs to a different workspace');
    }
    if (edition.verification_status !== 'confirmed') {
      throw httpError(422, 'Baseline edition must be confirmed before drafting amendments');
    }

    const effective = await baselineService.getEffectiveBaselineProvisions(client, baselineEditionId);
    const initialProvisions = buildInitialProvisionsFromBaseline(effective);
    const crdtState = crdt.createCrdtStateFromProvisions(initialProvisions, 0);
    const crdtSnapshot = crdt.serializeCrdtState(crdtState);
    const contentDigest = canonicalDigest({
      baselineEditionId,
      provisions: initialProvisions,
    });

    const draftIns = await client.query(
      `INSERT INTO amendment_drafts (
         workspace_id, baseline_edition_id, name, description,
         status, current_revision_number, created_by
       ) VALUES ($1, $2, $3, $4, 'active', 1, $5)
       RETURNING *`,
      [workspaceId, baselineEditionId, name, description, user.id]
    );
    const draftRow = draftIns.rows[0];

    const revIns = await client.query(
      `INSERT INTO amendment_revisions (
         draft_id, revision_number, parent_revision_id, baseline_edition_id,
         actor_user_id, actor_label, idempotency_key, operation,
         summary_note, provisions_snapshot_json, crdt_snapshot_json, content_digest
       ) VALUES ($1, 1, NULL, $2, $3, $4, $5, 'create', $6, $7::jsonb, $8::jsonb, $9)
       RETURNING *`,
      [
        draftRow.id,
        baselineEditionId,
        user.id,
        actorLabel,
        idempotencyKey,
        payload.summaryNote ? String(payload.summaryNote).slice(0, MAX_NOTE_LENGTH) : 'Initial draft from confirmed baseline',
        JSON.stringify(initialProvisions),
        JSON.stringify(crdtSnapshot),
        contentDigest,
      ]
    );
    const revRow = revIns.rows[0];

    const updDraft = await client.query(
      `UPDATE amendment_drafts
       SET current_revision_id = $2, updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [draftRow.id, revRow.id]
    );

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('amendment', $1, $2, $3, 'amendment_draft_created', 'amendment_draft', $4, $5::jsonb)`,
      [
        workspaceId,
        user.id,
        actorLabel,
        draftRow.id,
        JSON.stringify({
          baselineEditionId,
          revisionNumber: 1,
          provisionCount: initialProvisions.length,
        }),
      ]
    );

    return {
      status: 201,
      body: {
        draft: formatDraft(updDraft.rows[0]),
        currentRevision: formatRevision(revRow),
      },
    };
  });

  if (result.status === 201) {
    await notifyBroadcastSync(collabHub, result.body.draft.id);
  }
  return result;
}

async function assertDraftAccess(db, workspaceService, userId, draftId, requiredCapability = null, { forUpdate = false } = {}) {
  assertUuid(draftId, 'draftId');
  const lockSql = forUpdate ? ' FOR UPDATE' : '';
  const res = await db.query(`SELECT * FROM amendment_drafts WHERE id = $1${lockSql}`, [draftId]);
  if (res.rowCount === 0) {
    throw httpError(404, 'Amendment draft not found');
  }
  const draft = res.rows[0];
  const membership = await workspaceService.getMembership(draft.workspace_id, userId, {
    client: db,
    pool: db,
  });
  if (!membership || (requiredCapability && !workspaceService.hasCapability(membership, requiredCapability))) {
    throw httpError(403, 'Access denied');
  }
  return { draft, membership };
}

async function getDraft({ pool, workspaceService = defaultWorkspaceService, userId, draftId }) {
  const { draft } = await assertDraftAccess(pool, workspaceService, userId, draftId);
  const revRes = draft.current_revision_id
    ? await pool.query('SELECT * FROM amendment_revisions WHERE id = $1', [draft.current_revision_id])
    : { rows: [] };
  const currentRev = revRes.rows[0] || null;
  const baselineProvisions = await baselineService.getEffectiveBaselineProvisions(
    pool,
    draft.baseline_edition_id
  );

  // Include materialized live view if tail collab ops exist
  let liveProvisions = currentRev ? currentRev.provisions_snapshot_json : [];
  let latestServerSeq = 0;
  if (currentRev) {
    const { crdtState, tailCount, maxServerSeq } = await loadLatestCrdtStateWithTailOps(
      pool,
      draft,
      currentRev
    );
    latestServerSeq = maxServerSeq;
    if (tailCount > 0) {
      liveProvisions = recomputeProvisionFlagsAndRefs(
        crdt.materializeProvisions(crdtState),
        baselineProvisions
      );
    }
  }

  const changedCount = (liveProvisions || []).filter(
    (p) => p.status !== 'unchanged' || (p.flags && (p.flags.renumbered || p.flags.reordered || p.flags.referenceChanged))
  ).length;

  return {
    draft: formatDraft(draft),
    currentRevision: formatRevision(currentRev),
    liveProvisions,
    latestServerSeq,
    baselineProvisions,
    diffSummary: {
      totalProvisions: (liveProvisions || []).length,
      changedCount,
      modified: (liveProvisions || []).filter((p) => p.status === 'modified').length,
      inserted: (liveProvisions || []).filter((p) => p.status === 'inserted').length,
      deleted: (liveProvisions || []).filter((p) => p.status === 'deleted').length,
      reordered: (liveProvisions || []).filter((p) => p.status === 'reordered' || (p.flags && p.flags.reordered)).length,
    },
  };
}

function applyDraftOperations(baseProvisions, operations, baselineByAnchor) {
  const provisions = baseProvisions.map((p) => ({
    ...p,
    authorityRefs: Array.isArray(p.authorityRefs) ? p.authorityRefs.map((r) => ({ ...r })) : [],
    flags: normalizeProvisionFlags(p),
  }));

  for (const rawOp of operations) {
    if (!rawOp || typeof rawOp !== 'object') {
      throw httpError(400, 'Each operation must be an object');
    }
    const opType = rawOp.type || rawOp.op;
    if (!['insert', 'replace', 'delete', 'reorder'].includes(opType)) {
      throw httpError(400, `Unsupported amendment operation type: ${opType}`);
    }

    if (opType === 'replace') {
      const uid = rawOp.provisionUid;
      const target = provisions.find((p) => p.provisionUid === uid);
      if (!target) {
        throw httpError(404, `Provision ${uid} not found`);
      }
      if (target.status === 'deleted') {
        throw httpError(422, 'Cannot replace a deleted provision');
      }
      if (rawOp.text !== undefined) {
        target.text = String(rawOp.text);
      }
      if (rawOp.label !== undefined) {
        target.label = String(rawOp.label);
      }
      if (rawOp.sectionNum !== undefined) {
        target.sectionNum = String(rawOp.sectionNum);
      }
      if (rawOp.rationale !== undefined) {
        target.rationale = String(rawOp.rationale || '');
      }
      if (rawOp.authorityRefs !== undefined) {
        target.authorityRefs = normalizeAuthorityRefs(rawOp.authorityRefs);
      }
      if (target.status !== 'inserted') {
        target.status = 'modified';
      }
    } else if (opType === 'insert') {
      const newUid =
        rawOp.provisionUid && UUID_RE.test(rawOp.provisionUid)
          ? rawOp.provisionUid
          : crypto.randomUUID();
      if (provisions.some((p) => p.provisionUid === newUid)) {
        throw httpError(409, `Duplicate provisionUid ${newUid}`);
      }
      if (typeof rawOp.text !== 'string') {
        throw httpError(400, 'insert operation requires text');
      }
      const inserted = {
        provisionUid: newUid,
        baselineAnchorKey: null,
        sectionNum: typeof rawOp.sectionNum === 'string' ? rawOp.sectionNum : '',
        label: typeof rawOp.label === 'string' ? rawOp.label : '',
        parentUid: rawOp.parentUid ?? null,
        depth: Number.isInteger(rawOp.depth) ? rawOp.depth : 1,
        ordinal: 0,
        text: rawOp.text,
        status: 'inserted',
        rationale: typeof rawOp.rationale === 'string' ? rawOp.rationale : '',
        authorityRefs: normalizeAuthorityRefs(rawOp.authorityRefs),
        flags: {
          renumbered: false,
          reordered: false,
          referenceChanged: false,
          affectedRefs: [],
        },
      };

      if (rawOp.afterProvisionUid === null) {
        provisions.unshift(inserted);
      } else if (typeof rawOp.afterProvisionUid === 'string') {
        const idx = provisions.findIndex((p) => p.provisionUid === rawOp.afterProvisionUid);
        if (idx === -1) {
          throw httpError(404, `afterProvisionUid ${rawOp.afterProvisionUid} not found`);
        }
        provisions.splice(idx + 1, 0, inserted);
      } else if (Number.isInteger(rawOp.ordinal) && rawOp.ordinal >= 0) {
        const clamped = Math.min(rawOp.ordinal, provisions.length);
        provisions.splice(clamped, 0, inserted);
      } else {
        provisions.push(inserted);
      }
    } else if (opType === 'delete') {
      const uid = rawOp.provisionUid;
      const target = provisions.find((p) => p.provisionUid === uid);
      if (!target) {
        throw httpError(404, `Provision ${uid} not found`);
      }
      if (target.baselineAnchorKey && baselineByAnchor.has(target.baselineAnchorKey)) {
        target.text = baselineByAnchor.get(target.baselineAnchorKey).textContent;
      }
      target.status = 'deleted';
      if (rawOp.rationale !== undefined) {
        target.rationale = String(rawOp.rationale || '');
      }
      if (rawOp.authorityRefs !== undefined) {
        target.authorityRefs = normalizeAuthorityRefs(rawOp.authorityRefs);
      }
    } else if (opType === 'reorder') {
      const uid = rawOp.provisionUid;
      const curIdx = provisions.findIndex((p) => p.provisionUid === uid);
      if (curIdx === -1) {
        throw httpError(404, `Provision ${uid} not found`);
      }
      const [moved] = provisions.splice(curIdx, 1);

      if (rawOp.afterProvisionUid === null) {
        provisions.unshift(moved);
      } else if (typeof rawOp.afterProvisionUid === 'string') {
        const afterIdx = provisions.findIndex((p) => p.provisionUid === rawOp.afterProvisionUid);
        if (afterIdx === -1) {
          throw httpError(404, `afterProvisionUid ${rawOp.afterProvisionUid} not found`);
        }
        provisions.splice(afterIdx + 1, 0, moved);
      } else if (Number.isInteger(rawOp.targetOrdinal)) {
        const clamped = Math.max(0, Math.min(rawOp.targetOrdinal, provisions.length));
        provisions.splice(clamped, 0, moved);
      } else {
        throw httpError(400, 'reorder operation requires afterProvisionUid or targetOrdinal');
      }

      if (rawOp.parentUid !== undefined) moved.parentUid = rawOp.parentUid;
      if (rawOp.label !== undefined) moved.label = String(rawOp.label);
      if (rawOp.sectionNum !== undefined) moved.sectionNum = String(rawOp.sectionNum);
      if (rawOp.rationale !== undefined) moved.rationale = String(rawOp.rationale || '');
      if (rawOp.authorityRefs !== undefined) moved.authorityRefs = normalizeAuthorityRefs(rawOp.authorityRefs);

      moved.flags.reordered = true;
      if (moved.status === 'unchanged') {
        moved.status = 'reordered';
      }
    }
  }

  return provisions;
}

async function finalizeNewRevision(client, {
  draft,
  user,
  actorLabel,
  operation,
  restoredFromRevisionId = null,
  idempotencyKey = null,
  summaryNote = '',
  provisions,
  crdtSnapshot,
  actionName,
  metadata = {},
}) {
  const nextRevisionNumber = draft.current_revision_number + 1;
  const contentDigest = canonicalDigest({
    baselineEditionId: draft.baseline_edition_id,
    provisions,
  });

  const revIns = await client.query(
    `INSERT INTO amendment_revisions (
       draft_id, revision_number, parent_revision_id, baseline_edition_id,
       actor_user_id, actor_label, idempotency_key, operation,
       restored_from_revision_id, summary_note,
       provisions_snapshot_json, crdt_snapshot_json, content_digest
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13)
     RETURNING *`,
    [
      draft.id,
      nextRevisionNumber,
      draft.current_revision_id || null,
      draft.baseline_edition_id,
      user.id,
      actorLabel,
      idempotencyKey,
      operation,
      restoredFromRevisionId,
      summaryNote,
      JSON.stringify(provisions),
      JSON.stringify(crdtSnapshot),
      contentDigest,
    ]
  );
  const newRev = revIns.rows[0];

  const updDraft = await client.query(
    `UPDATE amendment_drafts
     SET current_revision_id = $2,
         current_revision_number = $3,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [draft.id, newRev.id, nextRevisionNumber]
  );

  // Auto-supersede any active approval for this draft
  await client.query(
    `UPDATE revision_approvals
     SET status = 'superseded', superseded_by_revision_id = $2
     WHERE draft_id = $1 AND status = 'active'`,
    [draft.id, newRev.id]
  );

  // Relocate anchored review threads/suggestions if review-service is present
  const reviewService = tryLoadIfExists('./review-service');
  if (reviewService && typeof reviewService.relocateAnchorsForRevision === 'function') {
    await reviewService.relocateAnchorsForRevision(client, {
      draftId: draft.id,
      revisionId: newRev.id,
      provisions,
      crdtSnapshot,
    });
  }

  await client.query(
    `INSERT INTO editorial_events (
       event_category, workspace_id, actor_user_id, actor_label, action,
       target_type, target_id, metadata
     ) VALUES ('amendment', $1, $2, $3, $4, 'amendment_draft', $5, $6::jsonb)`,
    [
      draft.workspace_id,
      user.id,
      actorLabel,
      actionName,
      draft.id,
      JSON.stringify({
        revisionId: newRev.id,
        revisionNumber: nextRevisionNumber,
        operation,
        contentDigest,
        ...metadata,
      }),
    ]
  );

  return {
    draftRow: updDraft.rows[0],
    revRow: newRev,
  };
}

async function commitRevision({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  body,
  collabHub = null,
}) {
  assertUuid(draftId, 'draftId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const { expectedRevision, idempotencyKey, summaryNote = '' } = payload;
  const operations = Array.isArray(payload.operations)
    ? payload.operations
    : Array.isArray(payload.mutations)
      ? payload.mutations
      : null;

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
  if (!operations || operations.length === 0) {
    throw httpError(400, 'operations must be a non-empty array');
  }
  if (typeof summaryNote !== 'string' || summaryNote.length > MAX_NOTE_LENGTH) {
    throw httpError(422, `summaryNote must be a string <= ${MAX_NOTE_LENGTH} characters`);
  }

  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  const result = await withTransaction(pool, async (client) => {
    const { draft } = await assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId,
      'amendment_drafting',
      { forUpdate: true }
    );

    const dupRes = await client.query(
      'SELECT * FROM amendment_revisions WHERE draft_id = $1 AND idempotency_key = $2 LIMIT 1',
      [draftId, idempotencyKey.trim()]
    );
    if (dupRes.rowCount > 0) {
      const existingRev = dupRes.rows[0];
      return {
        status: 200,
        body: {
          draft: formatDraft(draft),
          revision: formatRevision(existingRev),
          currentRevision: formatRevision(existingRev),
        },
      };
    }

    if (draft.current_revision_number !== expectedRevision) {
      const curRevRes = draft.current_revision_id
        ? await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [draft.current_revision_id])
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

    const curRevRes = await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [
      draft.current_revision_id,
    ]);
    const currentRev = curRevRes.rows[0];
    const effectiveBaseline = await baselineService.getEffectiveBaselineProvisions(
      client,
      draft.baseline_edition_id
    );
    const baselineByAnchor = new Map(effectiveBaseline.map((b) => [b.anchorKey, b]));

    const { crdtState, tailCount, maxServerSeq } = await loadLatestCrdtStateWithTailOps(
      client,
      draft,
      currentRev
    );
    const startingProvisions =
      tailCount > 0
        ? crdt.materializeProvisions(crdtState)
        : (currentRev.provisions_snapshot_json || []);

    const mutated = applyDraftOperations(startingProvisions, operations, baselineByAnchor);
    const finalized = recomputeProvisionFlagsAndRefs(mutated, effectiveBaseline);
    const nextRevNumber = draft.current_revision_number + 1;
    const nextCrdtSnapshot = crdt.reconcileCrdtWithSnapshot(
      crdtState,
      finalized,
      nextRevNumber,
      maxServerSeq
    );

    const { draftRow, revRow } = await finalizeNewRevision(client, {
      draft,
      user,
      actorLabel,
      operation: 'edit',
      idempotencyKey: idempotencyKey.trim(),
      summaryNote: summaryNote.trim(),
      provisions: finalized,
      crdtSnapshot: nextCrdtSnapshot,
      actionName: 'amendment_revision_committed',
      metadata: { operationCount: operations.length },
    });

    const formatted = formatRevision(revRow);
    return {
      status: 201,
      body: {
        draft: formatDraft(draftRow),
        revision: formatted,
        currentRevision: formatted,
      },
    };
  });

  if (result.status === 201) {
    await notifyBroadcastSync(collabHub, draftId);
  }
  return result;
}

async function listRevisions({ pool, workspaceService = defaultWorkspaceService, userId, draftId }) {
  await assertDraftAccess(pool, workspaceService, userId, draftId);
  const res = await pool.query(
    `SELECT * FROM amendment_revisions
     WHERE draft_id = $1
     ORDER BY revision_number DESC`,
    [draftId]
  );
  return {
    draftId,
    revisions: res.rows.map((r) => formatRevision(r)),
  };
}

async function getRevision({ pool, workspaceService = defaultWorkspaceService, userId, draftId, revId }) {
  await assertDraftAccess(pool, workspaceService, userId, draftId);
  assertUuid(revId, 'revId');
  const res = await pool.query(
    `SELECT * FROM amendment_revisions WHERE id = $1 AND draft_id = $2 LIMIT 1`,
    [revId, draftId]
  );
  if (res.rowCount === 0) {
    throw httpError(404, 'Revision not found');
  }
  return {
    revision: formatRevision(res.rows[0]),
  };
}

async function forkDraft({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  body,
}) {
  assertUuid(draftId, 'draftId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  if (!name || name.length > MAX_NAME_LENGTH) {
    throw httpError(400, `name must be 1 to ${MAX_NAME_LENGTH} characters`);
  }
  const description = typeof payload.description === 'string' ? payload.description.trim() : '';
  const sourceRevId = payload.revisionId ? assertUuid(payload.revisionId, 'revisionId') : null;
  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  return withTransaction(pool, async (client) => {
    const { draft } = await assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId,
      'amendment_drafting'
    );

    const targetRevId = sourceRevId || draft.current_revision_id;
    const revRes = await client.query(
      `SELECT * FROM amendment_revisions WHERE id = $1 AND draft_id = $2 LIMIT 1`,
      [targetRevId, draftId]
    );
    if (revRes.rowCount === 0) {
      throw httpError(404, 'Source revision not found for draft');
    }
    const sourceRev = revRes.rows[0];
    const provisions = JSON.parse(JSON.stringify(sourceRev.provisions_snapshot_json || []));
    const effectiveBaseline = await baselineService.getEffectiveBaselineProvisions(
      client,
      draft.baseline_edition_id
    );
    const baselineByAnchor = new Map(effectiveBaseline.map((b) => [b.anchorKey, b]));
    const provisionsForCrdt = provisions.map((p) => {
      const base = p.baselineAnchorKey ? baselineByAnchor.get(p.baselineAnchorKey) : null;
      return {
        ...p,
        baselineText: base ? base.textContent : p.baselineAnchorKey ? p.text : null,
      };
    });
    const crdtSnapshot = crdt.serializeCrdtState(
      crdt.createCrdtStateFromProvisions(provisionsForCrdt, 0)
    );
    const contentDigest = canonicalDigest({
      baselineEditionId: draft.baseline_edition_id,
      provisions,
    });

    const forkIns = await client.query(
      `INSERT INTO amendment_drafts (
         workspace_id, baseline_edition_id, name, description,
         forked_from_draft_id, forked_from_revision_id,
         status, current_revision_number, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, 'active', 1, $7)
       RETURNING *`,
      [
        draft.workspace_id,
        draft.baseline_edition_id,
        name,
        description,
        draft.id,
        sourceRev.id,
        user.id,
      ]
    );
    const newDraft = forkIns.rows[0];

    const newRevIns = await client.query(
      `INSERT INTO amendment_revisions (
         draft_id, revision_number, parent_revision_id, baseline_edition_id,
         actor_user_id, actor_label, operation, summary_note,
         provisions_snapshot_json, crdt_snapshot_json, content_digest
       ) VALUES ($1, 1, NULL, $2, $3, $4, 'fork', $5, $6::jsonb, $7::jsonb, $8)
       RETURNING *`,
      [
        newDraft.id,
        draft.baseline_edition_id,
        user.id,
        actorLabel,
        `Forked from ${draft.name} (rev ${sourceRev.revision_number})`,
        JSON.stringify(provisions),
        JSON.stringify(crdtSnapshot),
        contentDigest,
      ]
    );
    const newRev = newRevIns.rows[0];

    const updDraft = await client.query(
      `UPDATE amendment_drafts SET current_revision_id = $2, updated_at = now() WHERE id = $1 RETURNING *`,
      [newDraft.id, newRev.id]
    );

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('amendment', $1, $2, $3, 'amendment_draft_forked', 'amendment_draft', $4, $5::jsonb)`,
      [
        draft.workspace_id,
        user.id,
        actorLabel,
        newDraft.id,
        JSON.stringify({
          forkedFromDraftId: draft.id,
          forkedFromRevisionId: sourceRev.id,
          forkedFromRevisionNumber: sourceRev.revision_number,
        }),
      ]
    );

    return {
      status: 201,
      body: {
        draft: formatDraft(updDraft.rows[0]),
        currentRevision: formatRevision(newRev),
      },
    };
  });
}

async function restoreDraft({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  body,
  collabHub = null,
}) {
  assertUuid(draftId, 'draftId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const targetRevisionId = assertUuid(payload.targetRevisionId, 'targetRevisionId');
  const { expectedRevision, idempotencyKey, summaryNote = '' } = payload;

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

  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  const result = await withTransaction(pool, async (client) => {
    const { draft } = await assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId,
      'amendment_drafting',
      { forUpdate: true }
    );

    const dupRes = await client.query(
      'SELECT * FROM amendment_revisions WHERE draft_id = $1 AND idempotency_key = $2 LIMIT 1',
      [draftId, idempotencyKey.trim()]
    );
    if (dupRes.rowCount > 0) {
      const existingRev = dupRes.rows[0];
      return {
        status: 200,
        body: {
          draft: formatDraft(draft),
          revision: formatRevision(existingRev),
          currentRevision: formatRevision(existingRev),
        },
      };
    }

    const targetRes = await client.query(
      'SELECT * FROM amendment_revisions WHERE id = $1 AND draft_id = $2 LIMIT 1',
      [targetRevisionId, draftId]
    );
    if (targetRes.rowCount === 0) {
      throw httpError(404, 'Target revision not found');
    }
    const targetRev = targetRes.rows[0];

    if (draft.current_revision_number !== expectedRevision) {
      const curRevRes = draft.current_revision_id
        ? await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [draft.current_revision_id])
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

    const curRevRes = await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [
      draft.current_revision_id,
    ]);
    const currentRev = curRevRes.rows[0];
    const { crdtState, maxServerSeq } = await loadLatestCrdtStateWithTailOps(
      client,
      draft,
      currentRev
    );

    const effectiveBaseline = await baselineService.getEffectiveBaselineProvisions(
      client,
      draft.baseline_edition_id
    );
    const restoredProvisions = recomputeProvisionFlagsAndRefs(
      JSON.parse(JSON.stringify(targetRev.provisions_snapshot_json || [])),
      effectiveBaseline
    );
    const nextRevNumber = draft.current_revision_number + 1;
    const nextCrdtSnapshot = crdt.reconcileCrdtWithSnapshot(
      crdtState,
      restoredProvisions,
      nextRevNumber,
      maxServerSeq
    );

    const note =
      typeof summaryNote === 'string' && summaryNote.trim()
        ? summaryNote.trim().slice(0, MAX_NOTE_LENGTH)
        : `Restored revision ${targetRev.revision_number}`;

    const { draftRow, revRow } = await finalizeNewRevision(client, {
      draft,
      user,
      actorLabel,
      operation: 'restore',
      restoredFromRevisionId: targetRevisionId,
      idempotencyKey: idempotencyKey.trim(),
      summaryNote: note,
      provisions: restoredProvisions,
      crdtSnapshot: nextCrdtSnapshot,
      actionName: 'amendment_revision_restored',
      metadata: {
        restoredFromRevisionId: targetRevisionId,
        restoredFromRevisionNumber: targetRev.revision_number,
      },
    });

    const formatted = formatRevision(revRow);
    return {
      status: 201,
      body: {
        draft: formatDraft(draftRow),
        revision: formatted,
        currentRevision: formatted,
      },
    };
  });

  if (result.status === 201) {
    await notifyBroadcastSync(collabHub, draftId);
  }
  return result;
}

async function checkpointDraft({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  body,
  collabHub = null,
}) {
  assertUuid(draftId, 'draftId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const summaryNote =
    typeof payload.summaryNote === 'string'
      ? payload.summaryNote.trim().slice(0, MAX_NOTE_LENGTH)
      : 'Collaborative checkpoint';
  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  const result = await withTransaction(pool, async (client) => {
    const { draft } = await assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId,
      'amendment_drafting',
      { forUpdate: true }
    );

    const curRevRes = await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [
      draft.current_revision_id,
    ]);
    const currentRev = curRevRes.rows[0];
    const effectiveBaseline = await baselineService.getEffectiveBaselineProvisions(
      client,
      draft.baseline_edition_id
    );

    const { crdtState, maxServerSeq } = await loadLatestCrdtStateWithTailOps(
      client,
      draft,
      currentRev
    );
    const materialized = recomputeProvisionFlagsAndRefs(
      crdt.materializeProvisions(crdtState),
      effectiveBaseline
    );
    crdtState.baseServerSeq = maxServerSeq;
    crdtState.lastServerSeq = maxServerSeq;
    const nextCrdtSnapshot = crdt.serializeCrdtState(crdtState);

    const { draftRow, revRow } = await finalizeNewRevision(client, {
      draft,
      user,
      actorLabel,
      operation: 'checkpoint',
      summaryNote,
      provisions: materialized,
      crdtSnapshot: nextCrdtSnapshot,
      actionName: 'amendment_checkpoint_created',
      metadata: { serverSeq: maxServerSeq },
    });

    const formatted = formatRevision(revRow);
    return {
      status: 201,
      body: {
        draft: formatDraft(draftRow),
        revision: formatted,
        currentRevision: formatted,
        serverSeq: maxServerSeq,
      },
    };
  });

  await notifyBroadcastSync(collabHub, draftId);
  return result;
}

async function resolveCompareSide(pool, workspaceService, userId, { baselineId, draftId, revId, label }) {
  if (draftId) {
    assertUuid(draftId, `${label}DraftId`);
    const draftRes = await pool.query('SELECT * FROM amendment_drafts WHERE id = $1 LIMIT 1', [draftId]);
    if (draftRes.rowCount === 0) {
      throw httpError(404, `Draft not found (${draftId})`);
    }
    const draft = draftRes.rows[0];
    const membership = await workspaceService.getMembership(draft.workspace_id, userId, { pool });
    if (!membership) {
      throw httpError(403, 'Access denied');
    }
    const targetRevId = revId ? assertUuid(revId, `${label}RevId`) : draft.current_revision_id;
    const revRes = await pool.query(
      'SELECT * FROM amendment_revisions WHERE id = $1 AND draft_id = $2 LIMIT 1',
      [targetRevId, draft.id]
    );
    if (revRes.rowCount === 0) {
      throw httpError(404, `Revision not found (${targetRevId})`);
    }
    const rev = revRes.rows[0];
    return {
      type: 'draft',
      workspaceId: draft.workspace_id,
      baselineEditionId: draft.baseline_edition_id,
      draftId: draft.id,
      draftName: draft.name,
      revisionId: rev.id,
      revisionNumber: rev.revision_number,
      provisions: rev.provisions_snapshot_json || [],
    };
  }

  if (baselineId) {
    assertUuid(baselineId, `${label}BaselineId`);
    const edRes = await pool.query('SELECT * FROM baseline_editions WHERE id = $1 LIMIT 1', [baselineId]);
    if (edRes.rowCount === 0) {
      throw httpError(404, `Baseline edition not found (${baselineId})`);
    }
    const ed = edRes.rows[0];
    const membership = await workspaceService.getMembership(ed.workspace_id, userId, { pool });
    if (!membership) {
      throw httpError(403, 'Access denied');
    }
    const effective = await baselineService.getEffectiveBaselineProvisions(pool, ed.id);
    return {
      type: 'baseline',
      workspaceId: ed.workspace_id,
      baselineEditionId: ed.id,
      editionLabel: ed.edition_label || ed.title,
      provisions: buildInitialProvisionsFromBaseline(effective),
    };
  }

  return null;
}

async function compareDrafts({ pool, workspaceService = defaultWorkspaceService, userId, query }) {
  const q = query || {};
  const leftSide = await resolveCompareSide(pool, workspaceService, userId, {
    baselineId: q.leftDraftId ? null : q.baselineId || null,
    draftId: q.leftDraftId || null,
    revId: q.leftRevId || null,
    label: 'left',
  });
  const rightSide = await resolveCompareSide(pool, workspaceService, userId, {
    baselineId: !q.rightDraftId && q.leftDraftId ? null : q.rightDraftId ? null : q.baselineId || null,
    draftId: q.rightDraftId || null,
    revId: q.rightRevId || null,
    label: 'right',
  });

  if (!leftSide || !rightSide) {
    throw httpError(400, 'Specify baselineId + rightDraftId, or leftDraftId + rightDraftId to compare');
  }

  // If baselineId was also explicitly passed alongside two drafts, verify it belongs to user's same workspace too
  if (q.baselineId && (q.leftDraftId && q.rightDraftId)) {
    const extraBaseline = await resolveCompareSide(pool, workspaceService, userId, {
      baselineId: q.baselineId,
      label: 'baseline',
    });
    if (extraBaseline.workspaceId !== leftSide.workspaceId) {
      throw httpError(403, 'Cannot compare items across different workspaces');
    }
  }

  if (leftSide.workspaceId !== rightSide.workspaceId) {
    throw httpError(403, 'Cannot compare items across different workspaces');
  }

  const leftByUid = new Map(leftSide.provisions.map((p) => [p.provisionUid, p]));
  const leftByAnchor = new Map(
    leftSide.provisions.filter((p) => p.baselineAnchorKey).map((p) => [p.baselineAnchorKey, p])
  );
  const rightByUid = new Map(rightSide.provisions.map((p) => [p.provisionUid, p]));
  const rightByAnchor = new Map(
    rightSide.provisions.filter((p) => p.baselineAnchorKey).map((p) => [p.baselineAnchorKey, p])
  );

  const compared = [];
  const matchedLeftUids = new Set();

  // Compute which shared non-deleted provisions actually moved relative to leftSide
  const sharedMatches = [];
  for (const rProv of rightSide.provisions) {
    const lProv =
      leftByUid.get(rProv.provisionUid) ||
      (rProv.baselineAnchorKey ? leftByAnchor.get(rProv.baselineAnchorKey) : null) ||
      null;
    if (lProv && lProv.status !== 'deleted' && rProv.status !== 'deleted') {
      sharedMatches.push({
        uid: rProv.provisionUid,
        leftOrdinal: lProv.ordinal,
        flaggedReordered: Boolean(
          (rProv.flags && rProv.flags.reordered) || (lProv.flags && lProv.flags.reordered)
        ),
      });
    }
  }

  const reorderedUids = new Set();
  const unflagged = [];
  for (const m of sharedMatches) {
    if (m.flaggedReordered) {
      reorderedUids.add(m.uid);
    } else {
      unflagged.push(m);
    }
  }
  if (unflagged.length > 1) {
    // Longest Increasing Subsequence over leftOrdinal for unflagged shared provisions
    const n = unflagged.length;
    const dp = new Array(n).fill(1);
    const prev = new Array(n).fill(-1);
    let bestLen = 1;
    let bestEnd = 0;
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < i; j += 1) {
        if (unflagged[j].leftOrdinal < unflagged[i].leftOrdinal && dp[j] + 1 > dp[i]) {
          dp[i] = dp[j] + 1;
          prev[i] = j;
        }
      }
      if (dp[i] > bestLen) {
        bestLen = dp[i];
        bestEnd = i;
      }
    }
    const lisIndices = new Set();
    for (let k = bestEnd; k !== -1; k = prev[k]) {
      lisIndices.add(k);
    }
    for (let i = 0; i < n; i += 1) {
      if (!lisIndices.has(i)) {
        reorderedUids.add(unflagged[i].uid);
      }
    }
  }

  for (const rProv of rightSide.provisions) {
    const lProv =
      leftByUid.get(rProv.provisionUid) ||
      (rProv.baselineAnchorKey ? leftByAnchor.get(rProv.baselineAnchorKey) : null) ||
      null;
    if (lProv) {
      matchedLeftUids.add(lProv.provisionUid);
    }
    const leftText = lProv && lProv.status !== 'deleted' ? lProv.text : '';
    const rightText = rProv.status !== 'deleted' ? rProv.text : '';
    const tokens = diffWords(leftText, rightText);

    let changeType = 'unchanged';
    if (!lProv || (lProv.status === 'deleted' && rProv.status !== 'deleted')) {
      changeType = 'inserted';
    } else if (rProv.status === 'deleted' && lProv.status !== 'deleted') {
      changeType = 'deleted';
    } else if (leftText !== rightText) {
      changeType = 'modified';
    } else if (reorderedUids.has(rProv.provisionUid)) {
      changeType = 'reordered';
    }

    compared.push({
      provisionUid: rProv.provisionUid,
      baselineAnchorKey: rProv.baselineAnchorKey ?? lProv?.baselineAnchorKey ?? null,
      sectionNum: rProv.sectionNum || lProv?.sectionNum || '',
      label: rProv.label || lProv?.label || '',
      leftOrdinal: lProv ? lProv.ordinal : null,
      rightOrdinal: rProv.ordinal,
      changeType,
      leftStatus: lProv ? lProv.status : null,
      rightStatus: rProv.status,
      cleanLeftText: leftText,
      cleanRightText: rightText,
      wordDiff: tokens,
      redlineHtml: renderAccessibleRedlineHtml(tokens),
      rationale: rProv.rationale || '',
      authorityRefs: rProv.authorityRefs || [],
      flags: rProv.flags || {},
    });
  }

  for (const lProv of leftSide.provisions) {
    if (matchedLeftUids.has(lProv.provisionUid)) continue;
    const hasAnchorMatch =
      lProv.baselineAnchorKey && rightByAnchor.has(lProv.baselineAnchorKey);
    if (hasAnchorMatch || rightByUid.has(lProv.provisionUid)) continue;

    const leftText = lProv.status !== 'deleted' ? lProv.text : '';
    const tokens = diffWords(leftText, '');
    compared.push({
      provisionUid: lProv.provisionUid,
      baselineAnchorKey: lProv.baselineAnchorKey ?? null,
      sectionNum: lProv.sectionNum || '',
      label: lProv.label || '',
      leftOrdinal: lProv.ordinal,
      rightOrdinal: null,
      changeType: 'deleted',
      leftStatus: lProv.status,
      rightStatus: 'deleted',
      cleanLeftText: leftText,
      cleanRightText: '',
      wordDiff: tokens,
      redlineHtml: renderAccessibleRedlineHtml(tokens),
      rationale: lProv.rationale || '',
      authorityRefs: lProv.authorityRefs || [],
      flags: lProv.flags || {},
    });
  }

  const summary = {
    unchanged: 0,
    modified: 0,
    inserted: 0,
    deleted: 0,
    reordered: 0,
  };
  for (const item of compared) {
    summary[item.changeType] += 1;
  }

  return {
    workspaceId: leftSide.workspaceId,
    left: {
      type: leftSide.type,
      baselineEditionId: leftSide.baselineEditionId,
      draftId: leftSide.draftId ?? null,
      draftName: leftSide.draftName ?? null,
      revisionId: leftSide.revisionId ?? null,
      revisionNumber: leftSide.revisionNumber ?? null,
    },
    right: {
      type: rightSide.type,
      baselineEditionId: rightSide.baselineEditionId,
      draftId: rightSide.draftId ?? null,
      draftName: rightSide.draftName ?? null,
      revisionId: rightSide.revisionId ?? null,
      revisionNumber: rightSide.revisionNumber ?? null,
    },
    summary,
    provisions: compared,
  };
}

async function listOps({ pool, workspaceService = defaultWorkspaceService, userId, draftId, afterSeq = 0 }) {
  const { draft } = await assertDraftAccess(pool, workspaceService, userId, draftId);
  const since = Number.isInteger(Number(afterSeq)) && Number(afterSeq) >= 0 ? Number(afterSeq) : 0;

  const revRes = draft.current_revision_id
    ? await pool.query('SELECT * FROM amendment_revisions WHERE id = $1', [draft.current_revision_id])
    : { rows: [] };
  const currentRev = revRes.rows[0] || null;

  const opsRes = await pool.query(
    `SELECT server_seq, op_id, client_id, actor_user_id, actor_label, lamport, op_type, provision_uid, payload_json, created_at
     FROM amendment_collab_ops
     WHERE draft_id = $1 AND server_seq > $2
     ORDER BY server_seq ASC`,
    [draftId, since]
  );

  const maxRes = await pool.query(
    `SELECT COALESCE(MAX(server_seq), 0)::int AS max_seq FROM amendment_collab_ops WHERE draft_id = $1`,
    [draftId]
  );

  return {
    draftId,
    currentRevisionNumber: draft.current_revision_number,
    currentRevisionId: draft.current_revision_id,
    latestServerSeq: maxRes.rows[0]?.max_seq || 0,
    crdtSnapshot: currentRev ? currentRev.crdt_snapshot_json : null,
    ops: opsRes.rows.map((r) => ({
      serverSeq: r.server_seq,
      opId: r.op_id,
      clientId: r.client_id,
      actorUserId: r.actor_user_id,
      actorLabel: r.actor_label,
      lamport: r.lamport,
      opType: r.op_type,
      provisionUid: r.provision_uid,
      payload: r.payload_json,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    })),
  };
}

async function appendSingleOpInTx(client, { draft, currentRev, crdtState, user, actorLabel, op }) {
  if (!op || typeof op !== 'object') {
    throw httpError(400, 'Invalid op object');
  }
  const opId = typeof op.opId === 'string' ? op.opId.trim() : '';
  const clientId =
    typeof op.clientId === 'string' && op.clientId.trim()
      ? op.clientId.trim()
      : (crdt.parseOpId(opId) && crdt.parseOpId(opId).clientId) || '';
  const opType = op.opType;
  const provisionUid = typeof op.provisionUid === 'string' ? op.provisionUid.trim() : '';
  const lamport = Number.isInteger(op.lamport) ? op.lamport : Number(op.lamport) || 0;
  const payload = op.payload && typeof op.payload === 'object' ? op.payload : {};

  if (!opId || !clientId || !VALID_OP_TYPES.has(opType) || !provisionUid) {
    throw httpError(400, 'opId, clientId, valid opType, and provisionUid are required');
  }

  // Idempotent duplicate check
  const dupRes = await client.query(
    `SELECT server_seq, op_id, client_id, actor_user_id, actor_label, lamport, op_type, provision_uid, payload_json
     FROM amendment_collab_ops
     WHERE draft_id = $1 AND op_id = $2
     LIMIT 1`,
    [draft.id, opId]
  );
  if (dupRes.rowCount > 0) {
    const existing = dupRes.rows[0];
    return {
      duplicate: true,
      serverSeq: existing.server_seq,
      opId: existing.op_id,
      conflictFlags: crdtState.provisions[provisionUid]?.conflictFlags || [],
    };
  }

  const normalizedOp = {
    opId,
    clientId,
    actorUserId: user.id,
    actorLabel,
    lamport,
    baseServerSeq: op.baseServerSeq,
    deps: op.deps,
    opType,
    provisionUid,
    payload,
  };

  if (!crdt.isOpCausallyReady(crdtState, normalizedOp)) {
    const err = httpError(409, 'Missing causal dependency; client resync required', {
      code: 'RESYNC_REQUIRED',
      expectedServerSeq: crdtState.lastServerSeq || 0,
      opId,
    });
    err.code = 'RESYNC_REQUIRED';
    throw err;
  }

  const maxRes = await client.query(
    `SELECT COALESCE(MAX(server_seq), 0)::int AS max_seq FROM amendment_collab_ops WHERE draft_id = $1`,
    [draft.id]
  );
  const nextSeq = (maxRes.rows[0]?.max_seq || 0) + 1;
  normalizedOp.serverSeq = nextSeq;

  const insRes = await client.query(
    `INSERT INTO amendment_collab_ops (
       draft_id, server_seq, op_id, client_id, actor_user_id, actor_label,
       lamport, op_type, provision_uid, payload_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
     RETURNING server_seq`,
    [
      draft.id,
      nextSeq,
      opId,
      clientId,
      user.id,
      actorLabel,
      lamport,
      opType,
      provisionUid,
      JSON.stringify(payload),
    ]
  );

  const applyRes = crdt.applyOp(crdtState, normalizedOp);
  crdtState.lastServerSeq = insRes.rows[0].server_seq;

  return {
    duplicate: false,
    serverSeq: insRes.rows[0].server_seq,
    opId,
    actorUserId: user.id,
    actorLabel,
    lamport,
    opType,
    provisionUid,
    payload,
    conflictFlags: applyRes.conflictFlags || [],
    baseRevisionNumber: currentRev ? currentRev.revision_number : draft.current_revision_number,
  };
}

async function appendOps({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  body,
  collabHub = null,
}) {
  assertUuid(draftId, 'draftId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const ops = Array.isArray(payload.ops) ? payload.ops : payload.opId ? [payload] : null;
  if (!ops || ops.length === 0) {
    throw httpError(400, 'ops array or single op object is required');
  }

  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  const outcome = await withTransaction(pool, async (client) => {
    const { draft } = await assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId,
      'amendment_drafting',
      { forUpdate: true }
    );

    const curRevRes = draft.current_revision_id
      ? await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [draft.current_revision_id])
      : { rows: [] };
    const currentRev = curRevRes.rows[0] || null;
    const { crdtState } = await loadLatestCrdtStateWithTailOps(client, draft, currentRev);

    const acks = [];
    const broadcasts = [];
    for (const op of ops) {
      const res = await appendSingleOpInTx(client, {
        draft,
        currentRev,
        crdtState,
        user,
        actorLabel,
        op,
      });
      acks.push({
        opId: res.opId,
        serverSeq: res.serverSeq,
        duplicate: res.duplicate,
        conflictFlags: res.conflictFlags,
      });
      if (!res.duplicate) {
        broadcasts.push({
          type: 'op_broadcast',
          serverSeq: res.serverSeq,
          opId: res.opId,
          clientId: op.clientId,
          actorUserId: res.actorUserId,
          actorLabel: res.actorLabel,
          lamport: res.lamport,
          opType: res.opType,
          provisionUid: res.provisionUid,
          payload: res.payload,
          conflictFlags: res.conflictFlags,
        });
      }
    }

    await client.query(`UPDATE amendment_drafts SET updated_at = now() WHERE id = $1`, [draft.id]);

    return {
      status: broadcasts.length > 0 ? 201 : 200,
      acks,
      broadcasts,
      latestServerSeq: crdtState.lastServerSeq,
    };
  });

  for (const msg of outcome.broadcasts) {
    notifyBroadcastOp(collabHub, draftId, msg);
  }

  return {
    status: outcome.status,
    body: {
      acks: outcome.acks,
      latestServerSeq: outcome.latestServerSeq,
    },
  };
}

module.exports = {
  listDrafts,
  createDraft,
  getDraft,
  commitRevision,
  listRevisions,
  getRevision,
  forkDraft,
  restoreDraft,
  checkpointDraft,
  compareDrafts,
  listOps,
  appendOps,
  appendSingleOpInTx,
  loadLatestCrdtStateWithTailOps,
  recomputeProvisionFlagsAndRefs,
  assertDraftAccess,
  formatDraft,
  formatRevision,
};
