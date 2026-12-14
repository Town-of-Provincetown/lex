'use strict';

const { withTransaction } = require('../db/pool');
const { sha256, canonicalDigest } = require('../lib/crypto');
const { sanitizeNonPiiLabel } = require('../lib/docx-exporter');
const { loadEditionCatalog, validateOverlayGroupsAgainstCatalog } = require('../lib/structure-validator');
const { collectionMeta, printedIndexes, topics, titleAt } = require('../seed/topics');
const defaultWorkspaceService = require('./workspace-service');
const gitArchiveService = require('./git-archive-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_COLLECTIONS = new Set(['g', 'p', 'h', 'z']);
const VALID_OPERATIONS = new Set(['modify', 'add', 'delete', 'renumber', 'unchanged']);
const VALID_CERT_STATUSES = new Set([
  'draft_reconciliation',
  'discrepancy_blocked',
  'reconciled',
  'certified',
  'published',
  'superseded',
]);
const VALID_REDISTRIBUTION_STATUSES = new Set([
  'pending_review',
  'confirmed_public_record',
  'synthetic_fixture',
]);
const MAX_AUTHORITY_LEN = 300;
const MAX_VOTE_LEN = 300;
const MAX_CERT_NOTE_LEN = 2000;
const MAX_IDEMPOTENCY_LEN = 200;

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

function parseIsoDate(value, label = 'date', { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) {
      throw httpError(422, `${label} is required (YYYY-MM-DD)`);
    }
    return null;
  }
  if (typeof value !== 'string' || !DATE_RE.test(value.trim())) {
    throw httpError(400, `${label} must be formatted as YYYY-MM-DD`);
  }
  const clean = value.trim();
  const parsed = new Date(`${clean}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== clean) {
    throw httpError(400, `${label} is not a valid calendar date`);
  }
  return clean;
}

function formatDateCol(val) {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

function normalizeProvisionNum(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^§+\s*/, '').trim();
}

function normalizeText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeAdoptedProvisions(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    throw httpError(422, 'adoptedProvisions must be a non-empty array');
  }
  const out = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw httpError(400, `adoptedProvisions[${i}] must be an object`);
    }
    const operation = item.operation ? String(item.operation).trim() : 'modify';
    if (!VALID_OPERATIONS.has(operation)) {
      throw httpError(400, `Invalid operation "${operation}" in adoptedProvisions[${i}]`);
    }
    const targetBlockId =
      typeof item.targetBlockId === 'string' && item.targetBlockId.trim()
        ? item.targetBlockId.trim()
        : typeof item.blockId === 'string' && item.blockId.trim()
          ? item.blockId.trim()
          : null;
    const provisionNum = normalizeProvisionNum(item.provisionNum || item.sectionNum || '');
    const oldProvisionNum = normalizeProvisionNum(item.oldProvisionNum || '');
    const oldBlockId =
      typeof item.oldBlockId === 'string' && item.oldBlockId.trim() ? item.oldBlockId.trim() : null;

    if (!targetBlockId && !provisionNum) {
      throw httpError(422, `adoptedProvisions[${i}] must specify provisionNum or targetBlockId`);
    }

    if (operation !== 'delete' && typeof item.text !== 'string') {
      throw httpError(422, `adoptedProvisions[${i}] must include text string`);
    }
    const text = typeof item.text === 'string' ? item.text : '';
    if (operation !== 'delete' && !text.trim()) {
      throw httpError(422, `adoptedProvisions[${i}] text cannot be empty`);
    }

    const citationRefs = Array.isArray(item.citationRefs)
      ? item.citationRefs.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim())
      : null;

    out.push({
      operation,
      targetBlockId,
      provisionNum: provisionNum || null,
      ownerNum:
        item.ownerNum !== undefined && item.ownerNum !== null && String(item.ownerNum).trim()
          ? String(item.ownerNum).trim()
          : undefined,
      kind: typeof item.kind === 'string' ? item.kind.trim() : undefined,
      pageNum: Number.isInteger(item.pageNum) && item.pageNum > 0 ? item.pageNum : undefined,
      afterBlockId:
        typeof item.afterBlockId === 'string' && item.afterBlockId.trim()
          ? item.afterBlockId.trim()
          : undefined,
      oldBlockId,
      oldProvisionNum: oldProvisionNum || null,
      draftProvisionUid:
        typeof item.draftProvisionUid === 'string' && item.draftProvisionUid.trim()
          ? item.draftProvisionUid.trim()
          : undefined,
      draftAnchorKey:
        typeof item.draftAnchorKey === 'string' && item.draftAnchorKey.trim()
          ? item.draftAnchorKey.trim()
          : undefined,
      text,
      ...(citationRefs ? { citationRefs } : {}),
    });
  }
  return out;
}

function sanitizeSourceEvidence(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw httpError(422, 'sourceEvidence must be a JSON object');
  }
  try {
    gitArchiveService.assertNoPrivateData(raw, 'sourceEvidence');
  } catch (err) {
    throw httpError(422, err.message);
  }
  return raw;
}

function computeAdoptedDigest({
  collectionCode,
  baseSourceEditionId,
  targetEditionDate,
  approvalDate,
  effectiveDate,
  enactingAuthority,
  voteRecord,
  adoptedProvisions,
}) {
  return canonicalDigest({
    collectionCode,
    baseSourceEditionId,
    targetEditionDate,
    approvalDate: approvalDate ?? null,
    effectiveDate: effectiveDate ?? null,
    enactingAuthority,
    voteRecord: voteRecord || '',
    adoptedProvisions,
  });
}

function formatEnactedAmendment(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    collectionCode: row.collection_code,
    baseSourceEditionId: row.base_source_edition_id,
    draftId: row.draft_id ?? null,
    draftRevisionId: row.draft_revision_id ?? null,
    approvalId: row.approval_id ?? null,
    revisionDigest: row.revision_digest ?? null,
    targetEditionDate: formatDateCol(row.target_edition_date),
    approvalDate: formatDateCol(row.approval_date),
    effectiveDate: formatDateCol(row.effective_date),
    enactingAuthority: row.enacting_authority,
    voteRecord: row.vote_record || '',
    sourceEvidence: row.source_evidence_json || {},
    adoptedProvisions: Array.isArray(row.adopted_provisions_json) ? row.adopted_provisions_json : [],
    adoptedDigest: row.adopted_digest,
    discrepancySummary: row.discrepancy_summary_json || {},
    hasDiscrepancy: Boolean(row.has_discrepancy),
    reconciledBy: row.reconciled_by ?? null,
    reconciledAt: row.reconciled_at instanceof Date ? row.reconciled_at.toISOString() : row.reconciled_at ?? null,
    certificationStatus: row.certification_status,
    certifiedBy: row.certified_by ?? null,
    certifiedByLabel: row.certified_by_label ?? null,
    certifiedAt: row.certified_at instanceof Date ? row.certified_at.toISOString() : row.certified_at ?? null,
    certificationNote: row.certification_note || '',
    createdBy: row.created_by,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function buildDraftProvisionMaps(draftRevision) {
  const snapshot =
    draftRevision && Array.isArray(draftRevision.provisions_snapshot_json)
      ? draftRevision.provisions_snapshot_json
      : [];
  const byUid = new Map();
  const byAnchor = new Map();
  const bySection = new Map();
  for (const p of snapshot) {
    if (!p || typeof p !== 'object') continue;
    if (p.provisionUid) byUid.set(p.provisionUid, p);
    if (p.baselineAnchorKey) byAnchor.set(normalizeProvisionNum(p.baselineAnchorKey), p);
    if (p.sectionNum) {
      const normSec = normalizeProvisionNum(p.sectionNum);
      if (!bySection.has(normSec)) {
        bySection.set(normSec, []);
      }
      bySection.get(normSec).push(p);
    }
    if (p.label) {
      const normLbl = normalizeProvisionNum(p.label);
      if (normLbl && !byAnchor.has(normLbl)) {
        byAnchor.set(normLbl, p);
      }
    }
  }
  return { snapshot, byUid, byAnchor, bySection };
}

function matchDraftProvision(adoptedItem, draftMaps) {
  if (adoptedItem.draftProvisionUid && draftMaps.byUid.has(adoptedItem.draftProvisionUid)) {
    return draftMaps.byUid.get(adoptedItem.draftProvisionUid);
  }
  if (adoptedItem.draftAnchorKey) {
    const k = normalizeProvisionNum(adoptedItem.draftAnchorKey);
    if (draftMaps.byAnchor.has(k)) return draftMaps.byAnchor.get(k);
  }
  const candidates = [
    adoptedItem.provisionNum,
    adoptedItem.oldProvisionNum,
    adoptedItem.targetBlockId,
    adoptedItem.oldBlockId,
  ]
    .filter(Boolean)
    .map(normalizeProvisionNum);

  for (const cand of candidates) {
    if (draftMaps.byAnchor.has(cand)) return draftMaps.byAnchor.get(cand);
    const secList = draftMaps.bySection.get(cand);
    if (secList && secList.length === 1) return secList[0];
  }
  return null;
}

function buildThreeWayComparison({ baseCatalog, adoptedProvisions, draftRevision = null }) {
  const discrepancies = [];
  const items = [];
  const draftMaps = draftRevision ? buildDraftProvisionMaps(draftRevision) : null;
  const matchedDraftUids = new Set();

  for (let i = 0; i < adoptedProvisions.length; i += 1) {
    const adopted = adoptedProvisions[i];
    let baseRow = null;
    let mappingStatus = 'mapped';

    const lookupBlockId =
      adopted.operation === 'renumber'
        ? adopted.oldBlockId || (adopted.oldProvisionNum ? null : adopted.targetBlockId)
        : adopted.targetBlockId || adopted.oldBlockId;

    if (lookupBlockId) {
      baseRow = baseCatalog.provisionsById.get(lookupBlockId) || null;
      if (!baseRow && adopted.operation !== 'add') {
        mappingStatus = 'unmapped';
        discrepancies.push({
          index: i,
          type: 'unmapped_provision',
          provisionNum: adopted.oldProvisionNum || adopted.provisionNum,
          targetBlockId: lookupBlockId,
          reason: `Target block "${lookupBlockId}" was not found in base edition`,
        });
      }
    } else {
      const lookupNum = adopted.oldProvisionNum || adopted.provisionNum;
      if (lookupNum && baseCatalog.ambiguousSet.has(lookupNum)) {
        mappingStatus = 'ambiguous';
        discrepancies.push({
          index: i,
          type: 'ambiguous_provision_num',
          provisionNum: lookupNum,
          reason: `Provision "${lookupNum}" is ambiguous in base edition; specify targetBlockId`,
        });
      } else if (lookupNum) {
        baseRow = baseCatalog.sectionsByNum.get(lookupNum) || null;
        if (!baseRow && adopted.operation !== 'add') {
          mappingStatus = 'unmapped';
          discrepancies.push({
            index: i,
            type: 'unmapped_provision',
            provisionNum: lookupNum,
            reason: `Provision "${lookupNum}" was not found in base edition`,
          });
        }
      }
    }

    let draftProv = null;
    if (draftMaps) {
      draftProv = matchDraftProvision(adopted, draftMaps);
      if (!draftProv) {
        discrepancies.push({
          index: i,
          type: 'missing_in_draft',
          provisionNum: adopted.provisionNum || adopted.targetBlockId,
          reason: 'Adopted provision has no matching provision in the linked draft revision',
        });
      } else {
        matchedDraftUids.add(draftProv.provisionUid);
        if (adopted.operation === 'delete') {
          if (draftProv.status !== 'deleted') {
            discrepancies.push({
              index: i,
              type: 'adopted_vs_draft_mismatch',
              provisionNum: adopted.provisionNum || draftProv.sectionNum,
              reason: 'Adopted record deletes this provision, but the draft revision does not',
              adoptedText: '',
              draftText: draftProv.text,
              currentLawText: baseRow ? baseRow.text_content : null,
            });
          }
        } else {
          if (draftProv.status === 'deleted') {
            discrepancies.push({
              index: i,
              type: 'adopted_vs_draft_mismatch',
              provisionNum: adopted.provisionNum || draftProv.sectionNum,
              reason: 'Draft revision marks this provision deleted, but the adopted record retains it',
              adoptedText: adopted.text,
              draftText: '',
              currentLawText: baseRow ? baseRow.text_content : null,
            });
          } else if (normalizeText(adopted.text) !== normalizeText(draftProv.text)) {
            discrepancies.push({
              index: i,
              type: 'adopted_vs_draft_mismatch',
              provisionNum: adopted.provisionNum || draftProv.sectionNum,
              reason: 'Adopted legislative wording does not match the linked draft revision wording',
              adoptedText: adopted.text,
              draftText: draftProv.text,
              currentLawText: baseRow ? baseRow.text_content : null,
            });
          }
        }
      }
    }

    items.push({
      index: i,
      operation: adopted.operation,
      mappingStatus,
      provisionNum: adopted.provisionNum || (baseRow && baseRow.provision_num) || null,
      blockId: (baseRow && baseRow.block_id) || adopted.targetBlockId || null,
      currentLawText: baseRow ? baseRow.text_content : null,
      draftText: draftProv ? (draftProv.status === 'deleted' ? '' : draftProv.text) : null,
      draftStatus: draftProv ? draftProv.status : null,
      adoptedText: adopted.operation === 'delete' ? '' : adopted.text,
      matchesDraft: draftProv
        ? adopted.operation === 'delete'
          ? draftProv.status === 'deleted'
          : draftProv.status !== 'deleted' && normalizeText(adopted.text) === normalizeText(draftProv.text)
        : null,
      matchesCurrentLaw: baseRow
        ? adopted.operation !== 'delete' && normalizeText(adopted.text) === normalizeText(baseRow.text_content)
        : false,
    });
  }

  if (draftMaps) {
    for (const draftProv of draftMaps.snapshot) {
      if (draftProv.status && draftProv.status !== 'unchanged' && !matchedDraftUids.has(draftProv.provisionUid)) {
        discrepancies.push({
          index: null,
          type: 'draft_change_omitted',
          provisionNum: draftProv.sectionNum || draftProv.baselineAnchorKey || draftProv.label,
          reason: `Draft revision ${draftProv.status} "${draftProv.sectionNum || draftProv.label}" is omitted from adoptedProvisions`,
        });
      }
    }
  }

  return {
    items,
    discrepancies,
    hasDiscrepancy: discrepancies.length > 0,
    checkedAt: new Date().toISOString(),
  };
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

function assertRoleAndCapability({
  workspaceService,
  membership,
  capability,
  collectionCode,
}) {
  if (!membership) {
    throw httpError(403, 'Access denied');
  }
  const caps = Array.isArray(capability) ? capability : [capability];
  if (!caps.some((c) => workspaceService.hasCapability(membership, c, collectionCode))) {
    throw httpError(403, 'Access denied');
  }
  return workspaceService.resolveCollectionPolicy(membership.release_policy, collectionCode);
}

async function listEnactedAmendments({
  pool,
  workspaceService = defaultWorkspaceService,
  userId,
  workspaceId = null,
  collectionCode = null,
  status = null,
}) {
  if (collectionCode) {
    if (!VALID_COLLECTIONS.has(collectionCode)) {
      throw httpError(400, 'Invalid collectionCode');
    }
  } else {
    collectionCode = null;
  }

  if (status) {
    if (!VALID_CERT_STATUSES.has(status)) {
      throw httpError(400, 'Invalid certificationStatus filter');
    }
  } else {
    status = null;
  }

  if (workspaceId) {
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
      WHERE wm.workspace_id = ea.workspace_id AND wm.user_id = $1
    )`,
  ];
  if (workspaceId) {
    params.push(workspaceId);
    conditions.push(`ea.workspace_id = $${params.length}`);
  }
  if (collectionCode) {
    params.push(collectionCode);
    conditions.push(`ea.collection_code = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`ea.certification_status = $${params.length}`);
  }

  const res = await pool.query(
    `SELECT ea.*
     FROM enacted_amendments ea
     WHERE ${conditions.join(' AND ')}
     ORDER BY ea.updated_at DESC, ea.created_at DESC`,
    params
  );

  return {
    enactedAmendments: res.rows.map(formatEnactedAmendment),
  };
}

async function getEnactedAmendment({
  pool,
  workspaceService = defaultWorkspaceService,
  userId,
  enactedAmendmentId,
}) {
  assertUuid(enactedAmendmentId, 'enactedAmendmentId');

  const res = await pool.query('SELECT * FROM enacted_amendments WHERE id = $1 LIMIT 1', [
    enactedAmendmentId,
  ]);
  if (res.rowCount === 0) {
    throw httpError(404, 'Enacted amendment not found');
  }
  const row = res.rows[0];
  const membership = await workspaceService.getMembership(row.workspace_id, userId, { pool });
  if (!membership) {
    throw httpError(403, 'Access denied');
  }

  const baseCatalog = await loadEditionCatalog({ pool, sourceEditionId: row.base_source_edition_id });
  let draft = null;
  let draftRevision = null;
  let approval = null;
  if (row.draft_id) {
    const dRes = await pool.query('SELECT * FROM amendment_drafts WHERE id = $1 LIMIT 1', [row.draft_id]);
    draft = dRes.rows[0] || null;
  }
  if (row.draft_revision_id) {
    const rRes = await pool.query('SELECT * FROM amendment_revisions WHERE id = $1 LIMIT 1', [
      row.draft_revision_id,
    ]);
    draftRevision = rRes.rows[0] || null;
    const aRes = await pool.query(
      'SELECT * FROM revision_approvals WHERE revision_id = $1 ORDER BY approved_at DESC LIMIT 1',
      [row.draft_revision_id]
    );
    approval = aRes.rows[0] || null;
  }

  const comparison = buildThreeWayComparison({
    baseCatalog,
    adoptedProvisions: row.adopted_provisions_json || [],
    draftRevision,
  });

  return {
    enactedAmendment: formatEnactedAmendment(row),
    comparison,
    draft: draft
      ? {
          id: draft.id,
          name: draft.name,
          status: draft.status,
          currentRevisionId: draft.current_revision_id,
          currentRevisionNumber: draft.current_revision_number,
        }
      : null,
    approval: approval
      ? {
          id: approval.id,
          status: approval.status,
          revisionId: approval.revision_id,
          revisionDigest: approval.revision_digest,
          approvedAt: approval.approved_at,
        }
      : null,
  };
}

async function resolveDraftLink(client, { workspaceId, draftId, draftRevisionId = null }) {
  if (!draftId) {
    return { draft: null, draftRevision: null, approval: null };
  }
  assertUuid(draftId, 'draftId');
  const dRes = await client.query('SELECT * FROM amendment_drafts WHERE id = $1 LIMIT 1', [draftId]);
  if (dRes.rowCount === 0) {
    throw httpError(404, 'Amendment draft not found');
  }
  const draft = dRes.rows[0];
  if (draft.workspace_id !== workspaceId) {
    throw httpError(403, 'Amendment draft belongs to a different workspace');
  }
  if (draft.status === 'archived') {
    throw httpError(409, 'Archived amendment drafts cannot be linked to enacted amendments');
  }
  const revId = draftRevisionId ? assertUuid(draftRevisionId, 'draftRevisionId') : draft.current_revision_id;
  if (!revId) {
    throw httpError(422, 'Amendment draft has no committed revision');
  }
  const rRes = await client.query('SELECT * FROM amendment_revisions WHERE id = $1 AND draft_id = $2 LIMIT 1', [
    revId,
    draft.id,
  ]);
  if (rRes.rowCount === 0) {
    throw httpError(404, 'Amendment draft revision not found');
  }
  const draftRevision = rRes.rows[0];
  const aRes = await client.query(
    `SELECT * FROM revision_approvals WHERE revision_id = $1 AND status = 'active' LIMIT 1`,
    [draftRevision.id]
  );
  const approval = aRes.rows[0] || null;
  return { draft, draftRevision, approval };
}

async function intakeEnactedAmendment({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  body,
}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }
  const workspaceId = assertUuid(body.workspaceId, 'workspaceId');
  const collectionCode = typeof body.collectionCode === 'string' ? body.collectionCode.trim() : '';
  if (!VALID_COLLECTIONS.has(collectionCode)) {
    throw httpError(400, 'Invalid collectionCode');
  }

  const targetEditionDate = parseIsoDate(body.targetEditionDate, 'targetEditionDate', { required: true });
  const approvalDate = parseIsoDate(body.approvalDate, 'approvalDate', { required: false });
  const effectiveDate = parseIsoDate(body.effectiveDate, 'effectiveDate', { required: false });

  const enactingAuthority =
    typeof body.enactingAuthority === 'string' ? body.enactingAuthority.trim() : '';
  if (!enactingAuthority || enactingAuthority.length > MAX_AUTHORITY_LEN) {
    throw httpError(422, `enactingAuthority must be 1 to ${MAX_AUTHORITY_LEN} characters`);
  }
  const voteRecord = typeof body.voteRecord === 'string' ? body.voteRecord.trim() : '';
  if (voteRecord.length > MAX_VOTE_LEN) {
    throw httpError(422, `voteRecord exceeds ${MAX_VOTE_LEN} characters`);
  }

  const sourceEvidence = sanitizeSourceEvidence(body.sourceEvidence);
  if (body.redistributionStatus !== undefined) {
    if (!VALID_REDISTRIBUTION_STATUSES.has(body.redistributionStatus)) {
      throw httpError(400, 'Invalid redistributionStatus');
    }
    sourceEvidence.redistributionStatus = body.redistributionStatus;
  }

  const adoptedProvisions = normalizeAdoptedProvisions(body.adoptedProvisions);

  let cleanIdempotencyKey = null;
  if (body.idempotencyKey !== undefined && body.idempotencyKey !== null) {
    if (
      typeof body.idempotencyKey !== 'string' ||
      !body.idempotencyKey.trim() ||
      body.idempotencyKey.length > MAX_IDEMPOTENCY_LEN
    ) {
      throw httpError(400, 'Invalid idempotencyKey');
    }
    cleanIdempotencyKey = body.idempotencyKey.trim();
  }

  return withTransaction(pool, async (client) => {
    const membership = await workspaceService.getMembership(workspaceId, user.id, { client });
    assertRoleAndCapability({
      workspaceService,
      membership,
      capability: ['amendment_drafting', 'certify_amendment', 'admin'],
      collectionCode,
    });

    if (cleanIdempotencyKey) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `enacted-intake:${workspaceId}:${cleanIdempotencyKey}`,
      ]);
      const dupRes = await client.query(
        'SELECT * FROM enacted_amendments WHERE workspace_id = $1 AND idempotency_key = $2 LIMIT 1',
        [workspaceId, cleanIdempotencyKey]
      );
      if (dupRes.rowCount > 0) {
        const existing = dupRes.rows[0];
        return {
          status: 200,
          body: {
            enactedAmendment: formatEnactedAmendment(existing),
            comparison: existing.discrepancy_summary_json || {},
          },
        };
      }
    }

    const baseEdition = body.baseSourceEditionId
      ? (
          await client.query('SELECT * FROM source_editions WHERE id = $1 LIMIT 1', [
            String(body.baseSourceEditionId),
          ])
        ).rows[0]
      : await resolveCurrentPublicSourceEdition(client, collectionCode);

    if (!baseEdition || baseEdition.collection_code !== collectionCode) {
      throw httpError(404, 'Base source edition not found for collection');
    }

    const collisionRes = await client.query(
      'SELECT 1 FROM public_editions WHERE collection_code = $1 AND edition_date = $2 LIMIT 1',
      [collectionCode, targetEditionDate]
    );
    if (collisionRes.rowCount > 0) {
      throw httpError(409, `An edition for ${collectionCode} on ${targetEditionDate} already exists`);
    }

    const { draft, draftRevision, approval } = await resolveDraftLink(client, {
      workspaceId,
      draftId: body.draftId || null,
      draftRevisionId: body.draftRevisionId || null,
    });

    const baseCatalog = await loadEditionCatalog({ client, sourceEditionId: baseEdition.id });
    const comparison = buildThreeWayComparison({
      baseCatalog,
      adoptedProvisions,
      draftRevision,
    });

    const adoptedDigest = computeAdoptedDigest({
      collectionCode,
      baseSourceEditionId: baseEdition.id,
      targetEditionDate,
      approvalDate,
      effectiveDate,
      enactingAuthority,
      voteRecord,
      adoptedProvisions,
    });

    const certStatus = comparison.hasDiscrepancy
      ? 'discrepancy_blocked'
      : draftRevision
        ? 'reconciled'
        : 'draft_reconciliation';

    const insRes = await client.query(
      `INSERT INTO enacted_amendments (
         workspace_id, collection_code, base_source_edition_id,
         draft_id, draft_revision_id, approval_id, revision_digest,
         target_edition_date, approval_date, effective_date,
         enacting_authority, vote_record, source_evidence_json,
         adopted_provisions_json, adopted_digest,
         discrepancy_summary_json, has_discrepancy,
         reconciled_by, reconciled_at,
         certification_status, idempotency_key, created_by
       ) VALUES (
         $1, $2, $3,
         $4, $5, $6, $7,
         $8, $9, $10,
         $11, $12, $13::jsonb,
         $14::jsonb, $15,
         $16::jsonb, $17,
         $18, now(),
         $19, $20, $21
       )
       RETURNING *`,
      [
        workspaceId,
        collectionCode,
        baseEdition.id,
        draft ? draft.id : null,
        draftRevision ? draftRevision.id : null,
        approval ? approval.id : null,
        draftRevision ? draftRevision.content_digest : null,
        targetEditionDate,
        approvalDate,
        effectiveDate,
        enactingAuthority,
        voteRecord,
        JSON.stringify(sourceEvidence),
        JSON.stringify(adoptedProvisions),
        adoptedDigest,
        JSON.stringify(comparison),
        comparison.hasDiscrepancy,
        user.id,
        certStatus,
        cleanIdempotencyKey,
        user.id,
      ]
    );
    const created = insRes.rows[0];
    const actorLabel = sanitizeNonPiiLabel(user.displayName || user.display_name, 'Lex Editor');

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id, metadata
       ) VALUES ('amendment', $1, $2, $3, $4, 'enacted_amendment_created', 'enacted_amendment', $5, $6::jsonb)`,
      [
        workspaceId,
        baseEdition.id,
        user.id,
        actorLabel,
        created.id,
        JSON.stringify({
          collectionCode,
          targetEditionDate,
          hasDiscrepancy: comparison.hasDiscrepancy,
        }),
      ]
    );

    return {
      status: 201,
      body: {
        enactedAmendment: formatEnactedAmendment(created),
        comparison,
      },
    };
  });
}

