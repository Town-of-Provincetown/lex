'use strict';

const { withTransaction } = require('../db/pool');
const { sha256 } = require('../lib/crypto');
const docxExporter = require('../lib/docx-exporter');
const baselineService = require('./baseline-service');
const amendmentService = require('./amendment-service');
const ruleLabService = require('./rule-lab-service');
const defaultWorkspaceService = require('./workspace-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_APPROVAL_NOTE_LENGTH = 2000;
const MAX_EXCEPTION_RATIONALE_LENGTH = 2000;

const VALID_EXCEPTION_ITEM_TYPES = new Set([
  'open_thread',
  'pending_suggestion',
  'detached_thread',
  'detached_suggestion',
  'detached_anchor',
  'thread',
  'suggestion',
  'stale_assessment',
  'assessment',
  'rule_lab_assessment',
  'unassessed_scenario',
  'unresolved_scenario',
]);

const THREAD_EXCEPTION_TYPES = new Set([
  'open_thread',
  'detached_thread',
  'detached_anchor',
  'thread',
]);

const SUGGESTION_EXCEPTION_TYPES = new Set([
  'pending_suggestion',
  'detached_suggestion',
  'detached_anchor',
  'suggestion',
]);

const STALE_EXCEPTION_TYPES = new Set([
  'stale_assessment',
  'assessment',
  'rule_lab_assessment',
]);

const VALID_ARTIFACTS = new Set([
  'redline.docx',
  'clean.docx',
  'change-memo.docx',
  'manifest.json',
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

function formatApproval(row) {
  if (!row) return null;
  return {
    id: row.id,
    draftId: row.draft_id,
    revisionId: row.revision_id,
    workspaceId: row.workspace_id,
    baselineEditionId: row.baseline_edition_id,
    revisionDigest: row.revision_digest,
    approvedBy: row.approved_by,
    approvedByLabel: row.approved_by_label,
    approvalNote: row.approval_note || '',
    gateSummary: row.gate_summary_json || {},
    exceptions: Array.isArray(row.exception_records_json) ? row.exception_records_json : [],
    status: row.status,
    supersededByRevisionId: row.superseded_by_revision_id ?? null,
    approvedAt: row.approved_at instanceof Date ? row.approved_at.toISOString() : row.approved_at,
  };
}

function formatExportPackage(row, revisionNumber = null) {
  const manifest = row.manifest_json && typeof row.manifest_json === 'object' ? row.manifest_json : {};
  const manifestJsonBytes = Buffer.byteLength(JSON.stringify(manifest, null, 2), 'utf8');
  const manifestSha = sha256(JSON.stringify(manifest, null, 2));
  const artifactsMeta = manifest.artifacts || {};

  const artifactEntries = ['redline.docx', 'clean.docx', 'change-memo.docx'].map((name) => ({
    name,
    downloadUrl: `/api/amendments/${row.draft_id}/exports/${row.id}/download/${name}`,
    sha256: artifactsMeta[name] ? artifactsMeta[name].sha256 : null,
    bytes: artifactsMeta[name] ? artifactsMeta[name].bytes : null,
    contentType: docxExporter.DOCX_CONTENT_TYPE,
  }));
  artifactEntries.push({
    name: 'manifest.json',
    downloadUrl: `/api/amendments/${row.draft_id}/exports/${row.id}/download/manifest.json`,
    sha256: manifestSha,
    bytes: manifestJsonBytes,
    contentType: 'application/json; charset=utf-8',
  });

  return {
    id: row.id,
    draftId: row.draft_id,
    revisionId: row.revision_id,
    revisionNumber: revisionNumber ?? manifest.revisionNumber ?? null,
    approvalId: row.approval_id ?? null,
    workspaceId: row.workspace_id,
    baselineEditionId: row.baseline_edition_id,
    includeInternalComments: Boolean(row.include_internal_comments),
    manifest,
    artifacts: artifactEntries,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

async function resolveNonPiiUserLabel(db, userId, userObj = null, fallback = 'Lex Reviewer') {
  if (userObj && (userObj.displayName || userObj.display_name)) {
    return docxExporter.sanitizeNonPiiLabel(
      userObj.displayName || userObj.display_name,
      fallback
    );
  }
  const res = await db.query('SELECT display_name FROM users WHERE id = $1 LIMIT 1', [userId]);
  const raw = res.rowCount > 0 ? res.rows[0].display_name : '';
  return docxExporter.sanitizeNonPiiLabel(raw, fallback);
}

async function collectGateItems(db, draft, currentRev) {
  const threadsRes = await db.query(
    `SELECT id, provision_uid, quote_text, anchor_status, thread_status, created_by_label, created_at
     FROM amendment_threads
     WHERE draft_id = $1 AND thread_status = 'open'
     ORDER BY created_at ASC`,
    [draft.id]
  );

  const sugsRes = await db.query(
    `SELECT id, provision_uid, original_text, suggested_text, anchor_status, decision_status, created_by_label, created_at
     FROM amendment_suggestions
     WHERE draft_id = $1 AND decision_status = 'pending'
     ORDER BY created_at ASC`,
    [draft.id]
  );

  const openThreads = threadsRes.rows.map((t) => ({
    id: t.id,
    provisionUid: t.provision_uid,
    quoteText: t.quote_text,
    anchorStatus: t.anchor_status,
    threadStatus: t.thread_status,
    createdByLabel: docxExporter.sanitizeNonPiiLabel(t.created_by_label, 'Reviewer'),
  }));

  const pendingSuggestions = sugsRes.rows.map((s) => ({
    id: s.id,
    provisionUid: s.provision_uid,
    originalText: s.original_text,
    suggestedText: s.suggested_text,
    anchorStatus: s.anchor_status,
    decisionStatus: s.decision_status,
    createdByLabel: docxExporter.sanitizeNonPiiLabel(s.created_by_label, 'Reviewer'),
  }));

  const detachedAnchors = [
    ...openThreads
      .filter((t) => t.anchorStatus === 'detached')
      .map((t) => ({
        itemType: 'detached_thread',
        itemId: t.id,
        provisionUid: t.provisionUid,
        quoteText: t.quoteText,
      })),
    ...pendingSuggestions
      .filter((s) => s.anchorStatus === 'detached')
      .map((s) => ({
        itemType: 'detached_suggestion',
        itemId: s.id,
        provisionUid: s.provisionUid,
        quoteText: s.originalText,
      })),
  ];

  const readiness = currentRev
    ? await ruleLabService.evaluateDraftReadiness(db, {
        workspaceId: draft.workspace_id,
        baselineEditionId: draft.baseline_edition_id,
        draftId: draft.id,
        revisionId: currentRev.id,
        revisionNumber: currentRev.revision_number,
        provisionsSnapshot: currentRev.provisions_snapshot_json || [],
        persist: true,
      })
    : {
        notice: ruleLabService.MANUAL_JUDGMENT_NOTICE,
        totalScenarios: 0,
        staleAssessments: [],
        unresolvedScenarios: [],
        unassessedScenarios: [],
      };

  const blockingItems = [];
  for (const t of openThreads) {
    blockingItems.push({
      itemType: t.anchorStatus === 'detached' ? 'detached_thread' : 'open_thread',
      itemId: t.id,
      title:
        t.anchorStatus === 'detached'
          ? `Detached open thread on "${t.quoteText.slice(0, 60)}"`
          : `Open discussion thread on "${t.quoteText.slice(0, 60)}"`,
      detail: `Anchor status: ${t.anchorStatus}`,
    });
  }
  for (const s of pendingSuggestions) {
    blockingItems.push({
      itemType: s.anchorStatus === 'detached' ? 'detached_suggestion' : 'pending_suggestion',
      itemId: s.id,
      title:
        s.anchorStatus === 'detached'
          ? `Detached pending suggestion on "${s.originalText.slice(0, 60)}"`
          : `Pending suggestion on "${s.originalText.slice(0, 60)}"`,
      detail: `Anchor status: ${s.anchorStatus}`,
    });
  }
  for (const sa of readiness.staleAssessments) {
    blockingItems.push({
      itemType: 'stale_assessment',
      itemId: sa.assessmentId || sa.scenarioId,
      scenarioId: sa.scenarioId,
      assessmentId: sa.assessmentId,
      title: `Stale Rule Lab assessment: ${sa.scenarioTitle}`,
      detail: sa.staleReason || 'Cited provision changed since assessment',
    });
  }

  return {
    openThreads,
    pendingSuggestions,
    detachedAnchors,
    staleAssessments: readiness.staleAssessments,
    unassessedScenarios: readiness.unassessedScenarios,
    unresolvedScenarios: readiness.unresolvedScenarios,
    ruleLabNotice: readiness.notice,
    blockingItems,
    counts: {
      openThreads: openThreads.length,
      pendingSuggestions: pendingSuggestions.length,
      detachedAnchors: detachedAnchors.length,
      staleAssessments: readiness.staleAssessments.length,
      unassessedScenarios: readiness.unassessedScenarios.length,
      unresolvedScenarios: readiness.unresolvedScenarios.length,
      blockingTotal: blockingItems.length,
    },
  };
}

function normalizeExceptions(rawExceptions) {
  if (rawExceptions === undefined || rawExceptions === null) {
    return [];
  }
  if (!Array.isArray(rawExceptions)) {
    throw httpError(400, 'exceptions must be an array');
  }
  const normalized = [];
  for (const entry of rawExceptions) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw httpError(422, 'Each exception must be an object with itemType, itemId, and rationale');
    }
    const itemType = typeof entry.itemType === 'string' ? entry.itemType.trim() : '';
    if (!VALID_EXCEPTION_ITEM_TYPES.has(itemType)) {
      throw httpError(422, `Invalid exception itemType: ${itemType || '(empty)'}`);
    }
    const itemId = typeof entry.itemId === 'string' ? entry.itemId.trim() : '';
    if (!UUID_RE.test(itemId)) {
      throw httpError(422, 'Each exception must include a valid UUID itemId');
    }
    const rationale = typeof entry.rationale === 'string' ? entry.rationale.trim() : '';
    if (!rationale) {
      throw httpError(422, `Exception for ${itemType}:${itemId} requires a non-empty rationale`);
    }
    if (rationale.length > MAX_EXCEPTION_RATIONALE_LENGTH) {
      throw httpError(422, `Exception rationale exceeds ${MAX_EXCEPTION_RATIONALE_LENGTH} characters`);
    }
    normalized.push({ itemType, itemId, rationale });
  }
  return normalized;
}

function findUncoveredBlockingItems(gate, exceptions) {
  const uncovered = [];

  for (const t of gate.openThreads) {
    const covered = exceptions.some(
      (ex) => ex.itemId === t.id && THREAD_EXCEPTION_TYPES.has(ex.itemType)
    );
    if (!covered) {
      uncovered.push({
        itemType: t.anchorStatus === 'detached' ? 'detached_thread' : 'open_thread',
        itemId: t.id,
        title: `Open thread (${t.anchorStatus}): ${t.quoteText.slice(0, 60)}`,
      });
    }
  }

  for (const s of gate.pendingSuggestions) {
    const covered = exceptions.some(
      (ex) => ex.itemId === s.id && SUGGESTION_EXCEPTION_TYPES.has(ex.itemType)
    );
    if (!covered) {
      uncovered.push({
        itemType: s.anchorStatus === 'detached' ? 'detached_suggestion' : 'pending_suggestion',
        itemId: s.id,
        title: `Pending suggestion (${s.anchorStatus}): ${s.originalText.slice(0, 60)}`,
      });
    }
  }

  for (const sa of gate.staleAssessments) {
    const covered = exceptions.some(
      (ex) =>
        STALE_EXCEPTION_TYPES.has(ex.itemType) &&
        ((sa.assessmentId && ex.itemId === sa.assessmentId) || ex.itemId === sa.scenarioId)
    );
    if (!covered) {
      uncovered.push({
        itemType: 'stale_assessment',
        itemId: sa.assessmentId || sa.scenarioId,
        scenarioId: sa.scenarioId,
        assessmentId: sa.assessmentId,
        title: `Stale assessment: ${sa.scenarioTitle}`,
        detail: sa.staleReason,
      });
    }
  }

  return uncovered;
}

async function getApprovalStatus(
  pool,
  { userId, draftId, workspaceService = defaultWorkspaceService }
) {
  const { draft, membership } = await amendmentService.assertDraftAccess(
    pool,
    workspaceService,
    userId,
    draftId
  );

  const curRevRes = draft.current_revision_id
    ? await pool.query('SELECT * FROM amendment_revisions WHERE id = $1 LIMIT 1', [
        draft.current_revision_id,
      ])
    : { rows: [] };
  const currentRev = curRevRes.rows[0] || null;

  const appRes = await pool.query(
    `SELECT * FROM revision_approvals
     WHERE draft_id = $1
     ORDER BY approved_at DESC`,
    [draft.id]
  );
  const activeApprovalRow =
    appRes.rows.find(
      (a) => a.revision_id === draft.current_revision_id && a.status === 'active'
    ) || null;
  const latestApprovalRow = appRes.rows[0] || null;

  const releasePolicy =
    membership && membership.release_policy && typeof membership.release_policy === 'object'
      ? membership.release_policy
      : {};
  const allowSelfApproval = Boolean(releasePolicy.allowSelfApproval);
  const hasApprovalCapability = workspaceService.hasCapability(membership, 'approval');
  const selfApprovalBlocked = Boolean(
    !allowSelfApproval && currentRev && currentRev.actor_user_id === userId
  );
  const canApprove = Boolean(hasApprovalCapability && !selfApprovalBlocked);

  const gate = await collectGateItems(pool, draft, currentRev);

  return {
    draftId: draft.id,
    workspaceId: draft.workspace_id,
    baselineEditionId: draft.baseline_edition_id,
    currentRevisionId: draft.current_revision_id,
    currentRevisionNumber: draft.current_revision_number,
    currentRevisionDigest: currentRev ? currentRev.content_digest : null,
    allowSelfApproval,
    hasApprovalCapability,
    selfApprovalBlocked,
    canApprove,
    readyForApproval: gate.blockingItems.length === 0,
    isApproved: Boolean(activeApprovalRow),
    approval: formatApproval(activeApprovalRow),
    latestApproval: formatApproval(latestApprovalRow),
    counts: gate.counts,
    blockingItems: gate.blockingItems,
    openThreads: gate.openThreads,
    pendingSuggestions: gate.pendingSuggestions,
    detachedAnchors: gate.detachedAnchors,
    staleAssessments: gate.staleAssessments,
    unassessedScenarios: gate.unassessedScenarios,
    unresolvedScenarios: gate.unresolvedScenarios,
    ruleLabNotice: gate.ruleLabNotice,
  };
}

async function approveRevision(
  pool,
  {
    userId,
    user = null,
    draftId,
    revisionId,
    approvalNote = '',
    exceptions = [],
    workspaceService = defaultWorkspaceService,
  }
) {
  assertUuid(draftId, 'draftId');
  assertUuid(revisionId, 'revisionId');

  if (approvalNote !== undefined && approvalNote !== null && typeof approvalNote !== 'string') {
    throw httpError(400, 'approvalNote must be a string');
  }
  const cleanNote = typeof approvalNote === 'string' ? approvalNote.trim() : '';
  if (cleanNote.length > MAX_APPROVAL_NOTE_LENGTH) {
    throw httpError(422, `approvalNote exceeds ${MAX_APPROVAL_NOTE_LENGTH} characters`);
  }

  const normalizedExceptions = normalizeExceptions(exceptions);

  const approval = await withTransaction(pool, async (client) => {
    const { draft, membership } = await amendmentService.assertDraftAccess(
      client,
      workspaceService,
      userId,
      draftId,
      'approval',
      { forUpdate: true }
    );

    const revRes = await client.query(
      'SELECT * FROM amendment_revisions WHERE id = $1 AND draft_id = $2 LIMIT 1',
      [revisionId, draft.id]
    );
    if (revRes.rowCount === 0) {
      throw httpError(404, 'Revision not found for this draft');
    }
    const rev = revRes.rows[0];

    if (draft.current_revision_id !== rev.id) {
      throw httpError(
        409,
        'Revision is stale and no longer the current revision of this draft; review the latest revision'
      );
    }

    const releasePolicy =
      membership && membership.release_policy && typeof membership.release_policy === 'object'
        ? membership.release_policy
        : {};
    const allowSelfApproval = Boolean(releasePolicy.allowSelfApproval);
    if (!allowSelfApproval && rev.actor_user_id === userId) {
      throw httpError(
        403,
        'Self-approval is disallowed by workspace release policy for this revision'
      );
    }

    const dupRes = await client.query(
      'SELECT id, status FROM revision_approvals WHERE revision_id = $1 LIMIT 1',
      [rev.id]
    );
    if (dupRes.rowCount > 0) {
      throw httpError(409, 'Revision has already been approved');
    }

    const gate = await collectGateItems(client, draft, rev);
    const uncoveredItems = findUncoveredBlockingItems(gate, normalizedExceptions);
    if (uncoveredItems.length > 0) {
      throw httpError(
        422,
        'Approval blocked by unresolved review items or stale Rule Lab assessments without recorded exceptions',
        {
          uncoveredItems,
          blockingItems: gate.blockingItems,
          counts: gate.counts,
        }
      );
    }

    const approvedByLabel = await resolveNonPiiUserLabel(client, userId, user, 'Lex Reviewer');

    const gateSummary = {
      openThreads: gate.counts.openThreads,
      pendingSuggestions: gate.counts.pendingSuggestions,
      detachedAnchors: gate.counts.detachedAnchors,
      staleAssessments: gate.counts.staleAssessments,
      unassessedScenarios: gate.counts.unassessedScenarios,
      unresolvedScenarios: gate.counts.unresolvedScenarios,
    };

    const insRes = await client.query(
      `INSERT INTO revision_approvals (
         draft_id, revision_id, workspace_id, baseline_edition_id,
         revision_digest, approved_by, approved_by_label, approval_note,
         gate_summary_json, exception_records_json, status
       ) VALUES (
         $1, $2, $3, $4,
         $5, $6, $7, $8,
         $9::jsonb, $10::jsonb, 'active'
       )
       RETURNING *`,
      [
        draft.id,
        rev.id,
        draft.workspace_id,
        draft.baseline_edition_id,
        rev.content_digest,
        userId,
        approvedByLabel,
        cleanNote,
        JSON.stringify(gateSummary),
        JSON.stringify(normalizedExceptions),
      ]
    );
    const row = insRes.rows[0];

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('review', $1, $2, $3, 'revision_approved', 'revision_approval', $4, $5::jsonb)`,
      [
        draft.workspace_id,
        userId,
        approvedByLabel,
        row.id,
        JSON.stringify({
          draftId: draft.id,
          revisionId: rev.id,
          revisionNumber: rev.revision_number,
          revisionDigest: rev.content_digest,
          exceptionCount: normalizedExceptions.length,
          gateSummary,
        }),
      ]
    );

    return formatApproval(row);
  });

  return {
    status: 201,
    body: { approval },
  };
}

async function createExportPackage(
  pool,
  {
    userId,
    user = null,
    draftId,
    revisionId = null,
    requireApproved = false,
    includeInternalComments = false,
    workspaceService = defaultWorkspaceService,
  }
) {
  assertUuid(draftId, 'draftId');
  if (revisionId !== null && revisionId !== undefined) {
    assertUuid(revisionId, 'revisionId');
  }

  const { draft } = await amendmentService.assertDraftAccess(
    pool,
    workspaceService,
    userId,
    draftId
  );

  if (!draft.current_revision_id) {
    throw httpError(422, 'Draft has no revisions to export');
  }
  if (revisionId && revisionId !== draft.current_revision_id) {
    throw httpError(409, 'Export only supports the current draft revision');
  }

  const revRes = await pool.query('SELECT * FROM amendment_revisions WHERE id = $1 LIMIT 1', [
    draft.current_revision_id,
  ]);
  if (revRes.rowCount === 0) {
    throw httpError(404, 'Current revision not found');
  }
  const currentRevRow = revRes.rows[0];
  const currentRev = amendmentService.formatRevision(currentRevRow);

  const edRes = await pool.query(
    `SELECT id, workspace_id, regulation_code, title, rule_status, is_latest_applicable,
            official_url, retrieved_at, edition_date, edition_label, pdf_sha256,
            page_count, verification_status, confirmed_by, confirmed_at, confirmation_note,
            supersedes_edition_id, created_by, created_at
     FROM baseline_editions WHERE id = $1 LIMIT 1`,
    [draft.baseline_edition_id]
  );
  if (edRes.rowCount === 0) {
    throw httpError(404, 'Baseline edition not found');
  }
  const edRow = edRes.rows[0];
  const edition = {
    id: edRow.id,
    workspaceId: edRow.workspace_id,
    regulationCode: edRow.regulation_code,
    title: edRow.title,
    ruleStatus: edRow.rule_status,
    isLatestApplicable: Boolean(edRow.is_latest_applicable),
    officialUrl: edRow.official_url,
    retrievedAt:
      edRow.retrieved_at instanceof Date ? edRow.retrieved_at.toISOString() : edRow.retrieved_at,
    editionDate:
      edRow.edition_date instanceof Date
        ? edRow.edition_date.toISOString().slice(0, 10)
        : String(edRow.edition_date).slice(0, 10),
    editionLabel: edRow.edition_label || '',
    pdfSha256: edRow.pdf_sha256,
    pageCount: edRow.page_count,
    verificationStatus: edRow.verification_status,
  };
  const effectiveBaseline = await baselineService.getEffectiveBaselineProvisions(
    pool,
    draft.baseline_edition_id
  );

  const appRes = await pool.query(
    `SELECT * FROM revision_approvals
     WHERE draft_id = $1 AND revision_id = $2 AND status = 'active'
     LIMIT 1`,
    [draft.id, currentRev.id]
  );
  const activeApproval = appRes.rowCount > 0 ? formatApproval(appRes.rows[0]) : null;

  if (requireApproved && !activeApproval) {
    throw httpError(
      422,
      'Current revision is not approved; obtain active approval before exporting an approved handoff package'
    );
  }

  const ruleLabCompare = await ruleLabService.compareScenarios(pool, {
    workspaceService,
    userId,
    workspaceId: draft.workspace_id,
    baselineEditionId: draft.baseline_edition_id,
    draftIds: [draft.id],
    revisionIds: { [draft.id]: currentRev.id },
  });
  const ruleLabSummary =
    (ruleLabCompare.alternatives && ruleLabCompare.alternatives[0]) || {
      counts: ruleLabCompare.counts,
      buckets: ruleLabCompare.buckets,
    };

  let reviewThreads = [];
  if (includeInternalComments === true) {
    const thRes = await pool.query(
      `SELECT id, quote_text, anchor_status, thread_status
       FROM amendment_threads
       WHERE draft_id = $1
       ORDER BY created_at ASC`,
      [draft.id]
    );
    const threadIds = thRes.rows.map((r) => r.id);
    const commentsByThread = new Map();
    if (threadIds.length > 0) {
      const cRes = await pool.query(
        `SELECT thread_id, author_label, body, is_internal, created_at
         FROM amendment_comments
         WHERE thread_id = ANY($1::uuid[])
         ORDER BY created_at ASC`,
        [threadIds]
      );
      for (const c of cRes.rows) {
        const list = commentsByThread.get(c.thread_id) || [];
        list.push({
          authorLabel: docxExporter.sanitizeNonPiiLabel(c.author_label, 'Reviewer'),
          body: c.body,
          isInternal: Boolean(c.is_internal),
        });
        commentsByThread.set(c.thread_id, list);
      }
    }
    reviewThreads = thRes.rows.map((t) => ({
      id: t.id,
      quoteText: t.quote_text,
      anchorStatus: t.anchor_status,
      threadStatus: t.thread_status,
      comments: commentsByThread.get(t.id) || [],
    }));
  }

  const revAuthor = docxExporter.sanitizeNonPiiLabel(
    currentRev.actorLabel,
    docxExporter.DEFAULT_NON_PII_AUTHOR
  );
  const exporterLabel = await resolveNonPiiUserLabel(
    pool,
    userId,
    user,
    docxExporter.DEFAULT_NON_PII_AUTHOR
  );

  const { redlineDocxBytes, cleanDocxBytes, memoDocxBytes, manifest } =
    await docxExporter.buildExportPackageBuffers({
      edition,
      draft: amendmentService.formatDraft(draft),
      revision: currentRev,
      approval: activeApproval,
      baselineProvisions: effectiveBaseline,
      draftProvisions: currentRev.provisions,
      ruleLabSummary,
      includeInternalComments: Boolean(includeInternalComments),
      reviewThreads,
      authorLabel: revAuthor,
      generatedAt: new Date(),
    });

  const inserted = await withTransaction(pool, async (client) => {
    const ins = await client.query(
      `INSERT INTO export_packages (
         draft_id, revision_id, approval_id, workspace_id, baseline_edition_id,
         include_internal_comments, redline_docx_bytes, clean_docx_bytes,
         memo_docx_bytes, manifest_json, created_by
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8,
         $9, $10::jsonb, $11
       )
       RETURNING id, draft_id, revision_id, approval_id, workspace_id, baseline_edition_id,
                 include_internal_comments, manifest_json, created_at`,
      [
        draft.id,
        currentRev.id,
        activeApproval ? activeApproval.id : null,
        draft.workspace_id,
        draft.baseline_edition_id,
        Boolean(includeInternalComments),
        redlineDocxBytes,
        cleanDocxBytes,
        memoDocxBytes,
        JSON.stringify(manifest),
        userId,
      ]
    );
    const pkgRow = ins.rows[0];

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('export', $1, $2, $3, 'export_package_created', 'export_package', $4, $5::jsonb)`,
      [
        draft.workspace_id,
        userId,
        exporterLabel,
        pkgRow.id,
        JSON.stringify({
          draftId: draft.id,
          revisionId: currentRev.id,
          revisionNumber: currentRev.revisionNumber,
          approvalId: activeApproval ? activeApproval.id : null,
          includeInternalComments: Boolean(includeInternalComments),
        }),
      ]
    );

    return pkgRow;
  });

  return {
    status: 201,
    body: {
      exportPackage: formatExportPackage(inserted, currentRev.revisionNumber),
    },
  };
}

async function listExportPackages(
  pool,
  { userId, draftId, workspaceService = defaultWorkspaceService }
) {
  await amendmentService.assertDraftAccess(pool, workspaceService, userId, draftId);

  const res = await pool.query(
    `SELECT e.id, e.draft_id, e.revision_id, e.approval_id, e.workspace_id,
            e.baseline_edition_id, e.include_internal_comments, e.manifest_json,
            e.created_at, r.revision_number
     FROM export_packages e
     LEFT JOIN amendment_revisions r ON r.id = e.revision_id
     WHERE e.draft_id = $1
     ORDER BY e.created_at DESC`,
    [draftId]
  );

  return {
    draftId,
    exports: res.rows.map((r) => formatExportPackage(r, r.revision_number)),
  };
}

async function downloadExportArtifact(
  pool,
  { userId, draftId, exportId, artifact, workspaceService = defaultWorkspaceService }
) {
  await amendmentService.assertDraftAccess(pool, workspaceService, userId, draftId);
  assertUuid(exportId, 'exportId');

  if (typeof artifact !== 'string' || !VALID_ARTIFACTS.has(artifact)) {
    throw httpError(
      400,
      'Invalid artifact name; must be redline.docx, clean.docx, change-memo.docx, or manifest.json'
    );
  }

  const colMap = {
    'redline.docx': 'redline_docx_bytes',
    'clean.docx': 'clean_docx_bytes',
    'change-memo.docx': 'memo_docx_bytes',
    'manifest.json': 'manifest_json',
  };
  const col = colMap[artifact];

  const res = await pool.query(
    `SELECT e.${col} AS payload, e.manifest_json, r.revision_number
     FROM export_packages e
     LEFT JOIN amendment_revisions r ON r.id = e.revision_id
     WHERE e.id = $1 AND e.draft_id = $2
     LIMIT 1`,
    [exportId, draftId]
  );
  if (res.rowCount === 0) {
    throw httpError(404, 'Export package not found');
  }

  const row = res.rows[0];
  const revNum = row.revision_number || (row.manifest_json && row.manifest_json.revisionNumber) || 'draft';
  const regSlug = String((row.manifest_json && row.manifest_json.regulationCode) || '555-cmr-3.00')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-');
  const filename = `${regSlug}-rev${revNum}-${artifact}`;

  if (artifact === 'manifest.json') {
    const jsonBytes = Buffer.from(JSON.stringify(row.payload || {}, null, 2), 'utf8');
    return {
      bytes: jsonBytes,
      contentType: 'application/json; charset=utf-8',
      filename,
    };
  }

  return {
    bytes: row.payload,
    contentType: docxExporter.DOCX_CONTENT_TYPE,
    filename,
  };
}

module.exports = {
  VALID_ARTIFACTS,
  getApprovalStatus,
  approveRevision,
  createExportPackage,
  listExportPackages,
  downloadExportArtifact,
};