async function reconcileEnactedAmendment({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  enactedAmendmentId,
  body = {},
}) {
  assertUuid(enactedAmendmentId, 'enactedAmendmentId');
  if (body !== null && body !== undefined && (typeof body !== 'object' || Array.isArray(body))) {
    throw httpError(400, 'Request body must be a JSON object');
  }
  const payload = body || {};

  return withTransaction(pool, async (client) => {
    const eaRes = await client.query('SELECT * FROM enacted_amendments WHERE id = $1 FOR UPDATE', [
      enactedAmendmentId,
    ]);
    if (eaRes.rowCount === 0) {
      throw httpError(404, 'Enacted amendment not found');
    }
    const ea = eaRes.rows[0];

    const membership = await workspaceService.getMembership(ea.workspace_id, user.id, { client });
    assertRoleAndCapability({
      workspaceService,
      membership,
      capability: ['amendment_drafting', 'review', 'certify_amendment', 'admin'],
      collectionCode: ea.collection_code,
    });

    if (ea.certification_status === 'published' || ea.certification_status === 'superseded') {
      throw httpError(409, `Cannot reconcile enacted amendment in status "${ea.certification_status}"`);
    }

    const nextAdopted =
      payload.adoptedProvisions !== undefined
        ? normalizeAdoptedProvisions(payload.adoptedProvisions)
        : ea.adopted_provisions_json;

    const nextApprovalDate =
      payload.approvalDate !== undefined
        ? parseIsoDate(payload.approvalDate, 'approvalDate', { required: false })
        : formatDateCol(ea.approval_date);

    const nextEffectiveDate =
      payload.effectiveDate !== undefined
        ? parseIsoDate(payload.effectiveDate, 'effectiveDate', { required: false })
        : formatDateCol(ea.effective_date);

    const nextAuthority =
      payload.enactingAuthority !== undefined
        ? String(payload.enactingAuthority).trim()
        : ea.enacting_authority;
    if (!nextAuthority || nextAuthority.length > MAX_AUTHORITY_LEN) {
      throw httpError(422, `enactingAuthority must be 1 to ${MAX_AUTHORITY_LEN} characters`);
    }

    const nextVoteRecord =
      payload.voteRecord !== undefined ? String(payload.voteRecord).trim() : ea.vote_record;

    const nextSourceEvidence =
      payload.sourceEvidence !== undefined
        ? sanitizeSourceEvidence(payload.sourceEvidence)
        : ea.source_evidence_json;

    const nextDraftId = payload.draftId !== undefined ? payload.draftId : ea.draft_id;
    const nextDraftRevId =
      payload.draftRevisionId !== undefined
        ? payload.draftRevisionId
        : payload.draftId && payload.draftId !== ea.draft_id
          ? null
          : payload.useCurrentRevision
            ? null
            : ea.draft_revision_id;

    const { draft, draftRevision, approval } = await resolveDraftLink(client, {
      workspaceId: ea.workspace_id,
      draftId: nextDraftId,
      draftRevisionId: nextDraftRevId,
    });

    const baseCatalog = await loadEditionCatalog({ client, sourceEditionId: ea.base_source_edition_id });
    const comparison = buildThreeWayComparison({
      baseCatalog,
      adoptedProvisions: nextAdopted,
      draftRevision,
    });

    const targetEditionDate = formatDateCol(ea.target_edition_date);
    const adoptedDigest = computeAdoptedDigest({
      collectionCode: ea.collection_code,
      baseSourceEditionId: ea.base_source_edition_id,
      targetEditionDate,
      approvalDate: nextApprovalDate,
      effectiveDate: nextEffectiveDate,
      enactingAuthority: nextAuthority,
      voteRecord: nextVoteRecord,
      adoptedProvisions: nextAdopted,
    });

    const nextStatus = comparison.hasDiscrepancy
      ? 'discrepancy_blocked'
      : draftRevision
        ? 'reconciled'
        : 'draft_reconciliation';

    const upd = await client.query(
      `UPDATE enacted_amendments
       SET draft_id = $2,
           draft_revision_id = $3,
           approval_id = $4,
           revision_digest = $5,
           approval_date = $6,
           effective_date = $7,
           enacting_authority = $8,
           vote_record = $9,
           source_evidence_json = $10::jsonb,
           adopted_provisions_json = $11::jsonb,
           adopted_digest = $12,
           discrepancy_summary_json = $13::jsonb,
           has_discrepancy = $14,
           reconciled_by = $15,
           reconciled_at = now(),
           certification_status = $16,
           certified_by = NULL,
           certified_by_label = NULL,
           certified_at = NULL,
           certification_note = '',
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [
        ea.id,
        draft ? draft.id : null,
        draftRevision ? draftRevision.id : null,
        approval ? approval.id : null,
        draftRevision ? draftRevision.content_digest : null,
        nextApprovalDate,
        nextEffectiveDate,
        nextAuthority,
        nextVoteRecord,
        JSON.stringify(nextSourceEvidence),
        JSON.stringify(nextAdopted),
        adoptedDigest,
        JSON.stringify(comparison),
        comparison.hasDiscrepancy,
        user.id,
        nextStatus,
      ]
    );

    const updated = upd.rows[0];
    const actorLabel = sanitizeNonPiiLabel(user.displayName || user.display_name, 'Lex Reviewer');
    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id, metadata
       ) VALUES ('amendment', $1, $2, $3, $4, 'enacted_amendment_reconciled', 'enacted_amendment', $5, $6::jsonb)`,
      [
        ea.workspace_id,
        ea.base_source_edition_id,
        user.id,
        actorLabel,
        ea.id,
        JSON.stringify({
          collectionCode: ea.collection_code,
          hasDiscrepancy: comparison.hasDiscrepancy,
          discrepancyCount: comparison.discrepancies.length,
        }),
      ]
    );

    return {
      status: 200,
      body: {
        enactedAmendment: formatEnactedAmendment(updated),
        comparison,
      },
    };
  });
}

async function verifyCertificationPreconditions(client, ea) {
  if (['published', 'superseded'].includes(ea.certification_status)) {
    throw httpError(409, `Cannot certify enacted amendment in status "${ea.certification_status}"`);
  }

  const approvalDate = formatDateCol(ea.approval_date);
  if (!approvalDate) {
    throw httpError(422, 'Legislative approvalDate is required before certification');
  }

  const baseSeRes = await client.query(
    `SELECT se.*, pe.edition_status AS public_edition_status
     FROM source_editions se
     LEFT JOIN public_editions pe ON pe.source_edition_id = se.id
     WHERE se.id = $1
     LIMIT 1`,
    [ea.base_source_edition_id]
  );
  if (baseSeRes.rowCount === 0) {
    throw httpError(404, 'Base source edition not found');
  }
  const baseSe = baseSeRes.rows[0];
  if (!baseSe.is_current_public || (baseSe.public_edition_status && baseSe.public_edition_status !== 'effective')) {
    throw httpError(409, 'Base source edition is no longer the effective public edition');
  }

  if (!ea.draft_id || !ea.draft_revision_id) {
    throw httpError(422, 'An approved amendment draft revision must be linked before certification');
  }

  const draftRes = await client.query('SELECT * FROM amendment_drafts WHERE id = $1 LIMIT 1', [ea.draft_id]);
  if (draftRes.rowCount === 0) {
    throw httpError(404, 'Linked amendment draft not found');
  }
  const draft = draftRes.rows[0];
  if (draft.status === 'archived') {
    throw httpError(409, 'Linked amendment draft is archived');
  }
  if (draft.current_revision_id !== ea.draft_revision_id) {
    throw httpError(409, 'Linked amendment draft has been superseded by a newer revision; reconcile before certifying');
  }

  const revRes = await client.query('SELECT * FROM amendment_revisions WHERE id = $1 LIMIT 1', [
    ea.draft_revision_id,
  ]);
  if (revRes.rowCount === 0) {
    throw httpError(404, 'Linked amendment draft revision not found');
  }
  const draftRevision = revRes.rows[0];

  const appRes = await client.query(
    `SELECT * FROM revision_approvals
     WHERE revision_id = $1 AND status = 'active'
     LIMIT 1`,
    [ea.draft_revision_id]
  );
  if (appRes.rowCount === 0) {
    throw httpError(422, 'Linked draft revision does not have an active approval');
  }
  const approval = appRes.rows[0];
  if (approval.revision_digest !== draftRevision.content_digest) {
    throw httpError(409, 'Draft revision approval digest mismatch');
  }

  const recomputedDigest = computeAdoptedDigest({
    collectionCode: ea.collection_code,
    baseSourceEditionId: ea.base_source_edition_id,
    targetEditionDate: formatDateCol(ea.target_edition_date),
    approvalDate,
    effectiveDate: formatDateCol(ea.effective_date),
    enactingAuthority: ea.enacting_authority,
    voteRecord: ea.vote_record,
    adoptedProvisions: ea.adopted_provisions_json,
  });
  if (recomputedDigest !== ea.adopted_digest) {
    throw httpError(409, 'Adopted amendment digest verification failed');
  }

  const baseCatalog = await loadEditionCatalog({ client, sourceEditionId: ea.base_source_edition_id });
  const comparison = buildThreeWayComparison({
    baseCatalog,
    adoptedProvisions: ea.adopted_provisions_json,
    draftRevision,
  });
  if (comparison.hasDiscrepancy || ea.has_discrepancy || ea.certification_status === 'discrepancy_blocked') {
    throw httpError(422, 'Unresolved 3-way discrepancies block certification; reconcile before certifying', {
      discrepancies: comparison.discrepancies,
    });
  }

  return { draft, draftRevision, approval, baseSe, comparison };
}

async function certifyEnactedAmendment({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  enactedAmendmentId,
  body = {},
}) {
  assertUuid(enactedAmendmentId, 'enactedAmendmentId');
  if (body !== null && body !== undefined && (typeof body !== 'object' || Array.isArray(body))) {
    throw httpError(400, 'Request body must be a JSON object');
  }
  const certificationNote =
    body && typeof body.certificationNote === 'string' ? body.certificationNote.trim() : '';
  if (certificationNote.length > MAX_CERT_NOTE_LEN) {
    throw httpError(422, `certificationNote exceeds ${MAX_CERT_NOTE_LEN} characters`);
  }

  return withTransaction(pool, async (client) => {
    const eaRes = await client.query('SELECT * FROM enacted_amendments WHERE id = $1 FOR UPDATE', [
      enactedAmendmentId,
    ]);
    if (eaRes.rowCount === 0) {
      throw httpError(404, 'Enacted amendment not found');
    }
    const ea = eaRes.rows[0];

    const membership = await workspaceService.getMembership(ea.workspace_id, user.id, { client });
    const policy = assertRoleAndCapability({
      workspaceService,
      membership,
      capability: 'certify_amendment',
      collectionCode: ea.collection_code,
    });

    const { draft, draftRevision, approval, comparison } = await verifyCertificationPreconditions(client, ea);

    if (policy.requireSeparateAmendmentCertifier) {
      if (
        user.id === ea.created_by ||
        (draft.created_by && user.id === draft.created_by) ||
        (draftRevision.actor_user_id && user.id === draftRevision.actor_user_id)
      ) {
        throw httpError(
          403,
          'Workspace release policy requires an amendment certifier separate from the draft author and creator'
        );
      }
    }

    const actorLabel = sanitizeNonPiiLabel(user.displayName || user.display_name, 'Town Certifier');
    const upd = await client.query(
      `UPDATE enacted_amendments
       SET approval_id = $2,
           revision_digest = $3,
           discrepancy_summary_json = $4::jsonb,
           has_discrepancy = false,
           certification_status = 'certified',
           certified_by = $5,
           certified_by_label = $6,
           certified_at = now(),
           certification_note = $7,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [
        ea.id,
        approval.id,
        draftRevision.content_digest,
        JSON.stringify(comparison),
        user.id,
        actorLabel,
        certificationNote,
      ]
    );
    const updated = upd.rows[0];

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id, metadata
       ) VALUES ('amendment', $1, $2, $3, $4, 'enacted_amendment_certified', 'enacted_amendment', $5, $6::jsonb)`,
      [
        ea.workspace_id,
        ea.base_source_edition_id,
        user.id,
        actorLabel,
        ea.id,
        JSON.stringify({
          collectionCode: ea.collection_code,
          targetEditionDate: formatDateCol(ea.target_edition_date),
          adoptedDigest: ea.adopted_digest,
        }),
      ]
    );

    return {
      status: 200,
      body: {
        enactedAmendment: formatEnactedAmendment(updated),
      },
    };
  });
}

function buildTopicsHelper(collectionCode, customTopics = null) {
  const list = Array.isArray(customTopics) && customTopics.length > 0 ? customTopics : topics[collectionCode];
  return (pageNum) => {
    const match = list.filter(([start]) => start <= pageNum).at(-1);
    if (match) return match[1];
    return list[0][1];
  };
}

function computeNewEditionArtifacts({
  enactedAmendment,
  baseSourceEdition,
  basePublicEdition,
  baseCatalog,
  activeStructureGroups = [],
  todayDate,
}) {
  const c = enactedAmendment.collection_code;
  const targetEditionDate = formatDateCol(enactedAmendment.target_edition_date);
  const approvalDate = formatDateCol(enactedAmendment.approval_date);
  const effectiveDate = formatDateCol(enactedAmendment.effective_date) || targetEditionDate;
  const isEffectiveNow = effectiveDate <= todayDate;
  const editionStatus = isEffectiveNow ? 'effective' : 'adopted_pending_effective';

  const sourceEvidence = enactedAmendment.source_evidence_json || {};
  const baseEvidence = (basePublicEdition && basePublicEdition.source_evidence_json) || {};
  const redistributionStatus =
    sourceEvidence.redistributionStatus ||
    (basePublicEdition && basePublicEdition.redistribution_status) ||
    'pending_review';

  const baseTopics =
    Array.isArray(sourceEvidence.topics) && sourceEvidence.topics.length > 0
      ? sourceEvidence.topics
      : Array.isArray(baseEvidence.topics) && baseEvidence.topics.length > 0
        ? baseEvidence.topics
        : topics[c];
  const basePrintedIndexes = Array.isArray(baseEvidence.printedIndexes)
    ? baseEvidence.printedIndexes
    : printedIndexes[c] || [];

  const topicAtFn = buildTopicsHelper(c, baseTopics);

  // Clone base provisions in stream order
  const working = baseCatalog.rows.map((r) => ({
    blockId: r.block_id,
    provisionNum: r.provision_num || null,
    ownerNum: r.owner_num ?? null,
    kind: r.kind || '',
    pageNum: r.page_num,
    text: r.text_content,
    citationRefs: [],
    unchangedFromBase: true,
    oldTextSha256: sha256(r.text_content),
  }));

  // Preserve citationRefs from base original_tuple_json if present
  // (Passed in via baseCatalog.rows if caller selected original_tuple_json)
  for (let i = 0; i < baseCatalog.rows.length; i += 1) {
    const row = baseCatalog.rows[i];
    if (Array.isArray(row.original_tuple_json) && Array.isArray(row.original_tuple_json[6])) {
      working[i].citationRefs = [...row.original_tuple_json[6]];
    }
  }

  const renumberAliases = {};
  const priorLinks = {};
  const affectedPassages = [];

  for (const adopted of enactedAmendment.adopted_provisions_json || []) {
    const lookupBlockId =
      adopted.operation === 'renumber'
        ? adopted.oldBlockId || (adopted.oldProvisionNum ? null : adopted.targetBlockId)
        : adopted.oldBlockId || adopted.targetBlockId;
    const lookupNum = adopted.oldProvisionNum || adopted.provisionNum;
    let idx = -1;
    if (lookupBlockId) {
      idx = working.findIndex((w) => w.blockId === lookupBlockId);
    } else if (lookupNum) {
      idx = working.findIndex((w) => w.provisionNum === lookupNum);
    }

    if (adopted.operation === 'delete') {
      if (idx === -1) {
        throw httpError(409, `Cannot delete unmapped provision ${lookupNum || lookupBlockId}`);
      }
      const removed = working.splice(idx, 1)[0];
      affectedPassages.push({
        blockId: removed.blockId,
        provisionNum: removed.provisionNum,
        reason: `Provision deleted by ${enactedAmendment.enacting_authority}`,
      });
      continue;
    }

    if (adopted.operation === 'add') {
      const newBlockId = adopted.targetBlockId || adopted.provisionNum;
      if (!newBlockId || working.some((w) => w.blockId === newBlockId)) {
        throw httpError(409, `Duplicate or missing blockId "${newBlockId}" for added provision`);
      }
      let insertAt = working.length;
      if (adopted.afterBlockId) {
        const afterIdx = working.findIndex((w) => w.blockId === adopted.afterBlockId);
        if (afterIdx >= 0) insertAt = afterIdx + 1;
      }
      const newEntry = {
        blockId: newBlockId,
        provisionNum: adopted.provisionNum || null,
        ownerNum: adopted.ownerNum !== undefined ? adopted.ownerNum : adopted.provisionNum || null,
        kind: adopted.kind || '',
        pageNum: adopted.pageNum || (working[insertAt - 1] ? working[insertAt - 1].pageNum : 1),
        text: adopted.text,
        citationRefs: adopted.citationRefs || [],
        unchangedFromBase: false,
      };
      working.splice(insertAt, 0, newEntry);
      affectedPassages.push({
        blockId: newEntry.blockId,
        provisionNum: newEntry.provisionNum,
        reason: `Provision added by ${enactedAmendment.enacting_authority}`,
      });
      continue;
    }

    if (idx === -1) {
      throw httpError(409, `Cannot map provision ${lookupNum || lookupBlockId} in base edition`);
    }
    const existing = working[idx];
    const oldBlockId = existing.blockId;
    const oldNum = existing.provisionNum;
    const oldHash = existing.oldTextSha256;
    const newNum = adopted.provisionNum || existing.provisionNum;
    const newBlockId =
      adopted.operation === 'renumber'
        ? adopted.targetBlockId || newNum || oldBlockId
        : existing.blockId;
    const newText = adopted.text;
    const newHash = sha256(newText);

    if (newBlockId !== oldBlockId) {
      if (working.some((w, wIdx) => wIdx !== idx && w.blockId === newBlockId)) {
        throw httpError(409, `Renumber target blockId "${newBlockId}" already exists`);
      }
      if (oldNum) renumberAliases[oldNum] = newBlockId;
      renumberAliases[oldBlockId] = newBlockId;
      // Update ownerNum on child blocks if parent section renumbered
      if (oldNum && newNum && oldNum !== newNum) {
        for (const child of working) {
          if (child.ownerNum === oldNum) {
            child.ownerNum = newNum;
            child.unchangedFromBase = false;
          }
        }
      }
    } else if (oldNum && newNum && oldNum !== newNum) {
      renumberAliases[oldNum] = newBlockId;
    }

    if (oldHash !== newHash) {
      priorLinks[oldHash] = newHash;
    }

    existing.blockId = newBlockId;
    existing.provisionNum = newNum;
    if (adopted.ownerNum !== undefined) existing.ownerNum = adopted.ownerNum;
    else if (oldNum && newNum && existing.ownerNum === oldNum) existing.ownerNum = newNum;
    if (adopted.kind !== undefined) existing.kind = adopted.kind;
    if (adopted.pageNum !== undefined) existing.pageNum = adopted.pageNum;
    existing.text = newText;
    if (adopted.citationRefs) existing.citationRefs = adopted.citationRefs;
    existing.unchangedFromBase = oldHash === newHash && oldBlockId === newBlockId && oldNum === newNum;

    affectedPassages.push({
      blockId: newBlockId,
      provisionNum: newNum,
      reason:
        adopted.operation === 'renumber'
          ? `Provision renumbered (${oldNum || oldBlockId} -> ${newNum || newBlockId}) by ${enactedAmendment.enacting_authority}`
          : `Provision amended by ${enactedAmendment.enacting_authority}`,
    });
  }

  // Update aliases so any alias pointing to a renumbered block resolves to newBlockId
  const baseAliases = { ...(baseSourceEdition.aliases || {}) };
  const cleanedAliases = {};
  const workingIdSet = new Set(working.map((w) => w.blockId));
  for (const [aliasKey, target] of Object.entries(baseAliases)) {
    const cleanTarget = String(target).includes('/') ? String(target).split('/').slice(1).join('/') : String(target);
    const mapped = renumberAliases[cleanTarget] || cleanTarget;
    if (workingIdSet.has(mapped)) {
      cleanedAliases[aliasKey] = mapped;
    }
  }

  const ids = working.map((w) => w.blockId);
  const provisionsIndex = working.map((w, idx) => ({
    blockId: w.blockId,
    provisionNum: w.provisionNum || null,
    ownerNum: w.ownerNum ?? null,
    kind: w.kind || '',
    pageNum: w.pageNum,
    streamIndex: idx,
    textSha256: sha256(w.text),
    citationRefs: w.citationRefs || [],
  }));

  const provisions = working.map((w) => ({
    blockId: w.blockId,
    text: w.text,
  }));

  const newPdfSha256 =
    typeof sourceEvidence.pdfSha256 === 'string' && /^[0-9a-f]{64}$/i.test(sourceEvidence.pdfSha256)
      ? sourceEvidence.pdfSha256.toLowerCase()
      : sha256(JSON.stringify(provisionsIndex));

  const regRows = working.map((w, idx) => [
    w.blockId,
    w.provisionNum || '',
    w.ownerNum ?? undefined,
    w.kind || '',
    w.text,
    topicAtFn(w.pageNum),
    provisionsIndex[idx].citationRefs,
  ]);

  const fingerprint = sha256(
    JSON.stringify({
      edition: targetEditionDate,
      checksum: newPdfSha256,
      aliases: cleanedAliases,
      rows: regRows,
      ids,
    })
  );

  const meta = collectionMeta[c];
  const editionMeta = {
    schema: 1,
    collection: c,
    folder: meta.folder,
    title: meta.title,
    editionDate: targetEditionDate,
    editionStatus,
    sourceUrl: typeof sourceEvidence.sourceUrl === 'string' ? sourceEvidence.sourceUrl : '',
    retrievedAt:
      typeof sourceEvidence.retrievedAt === 'string' ? sourceEvidence.retrievedAt : new Date().toISOString(),
    pdfFilename:
      typeof sourceEvidence.pdfFilename === 'string' && sourceEvidence.pdfFilename.trim()
        ? sourceEvidence.pdfFilename.trim()
        : `${meta.folder}-${targetEditionDate}.pdf`,
    pdfSha256: newPdfSha256,
    fingerprint,
    redistributionStatus,
    printedIndexes: basePrintedIndexes,
    topics: baseTopics,
    aliases: cleanedAliases,
    ids,
    renumberAliases,
    priorLinks,
    approvalDate,
    effectiveDate,
    parentEditionDate: formatDateCol(baseSourceEdition.edition_date),
    enactingAuthority: enactedAmendment.enacting_authority,
  };

  // Structure carry-forward evaluation (only carry forward groups whose children remained unchanged)
  const workingById = new Map(working.map((w, idx) => [w.blockId, { ...w, stream_index: idx }]));
  const numCounts = new Map();
  for (const w of working) {
    if (w.provisionNum) numCounts.set(w.provisionNum, (numCounts.get(w.provisionNum) || 0) + 1);
  }
  const newAmbiguous = new Set();
  for (const [num, cnt] of numCounts.entries()) {
    if (cnt > 1) newAmbiguous.add(num);
  }
  const newCatalogMap = new Map();
  const newSectionsByNum = new Map();
  for (const [idx, w] of working.entries()) {
    const norm = {
      block_id: w.blockId,
      provision_num: w.provisionNum,
      owner_num: w.ownerNum,
      kind: w.kind,
      page_num: w.pageNum,
      stream_index: idx,
    };
    newCatalogMap.set(w.blockId, norm);
    if (w.provisionNum && !newAmbiguous.has(w.provisionNum)) {
      newSectionsByNum.set(w.provisionNum, norm);
    }
  }

  const candidateKeep = [];
  const droppedGroups = [];
  for (const g of activeStructureGroups || []) {
    const allUnchanged =
      Array.isArray(g.children) &&
      g.children.every((cid) => {
        const w = workingById.get(cid);
        return w && w.unchangedFromBase && (!g.parent || w.ownerNum === g.parent);
      });
    if (!allUnchanged) {
      droppedGroups.push(g);
      continue;
    }
    try {
      validateOverlayGroupsAgainstCatalog([g], newCatalogMap, newAmbiguous, c, newSectionsByNum);
      candidateKeep.push(g);
    } catch {
      droppedGroups.push(g);
    }
  }

  let carriedForwardGroups = [];
  if (candidateKeep.length > 0) {
    try {
      carriedForwardGroups = validateOverlayGroupsAgainstCatalog(
        candidateKeep,
        newCatalogMap,
        newAmbiguous,
        c,
        newSectionsByNum
      );
    } catch {
      droppedGroups.push(...candidateKeep);
      carriedForwardGroups = [];
    }
  }

  const amendmentRecord = {
    schema: 1,
    id: enactedAmendment.id,
    collection: c,
    baseEditionDate: formatDateCol(baseSourceEdition.edition_date),
    targetEditionDate,
    approvalDate,
    effectiveDate,
    editionStatus,
    enactingAuthority: enactedAmendment.enacting_authority,
    voteRecord: enactedAmendment.vote_record || '',
    sourceEvidence,
    adoptedDigest: enactedAmendment.adopted_digest,
    adoptedProvisions: enactedAmendment.adopted_provisions_json,
    renumberAliases,
    priorLinks,
    publishedAt: new Date().toISOString(),
  };
  gitArchiveService.assertNoPrivateData(amendmentRecord, `amendments/${enactedAmendment.id}.json`);

  return {
    collectionCode: c,
    folder: meta.folder,
    targetEditionDate,
    approvalDate,
    effectiveDate,
    isEffectiveNow,
    editionStatus,
    redistributionStatus,
    editionMeta,
    provisionsIndex,
    provisions,
    working,
    regRows,
    renumberAliases,
    priorLinks,
    carriedForwardGroups,
    droppedGroups,
    affectedPassages,
    amendmentRecord,
  };
}

module.exports = {
  formatDateCol,
  normalizeProvisionNum,
  normalizeText,
  computeAdoptedDigest,
  formatEnactedAmendment,
  buildThreeWayComparison,
  verifyCertificationPreconditions,
  computeNewEditionArtifacts,
  listEnactedAmendments,
  getEnactedAmendment,
  intakeEnactedAmendment,
  reconcileEnactedAmendment,
  certifyEnactedAmendment,
};
