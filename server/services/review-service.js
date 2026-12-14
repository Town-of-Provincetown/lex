'use strict';

const { withTransaction } = require('../db/pool');
const { canonicalDigest } = require('../lib/crypto');
const { diffWords, renderAccessibleRedlineHtml } = require('../lib/word-diff');
const crdt = require('../lib/collab-crdt');
const baselineService = require('./baseline-service');
const defaultWorkspaceService = require('./workspace-service');
const amendmentService = require('./amendment-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTEXT_WINDOW_CHARS = 32;
const MAX_COMMENT_LENGTH = 5000;
const MAX_RATIONALE_LENGTH = 2000;
const MAX_SUGGESTED_TEXT_LENGTH = 20000;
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

function tryLoadCollabWs() {
  try {
    return require('../realtime/collab-ws');
  } catch {
    return null;
  }
}

async function notifyBroadcastSync(collabHub, draftId) {
  if (collabHub && typeof collabHub.broadcastSync === 'function') {
    await collabHub.broadcastSync(draftId).catch(() => {});
    return;
  }
  const wsMod = tryLoadCollabWs();
  if (wsMod && typeof wsMod.broadcastSyncToAll === 'function') {
    await wsMod.broadcastSyncToAll(draftId).catch(() => {});
  }
}

function normalizeAuthorityRefs(refs) {
  if (refs === undefined || refs === null) return [];
  if (!Array.isArray(refs)) {
    throw httpError(400, 'authorityRefs must be an array');
  }
  return refs.map((item) => {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) {
        throw httpError(400, 'Each authorityRef must be a non-empty string or object with citation');
      }
      return { citation: trimmed };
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

function hasReviewOrDraftingCapability(membership, workspaceService) {
  return Boolean(
    membership &&
      (workspaceService.hasCapability(membership, 'review') ||
        workspaceService.hasCapability(membership, 'amendment_drafting'))
  );
}

function formatComment(row) {
  if (!row) return null;
  return {
    id: row.id,
    threadId: row.thread_id,
    authorUserId: row.author_user_id ?? null,
    authorLabel: row.author_label,
    body: row.body,
    isInternal: Boolean(row.is_internal),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

function formatThread(row, comments = []) {
  if (!row) return null;
  return {
    id: row.id,
    draftId: row.draft_id,
    workspaceId: row.workspace_id,
    provisionUid: row.provision_uid,
    startOffset: row.start_offset,
    endOffset: row.end_offset,
    quoteText: row.quote_text,
    contextBefore: row.context_before || '',
    contextAfter: row.context_after || '',
    startAtomId: row.start_atom_id ?? null,
    endAtomId: row.end_atom_id ?? null,
    anchoredRevisionId: row.anchored_revision_id,
    anchorStatus: row.anchor_status,
    threadStatus: row.thread_status,
    createdBy: row.created_by ?? null,
    createdByLabel: row.created_by_label,
    resolvedBy: row.resolved_by ?? null,
    resolvedAt: row.resolved_at instanceof Date ? row.resolved_at.toISOString() : (row.resolved_at ?? null),
    reopenedBy: row.reopened_by ?? null,
    reopenedAt: row.reopened_at instanceof Date ? row.reopened_at.toISOString() : (row.reopened_at ?? null),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    comments,
  };
}

function formatSuggestion(row) {
  if (!row) return null;
  return {
    id: row.id,
    draftId: row.draft_id,
    workspaceId: row.workspace_id,
    provisionUid: row.provision_uid,
    startOffset: row.start_offset,
    endOffset: row.end_offset,
    originalText: row.original_text,
    suggestedText: row.suggested_text,
    contextBefore: row.context_before || '',
    contextAfter: row.context_after || '',
    startAtomId: row.start_atom_id ?? null,
    endAtomId: row.end_atom_id ?? null,
    rationale: row.rationale || '',
    authorityRefs: Array.isArray(row.authority_refs) ? row.authority_refs : [],
    anchoredRevisionId: row.anchored_revision_id,
    anchorStatus: row.anchor_status,
    decisionStatus: row.decision_status,
    decidedBy: row.decided_by ?? null,
    decidedByLabel: row.decided_by_label ?? null,
    decidedAt: row.decided_at instanceof Date ? row.decided_at.toISOString() : (row.decided_at ?? null),
    decisionRationale: row.decision_rationale ?? null,
    decisionIdempotencyKey: row.decision_idempotency_key ?? null,
    appliedRevisionId: row.applied_revision_id ?? null,
    createdBy: row.created_by ?? null,
    createdByLabel: row.created_by_label,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function findAllOccurrences(haystack, needle) {
  if (!needle) return [];
  const positions = [];
  let idx = haystack.indexOf(needle, 0);
  while (idx !== -1) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + 1);
  }
  return positions;
}

function findUniqueContextQuoteMatch(text, contextBefore, quote, contextAfter) {
  const before = String(contextBefore || '');
  const after = String(contextAfter || '');
  const q = String(quote ?? '');

  if (q.length === 0) {
    if (!before && !after) return null;
    const combined = `${before}${after}`;
    const combinedMatches = findAllOccurrences(text, combined);
    if (combinedMatches.length === 1) {
      const pos = combinedMatches[0] + before.length;
      return { startOffset: pos, endOffset: pos };
    }
    if (!before && after && text.startsWith(after)) {
      const afterMatches = findAllOccurrences(text, after);
      if (afterMatches.length === 1) {
        return { startOffset: 0, endOffset: 0 };
      }
    }
    if (!after && before && text.endsWith(before)) {
      const beforeMatches = findAllOccurrences(text, before);
      if (beforeMatches.length === 1) {
        return { startOffset: text.length, endOffset: text.length };
      }
    }
    return null;
  }

  const occurrences = findAllOccurrences(text, q);
  if (occurrences.length === 0) return null;

  const exactContextMatches = occurrences.filter((idx) => {
    const beforeOk = !before || text.slice(0, idx).endsWith(before);
    const afterOk = !after || text.slice(idx + q.length).startsWith(after);
    return beforeOk && afterOk;
  });
  if (exactContextMatches.length === 1) {
    return {
      startOffset: exactContextMatches[0],
      endOffset: exactContextMatches[0] + q.length,
    };
  }
  if (exactContextMatches.length > 1) {
    return null;
  }

  // Try partial/one-sided context match when surrounding text on one side was edited
  const minCtx = 6;
  const beforeTail = before.length >= minCtx ? before.slice(-Math.min(before.length, 12)) : before;
  const afterHead = after.length >= minCtx ? after.slice(0, Math.min(after.length, 12)) : after;

  const sideMatches = occurrences.filter((idx) => {
    const beforeHit = Boolean(beforeTail) && text.slice(0, idx).endsWith(beforeTail);
    const afterHit = Boolean(afterHead) && text.slice(idx + q.length).startsWith(afterHead);
    if (before && after) return beforeHit || afterHit;
    if (before) return beforeHit;
    if (after) return afterHit;
    return true;
  });
  if (sideMatches.length === 1) {
    return {
      startOffset: sideMatches[0],
      endOffset: sideMatches[0] + q.length,
    };
  }

  // If the quote itself is unique and distinctive within the provision
  if (occurrences.length === 1 && (q.length >= 12 || (!before && !after))) {
    return {
      startOffset: occurrences[0],
      endOffset: occurrences[0] + q.length,
    };
  }

  return null;
}

function spansOverlap(aStart, aEnd, bStart, bEnd) {
  if (aStart < aEnd && bStart < bEnd) {
    return aStart < bEnd && bStart < aEnd;
  }
  if (aStart === aEnd && bStart === bEnd) {
    return aStart === bStart;
  }
  if (aStart < aEnd && bStart === bEnd) {
    return aStart < bStart && bStart < aEnd;
  }
  if (bStart < bEnd && aStart === aEnd) {
    return bStart < aStart && aStart < bEnd;
  }
  return false;
}

function relocateSingleRow(row, quoteText, prov, crdtProv) {
  if (!prov || prov.status === 'deleted') {
    return {
      anchorStatus: 'detached',
      startOffset: row.start_offset,
      endOffset: row.end_offset,
      startAtomId: row.start_atom_id ?? null,
      endAtomId: row.end_atom_id ?? null,
    };
  }

  const text = String(prov.text ?? '');
  const q = String(quoteText ?? '');

  if (crdtProv && row.start_atom_id && (q.length === 0 || row.end_atom_id)) {
    if (q.length > 0) {
      const relocated = crdt.relocateAtomSpan(crdtProv, row.start_atom_id, row.end_atom_id, q);
      if (relocated && text.slice(relocated.startOffset, relocated.endOffset) === q) {
        const moved =
          relocated.startOffset !== row.start_offset || relocated.endOffset !== row.end_offset;
        const anchorStatus = moved
          ? 'reanchored'
          : row.anchor_status === 'reanchored'
            ? 'reanchored'
            : 'attached';
        return {
          anchorStatus,
          startOffset: relocated.startOffset,
          endOffset: relocated.endOffset,
          startAtomId: row.start_atom_id,
          endAtomId: row.end_atom_id,
        };
      }
    } else {
      const startKey = crdt.atomIdKey(row.start_atom_id);
      const fullIdx = crdtProv.atoms.findIndex((a) => crdt.atomIdKey(a.id) === startKey);
      if (fullIdx !== -1 && !crdtProv.atoms[fullIdx].deleted) {
        let visPos = 0;
        for (let i = 0; i <= fullIdx; i += 1) {
          if (!crdtProv.atoms[i].deleted) visPos += 1;
        }
        const afterPrefix = String(row.context_after || '').slice(
          0,
          Math.min(String(row.context_after || '').length, 8)
        );
        const beforeSuffix = String(row.context_before || '').slice(
          -Math.min(String(row.context_before || '').length, 8)
        );
        const beforeOk = !beforeSuffix || text.slice(0, visPos).endsWith(beforeSuffix);
        const afterOk = !afterPrefix || text.slice(visPos).startsWith(afterPrefix);
        if (beforeOk && afterOk) {
          const moved = visPos !== row.start_offset || visPos !== row.end_offset;
          const anchorStatus = moved
            ? 'reanchored'
            : row.anchor_status === 'reanchored'
              ? 'reanchored'
              : 'attached';
          return {
            anchorStatus,
            startOffset: visPos,
            endOffset: visPos,
            startAtomId: row.start_atom_id,
            endAtomId: row.end_atom_id ?? row.start_atom_id,
          };
        }
      }
    }
  }

  const fallback = findUniqueContextQuoteMatch(text, row.context_before, q, row.context_after);
  if (fallback) {
    const moved = fallback.startOffset !== row.start_offset || fallback.endOffset !== row.end_offset;
    let nextStartAtomId = row.start_atom_id ?? null;
    let nextEndAtomId = row.end_atom_id ?? null;
    if (crdtProv && crdt.materializeProvisionText(crdtProv) === text) {
      const span = crdt.getAtomSpanForOffsets(crdtProv, fallback.startOffset, fallback.endOffset);
      nextStartAtomId = span.startAtomId;
      nextEndAtomId = span.endAtomId;
    }
    const anchorStatus =
      !crdtProv && !moved && row.anchor_status === 'attached' ? 'attached' : 'reanchored';
    return {
      anchorStatus,
      startOffset: fallback.startOffset,
      endOffset: fallback.endOffset,
      startAtomId: nextStartAtomId,
      endAtomId: nextEndAtomId,
    };
  }

  return {
    anchorStatus: 'detached',
    startOffset: row.start_offset,
    endOffset: row.end_offset,
    startAtomId: row.start_atom_id ?? null,
    endAtomId: row.end_atom_id ?? null,
  };
}

async function relocateAnchorsForRevision(
  client,
  { draftId, revisionId: _revisionId, provisions, crdtSnapshot, replacedSpan = null }
) {
  const provByUid = new Map((provisions || []).map((p) => [p.provisionUid, p]));
  const crdtState = crdtSnapshot
    ? crdtSnapshot.provisionNodeMap
      ? crdtSnapshot
      : crdt.deserializeCrdtState(crdtSnapshot)
    : null;

  const threadsRes = await client.query(
    `SELECT * FROM amendment_threads
     WHERE draft_id = $1 AND thread_status = 'open'
     ORDER BY created_at ASC`,
    [draftId]
  );

  for (const thread of threadsRes.rows) {
    const prov = provByUid.get(thread.provision_uid) || null;
    const crdtProv = crdtState ? crdtState.provisions[thread.provision_uid] || null : null;
    const next = relocateSingleRow(thread, thread.quote_text, prov, crdtProv);
    if (
      next.anchorStatus !== thread.anchor_status ||
      next.startOffset !== thread.start_offset ||
      next.endOffset !== thread.end_offset ||
      next.startAtomId !== (thread.start_atom_id ?? null) ||
      next.endAtomId !== (thread.end_atom_id ?? null)
    ) {
      await client.query(
        `UPDATE amendment_threads
         SET anchor_status = $2,
             start_offset = $3,
             end_offset = $4,
             start_atom_id = $5,
             end_atom_id = $6,
             updated_at = now()
         WHERE id = $1`,
        [
          thread.id,
          next.anchorStatus,
          next.startOffset,
          next.endOffset,
          next.startAtomId,
          next.endAtomId,
        ]
      );
    }
  }

  const sugsRes = await client.query(
    `SELECT * FROM amendment_suggestions
     WHERE draft_id = $1 AND decision_status = 'pending'
     ORDER BY created_at ASC`,
    [draftId]
  );

  const preAcceptOffsets =
    replacedSpan && replacedSpan.preAcceptOffsetsBySuggestionId
      ? replacedSpan.preAcceptOffsetsBySuggestionId
      : null;

  for (const sug of sugsRes.rows) {
    if (replacedSpan && sug.id === replacedSpan.acceptedSuggestionId) continue;

    if (replacedSpan && sug.provision_uid === replacedSpan.provisionUid) {
      const pre = preAcceptOffsets && preAcceptOffsets.get(sug.id);
      const cmpStart = pre ? pre.startOffset : sug.start_offset;
      const cmpEnd = pre ? pre.endOffset : sug.end_offset;
      if (spansOverlap(replacedSpan.startOffset, replacedSpan.endOffset, cmpStart, cmpEnd)) {
        await client.query(
          `UPDATE amendment_suggestions
           SET decision_status = 'superseded',
               anchor_status = 'detached',
               updated_at = now()
           WHERE id = $1`,
          [sug.id]
        );
        continue;
      }
    }

    const prov = provByUid.get(sug.provision_uid) || null;
    const crdtProv = crdtState ? crdtState.provisions[sug.provision_uid] || null : null;
    const next = relocateSingleRow(sug, sug.original_text, prov, crdtProv);
    if (
      next.anchorStatus !== sug.anchor_status ||
      next.startOffset !== sug.start_offset ||
      next.endOffset !== sug.end_offset ||
      next.startAtomId !== (sug.start_atom_id ?? null) ||
      next.endAtomId !== (sug.end_atom_id ?? null)
    ) {
      await client.query(
        `UPDATE amendment_suggestions
         SET anchor_status = $2,
             start_offset = $3,
             end_offset = $4,
             start_atom_id = $5,
             end_atom_id = $6,
             updated_at = now()
         WHERE id = $1`,
        [
          sug.id,
          next.anchorStatus,
          next.startOffset,
          next.endOffset,
          next.startAtomId,
          next.endAtomId,
        ]
      );
    }
  }
}

async function resolveAnchorContext(client, draft, { provisionUid, startOffset, endOffset, anchoredRevisionId }) {
  if (typeof provisionUid !== 'string' || !provisionUid.trim()) {
    throw httpError(400, 'provisionUid is required');
  }
  const cleanUid = provisionUid.trim();

  if (!Number.isInteger(startOffset) || startOffset < 0) {
    throw httpError(400, 'startOffset must be a non-negative integer');
  }
  if (!Number.isInteger(endOffset) || endOffset < startOffset) {
    throw httpError(400, 'endOffset must be an integer >= startOffset');
  }

  const targetRevisionId = anchoredRevisionId
    ? assertUuid(anchoredRevisionId, 'anchoredRevisionId')
    : draft.current_revision_id;

  const revRes = await client.query(
    `SELECT * FROM amendment_revisions WHERE id = $1 AND draft_id = $2 LIMIT 1`,
    [targetRevisionId, draft.id]
  );
  if (revRes.rowCount === 0) {
    throw httpError(404, 'Anchored revision not found for draft');
  }
  const targetRev = revRes.rows[0];
  const provisions = Array.isArray(targetRev.provisions_snapshot_json)
    ? targetRev.provisions_snapshot_json
    : [];
  const targetProv = provisions.find((p) => p.provisionUid === cleanUid);
  if (!targetProv) {
    throw httpError(404, `Provision ${cleanUid} not found in revision`);
  }
  if (targetProv.status === 'deleted') {
    throw httpError(422, 'Cannot anchor to a deleted provision');
  }

  const text = String(targetProv.text ?? '');
  if (endOffset > text.length) {
    throw httpError(400, `endOffset (${endOffset}) exceeds provision text length (${text.length})`);
  }

  const quoteText = text.slice(startOffset, endOffset);
  const contextBefore = text.slice(Math.max(0, startOffset - CONTEXT_WINDOW_CHARS), startOffset);
  const contextAfter = text.slice(endOffset, Math.min(text.length, endOffset + CONTEXT_WINDOW_CHARS));

  const crdtState = targetRev.crdt_snapshot_json
    ? crdt.deserializeCrdtState(targetRev.crdt_snapshot_json)
    : crdt.createCrdtStateFromProvisions(provisions, 0);
  const crdtProv = crdtState.provisions[cleanUid] || null;
  let startAtomId = null;
  let endAtomId = null;
  if (crdtProv && crdt.materializeProvisionText(crdtProv) === text) {
    const span = crdt.getAtomSpanForOffsets(crdtProv, startOffset, endOffset);
    startAtomId = span.startAtomId;
    endAtomId = span.endAtomId;
  }

  return {
    provisionUid: cleanUid,
    anchoredRevisionId: targetRev.id,
    startOffset,
    endOffset,
    quoteText,
    contextBefore,
    contextAfter,
    startAtomId,
    endAtomId,
    isCurrentRevision: targetRev.id === draft.current_revision_id,
  };
}

async function createThread({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  body,
}) {
  assertUuid(draftId, 'draftId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const commentText =
    typeof payload.body === 'string'
      ? payload.body.trim()
      : typeof payload.commentBody === 'string'
        ? payload.commentBody.trim()
        : typeof payload.comment === 'string'
          ? payload.comment.trim()
          : '';
  if (!commentText || commentText.length > MAX_COMMENT_LENGTH) {
    throw httpError(400, `Comment body must be 1 to ${MAX_COMMENT_LENGTH} characters`);
  }
  const isInternal = payload.isInternal !== undefined ? Boolean(payload.isInternal) : true;
  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  const thread = await withTransaction(pool, async (client) => {
    const { draft, membership } = await amendmentService.assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId,
      null,
      { forUpdate: true }
    );
    if (!hasReviewOrDraftingCapability(membership, workspaceService)) {
      throw httpError(403, 'Access denied');
    }

    const anchor = await resolveAnchorContext(client, draft, {
      provisionUid: payload.provisionUid,
      startOffset: payload.startOffset,
      endOffset: payload.endOffset,
      anchoredRevisionId: payload.anchoredRevisionId || null,
    });

    const threadIns = await client.query(
      `INSERT INTO amendment_threads (
         draft_id, workspace_id, provision_uid, start_offset, end_offset,
         quote_text, context_before, context_after, start_atom_id, end_atom_id,
         anchored_revision_id, anchor_status, thread_status,
         created_by, created_by_label
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'attached', 'open', $12, $13)
       RETURNING *`,
      [
        draft.id,
        draft.workspace_id,
        anchor.provisionUid,
        anchor.startOffset,
        anchor.endOffset,
        anchor.quoteText,
        anchor.contextBefore,
        anchor.contextAfter,
        anchor.startAtomId,
        anchor.endAtomId,
        anchor.anchoredRevisionId,
        user.id,
        actorLabel,
      ]
    );
    let threadRow = threadIns.rows[0];

    const commentIns = await client.query(
      `INSERT INTO amendment_comments (
         thread_id, author_user_id, author_label, body, is_internal
       ) VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [threadRow.id, user.id, actorLabel, commentText, isInternal]
    );
    const commentRow = commentIns.rows[0];

    if (!anchor.isCurrentRevision && draft.current_revision_id) {
      const curRevRes = await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [
        draft.current_revision_id,
      ]);
      const currentRev = curRevRes.rows[0];
      if (currentRev) {
        const crdtState = currentRev.crdt_snapshot_json
          ? crdt.deserializeCrdtState(currentRev.crdt_snapshot_json)
          : null;
        const prov = (currentRev.provisions_snapshot_json || []).find(
          (p) => p.provisionUid === threadRow.provision_uid
        );
        const crdtProv = crdtState ? crdtState.provisions[threadRow.provision_uid] || null : null;
        const next = relocateSingleRow(threadRow, threadRow.quote_text, prov, crdtProv);
        const upd = await client.query(
          `UPDATE amendment_threads
           SET anchor_status = $2, start_offset = $3, end_offset = $4,
               start_atom_id = $5, end_atom_id = $6, updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [
            threadRow.id,
            next.anchorStatus,
            next.startOffset,
            next.endOffset,
            next.startAtomId,
            next.endAtomId,
          ]
        );
        threadRow = upd.rows[0];
      }
    }

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('review', $1, $2, $3, 'thread_created', 'amendment_thread', $4, $5::jsonb)`,
      [
        draft.workspace_id,
        user.id,
        actorLabel,
        threadRow.id,
        JSON.stringify({
          draftId: draft.id,
          provisionUid: threadRow.provision_uid,
          anchoredRevisionId: threadRow.anchored_revision_id,
          anchorStatus: threadRow.anchor_status,
        }),
      ]
    );

    return formatThread(threadRow, [formatComment(commentRow)]);
  });

  return {
    status: 201,
    body: { thread },
  };
}

async function addComment({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  threadId,
  body,
}) {
  assertUuid(draftId, 'draftId');
  assertUuid(threadId, 'threadId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const commentText = typeof payload.body === 'string' ? payload.body.trim() : '';
  if (!commentText || commentText.length > MAX_COMMENT_LENGTH) {
    throw httpError(400, `Comment body must be 1 to ${MAX_COMMENT_LENGTH} characters`);
  }
  const isInternal = payload.isInternal !== undefined ? Boolean(payload.isInternal) : true;
  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  return withTransaction(pool, async (client) => {
    const { draft, membership } = await amendmentService.assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId
    );
    if (!hasReviewOrDraftingCapability(membership, workspaceService)) {
      throw httpError(403, 'Access denied');
    }

    const thRes = await client.query(
      `SELECT * FROM amendment_threads WHERE id = $1 AND draft_id = $2 FOR UPDATE`,
      [threadId, draftId]
    );
    if (thRes.rowCount === 0) {
      throw httpError(404, 'Review thread not found');
    }

    const commentIns = await client.query(
      `INSERT INTO amendment_comments (
         thread_id, author_user_id, author_label, body, is_internal
       ) VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [threadId, user.id, actorLabel, commentText, isInternal]
    );

    const updThread = await client.query(
      `UPDATE amendment_threads SET updated_at = now() WHERE id = $1 RETURNING *`,
      [threadId]
    );
    const commentsRes = await client.query(
      `SELECT * FROM amendment_comments WHERE thread_id = $1 ORDER BY created_at ASC`,
      [threadId]
    );

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('review', $1, $2, $3, 'thread_comment_added', 'amendment_thread', $4, $5::jsonb)`,
      [
        draft.workspace_id,
        user.id,
        actorLabel,
        threadId,
        JSON.stringify({ draftId: draft.id, commentId: commentIns.rows[0].id }),
      ]
    );

    return {
      status: 201,
      body: {
        comment: formatComment(commentIns.rows[0]),
        thread: formatThread(updThread.rows[0], commentsRes.rows.map(formatComment)),
      },
    };
  });
}

async function resolveThread({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  threadId,
  body,
}) {
  assertUuid(draftId, 'draftId');
  assertUuid(threadId, 'threadId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const noteText =
    typeof payload.body === 'string'
      ? payload.body.trim()
      : typeof payload.note === 'string'
        ? payload.note.trim()
        : '';
  if (noteText.length > MAX_COMMENT_LENGTH) {
    throw httpError(400, `Comment body exceeds ${MAX_COMMENT_LENGTH} characters`);
  }
  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  return withTransaction(pool, async (client) => {
    const { draft, membership } = await amendmentService.assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId
    );
    if (!hasReviewOrDraftingCapability(membership, workspaceService)) {
      throw httpError(403, 'Access denied');
    }

    const thRes = await client.query(
      `SELECT * FROM amendment_threads WHERE id = $1 AND draft_id = $2 FOR UPDATE`,
      [threadId, draftId]
    );
    if (thRes.rowCount === 0) {
      throw httpError(404, 'Review thread not found');
    }
    let threadRow = thRes.rows[0];

    if (noteText) {
      await client.query(
        `INSERT INTO amendment_comments (
           thread_id, author_user_id, author_label, body, is_internal
         ) VALUES ($1, $2, $3, $4, true)`,
        [threadId, user.id, actorLabel, noteText]
      );
    }

    if (threadRow.thread_status !== 'resolved') {
      const upd = await client.query(
        `UPDATE amendment_threads
         SET thread_status = 'resolved',
             resolved_by = $2,
             resolved_at = now(),
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [threadId, user.id]
      );
      threadRow = upd.rows[0];

      await client.query(
        `INSERT INTO editorial_events (
           event_category, workspace_id, actor_user_id, actor_label, action,
           target_type, target_id, metadata
         ) VALUES ('review', $1, $2, $3, 'thread_resolved', 'amendment_thread', $4, $5::jsonb)`,
        [
          draft.workspace_id,
          user.id,
          actorLabel,
          threadId,
          JSON.stringify({ draftId: draft.id }),
        ]
      );
    }

    const commentsRes = await client.query(
      `SELECT * FROM amendment_comments WHERE thread_id = $1 ORDER BY created_at ASC`,
      [threadId]
    );

    return {
      status: 200,
      body: {
        thread: formatThread(threadRow, commentsRes.rows.map(formatComment)),
      },
    };
  });
}

async function reopenThread({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  threadId,
  body,
}) {
  assertUuid(draftId, 'draftId');
  assertUuid(threadId, 'threadId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const noteText =
    typeof payload.body === 'string'
      ? payload.body.trim()
      : typeof payload.note === 'string'
        ? payload.note.trim()
        : '';
  if (noteText.length > MAX_COMMENT_LENGTH) {
    throw httpError(400, `Comment body exceeds ${MAX_COMMENT_LENGTH} characters`);
  }
  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  return withTransaction(pool, async (client) => {
    const { draft, membership } = await amendmentService.assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId
    );
    if (!hasReviewOrDraftingCapability(membership, workspaceService)) {
      throw httpError(403, 'Access denied');
    }

    const thRes = await client.query(
      `SELECT * FROM amendment_threads WHERE id = $1 AND draft_id = $2 FOR UPDATE`,
      [threadId, draftId]
    );
    if (thRes.rowCount === 0) {
      throw httpError(404, 'Review thread not found');
    }
    let threadRow = thRes.rows[0];

    if (noteText) {
      await client.query(
        `INSERT INTO amendment_comments (
           thread_id, author_user_id, author_label, body, is_internal
         ) VALUES ($1, $2, $3, $4, true)`,
        [threadId, user.id, actorLabel, noteText]
      );
    }

    let anchorFields = {
      anchorStatus: threadRow.anchor_status,
      startOffset: threadRow.start_offset,
      endOffset: threadRow.end_offset,
      startAtomId: threadRow.start_atom_id ?? null,
      endAtomId: threadRow.end_atom_id ?? null,
    };

    if (draft.current_revision_id) {
      const curRevRes = await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [
        draft.current_revision_id,
      ]);
      const currentRev = curRevRes.rows[0];
      if (currentRev) {
        const crdtState = currentRev.crdt_snapshot_json
          ? crdt.deserializeCrdtState(currentRev.crdt_snapshot_json)
          : null;
        const prov = (currentRev.provisions_snapshot_json || []).find(
          (p) => p.provisionUid === threadRow.provision_uid
        );
        const crdtProv = crdtState ? crdtState.provisions[threadRow.provision_uid] || null : null;
        anchorFields = relocateSingleRow(threadRow, threadRow.quote_text, prov, crdtProv);
      }
    }

    const upd = await client.query(
      `UPDATE amendment_threads
       SET thread_status = 'open',
           anchor_status = $2,
           start_offset = $3,
           end_offset = $4,
           start_atom_id = $5,
           end_atom_id = $6,
           reopened_by = $7,
           reopened_at = now(),
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [
        threadId,
        anchorFields.anchorStatus,
        anchorFields.startOffset,
        anchorFields.endOffset,
        anchorFields.startAtomId,
        anchorFields.endAtomId,
        user.id,
      ]
    );
    threadRow = upd.rows[0];

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('review', $1, $2, $3, 'thread_reopened', 'amendment_thread', $4, $5::jsonb)`,
      [
        draft.workspace_id,
        user.id,
        actorLabel,
        threadId,
        JSON.stringify({ draftId: draft.id, anchorStatus: threadRow.anchor_status }),
      ]
    );

    const commentsRes = await client.query(
      `SELECT * FROM amendment_comments WHERE thread_id = $1 ORDER BY created_at ASC`,
      [threadId]
    );

    return {
      status: 200,
      body: {
        thread: formatThread(threadRow, commentsRes.rows.map(formatComment)),
      },
    };
  });
}

async function createSuggestion({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  body,
}) {
  assertUuid(draftId, 'draftId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (typeof payload.suggestedText !== 'string') {
    throw httpError(400, 'suggestedText must be a string');
  }
  if (payload.suggestedText.length > MAX_SUGGESTED_TEXT_LENGTH) {
    throw httpError(422, `suggestedText exceeds ${MAX_SUGGESTED_TEXT_LENGTH} characters`);
  }
  const rationale = typeof payload.rationale === 'string' ? payload.rationale.trim() : '';
  if (rationale.length > MAX_RATIONALE_LENGTH) {
    throw httpError(422, `rationale exceeds ${MAX_RATIONALE_LENGTH} characters`);
  }
  const authorityRefs = normalizeAuthorityRefs(payload.authorityRefs);
  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  const suggestion = await withTransaction(pool, async (client) => {
    const { draft, membership } = await amendmentService.assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId,
      null,
      { forUpdate: true }
    );
    if (!hasReviewOrDraftingCapability(membership, workspaceService)) {
      throw httpError(403, 'Access denied');
    }

    const anchor = await resolveAnchorContext(client, draft, {
      provisionUid: payload.provisionUid,
      startOffset: payload.startOffset,
      endOffset: payload.endOffset,
      anchoredRevisionId: payload.anchoredRevisionId || null,
    });

    const sugIns = await client.query(
      `INSERT INTO amendment_suggestions (
         draft_id, workspace_id, provision_uid, start_offset, end_offset,
         original_text, suggested_text, context_before, context_after,
         start_atom_id, end_atom_id, rationale, authority_refs,
         anchored_revision_id, anchor_status, decision_status,
         created_by, created_by_label
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, 'attached', 'pending', $15, $16)
       RETURNING *`,
      [
        draft.id,
        draft.workspace_id,
        anchor.provisionUid,
        anchor.startOffset,
        anchor.endOffset,
        anchor.quoteText,
        payload.suggestedText,
        anchor.contextBefore,
        anchor.contextAfter,
        anchor.startAtomId,
        anchor.endAtomId,
        rationale,
        JSON.stringify(authorityRefs),
        anchor.anchoredRevisionId,
        user.id,
        actorLabel,
      ]
    );
    let sugRow = sugIns.rows[0];

    if (!anchor.isCurrentRevision && draft.current_revision_id) {
      const curRevRes = await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [
        draft.current_revision_id,
      ]);
      const currentRev = curRevRes.rows[0];
      if (currentRev) {
        const crdtState = currentRev.crdt_snapshot_json
          ? crdt.deserializeCrdtState(currentRev.crdt_snapshot_json)
          : null;
        const prov = (currentRev.provisions_snapshot_json || []).find(
          (p) => p.provisionUid === sugRow.provision_uid
        );
        const crdtProv = crdtState ? crdtState.provisions[sugRow.provision_uid] || null : null;
        const next = relocateSingleRow(sugRow, sugRow.original_text, prov, crdtProv);
        const upd = await client.query(
          `UPDATE amendment_suggestions
           SET anchor_status = $2, start_offset = $3, end_offset = $4,
               start_atom_id = $5, end_atom_id = $6, updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [
            sugRow.id,
            next.anchorStatus,
            next.startOffset,
            next.endOffset,
            next.startAtomId,
            next.endAtomId,
          ]
        );
        sugRow = upd.rows[0];
      }
    }

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('review', $1, $2, $3, 'suggestion_created', 'amendment_suggestion', $4, $5::jsonb)`,
      [
        draft.workspace_id,
        user.id,
        actorLabel,
        sugRow.id,
        JSON.stringify({
          draftId: draft.id,
          provisionUid: sugRow.provision_uid,
          anchoredRevisionId: sugRow.anchored_revision_id,
          anchorStatus: sugRow.anchor_status,
        }),
      ]
    );

    return formatSuggestion(sugRow);
  });

  return {
    status: 201,
    body: { suggestion },
  };
}

async function decideSuggestion({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  draftId,
  sugId,
  body,
  collabHub = null,
}) {
  assertUuid(draftId, 'draftId');
  assertUuid(sugId, 'sugId');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const decision = payload.decision;
  if (decision !== 'accept' && decision !== 'reject') {
    throw httpError(400, "decision must be 'accept' or 'reject'");
  }

  const expectedRevision = payload.expectedRevision;
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw httpError(400, 'expectedRevision must be a non-negative integer');
  }

  const decisionRationale =
    typeof payload.decisionRationale === 'string' ? payload.decisionRationale.trim() : '';
  if (!decisionRationale) {
    throw httpError(400, 'decisionRationale is required');
  }
  if (decisionRationale.length > MAX_RATIONALE_LENGTH) {
    throw httpError(422, `decisionRationale exceeds ${MAX_RATIONALE_LENGTH} characters`);
  }

  const idempotencyKey =
    typeof payload.idempotencyKey === 'string' ? payload.idempotencyKey.trim() : '';
  if (!idempotencyKey || idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw httpError(400, 'idempotencyKey is required');
  }

  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  const result = await withTransaction(pool, async (client) => {
    const { draft } = await amendmentService.assertDraftAccess(
      client,
      workspaceService,
      user.id,
      draftId,
      'amendment_drafting',
      { forUpdate: true }
    );

    // Check idempotency key first (unique per draft_id)
    const dupRes = await client.query(
      `SELECT * FROM amendment_suggestions
       WHERE draft_id = $1 AND decision_idempotency_key = $2
       LIMIT 1`,
      [draftId, idempotencyKey]
    );
    if (dupRes.rowCount > 0) {
      const existingSug = dupRes.rows[0];
      if (existingSug.id !== sugId) {
        return {
          status: 409,
          body: {
            error: 'idempotencyKey already recorded for a different suggestion in this draft',
          },
        };
      }
      let appliedRev = null;
      if (existingSug.applied_revision_id) {
        const revRes = await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [
          existingSug.applied_revision_id,
        ]);
        if (revRes.rowCount > 0) {
          appliedRev = amendmentService.formatRevision(revRes.rows[0]);
        }
      }
      return {
        status: 200,
        broadcast: false,
        body: {
          draft: amendmentService.formatDraft(draft),
          suggestion: formatSuggestion(existingSug),
          revision: appliedRev,
        },
      };
    }

    const sugRes = await client.query(
      `SELECT * FROM amendment_suggestions
       WHERE id = $1 AND draft_id = $2
       FOR UPDATE`,
      [sugId, draftId]
    );
    if (sugRes.rowCount === 0) {
      throw httpError(404, 'Suggestion not found');
    }
    const sug = sugRes.rows[0];

    if (sug.decision_status !== 'pending') {
      return {
        status: 409,
        body: {
          error: `Suggestion already decided (${sug.decision_status})`,
          suggestion: formatSuggestion(sug),
        },
      };
    }

    if (draft.current_revision_number !== expectedRevision) {
      return {
        status: 409,
        body: {
          error: 'Revision conflict',
          expectedRevision,
          currentRevisionNumber: draft.current_revision_number,
        },
      };
    }

    if (decision === 'reject') {
      const rejUpd = await client.query(
        `UPDATE amendment_suggestions
         SET decision_status = 'rejected',
             decided_by = $2,
             decided_by_label = $3,
             decided_at = now(),
             decision_rationale = $4,
             decision_idempotency_key = $5,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [sug.id, user.id, actorLabel, decisionRationale, idempotencyKey]
      );

      await client.query(
        `INSERT INTO editorial_events (
           event_category, workspace_id, actor_user_id, actor_label, action,
           target_type, target_id, metadata
         ) VALUES ('review', $1, $2, $3, 'suggestion_rejected', 'amendment_suggestion', $4, $5::jsonb)`,
        [
          draft.workspace_id,
          user.id,
          actorLabel,
          sug.id,
          JSON.stringify({
            draftId: draft.id,
            provisionUid: sug.provision_uid,
            revisionNumber: draft.current_revision_number,
          }),
        ]
      );

      return {
        status: 200,
        broadcast: false,
        body: {
          draft: amendmentService.formatDraft(draft),
          suggestion: formatSuggestion(rejUpd.rows[0]),
          revision: null,
        },
      };
    }

    // decision === 'accept'
    if (sug.anchor_status === 'detached') {
      throw httpError(422, 'Cannot accept a detached suggestion');
    }

    const curRevRes = await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [
      draft.current_revision_id,
    ]);
    const currentRev = curRevRes.rows[0];
    if (!currentRev) {
      throw httpError(409, 'Draft has no current revision');
    }

    const effectiveBaseline = await baselineService.getEffectiveBaselineProvisions(
      client,
      draft.baseline_edition_id
    );
    const { crdtState, tailCount, maxServerSeq } =
      await amendmentService.loadLatestCrdtStateWithTailOps(client, draft, currentRev);

    const startingProvisions = (
      tailCount > 0
        ? crdt.materializeProvisions(crdtState)
        : currentRev.provisions_snapshot_json || []
    ).map((p) => ({
      ...p,
      authorityRefs: Array.isArray(p.authorityRefs) ? p.authorityRefs.map((r) => ({ ...r })) : [],
      flags: p.flags ? { ...p.flags } : {},
    }));

    const targetProv = startingProvisions.find((p) => p.provisionUid === sug.provision_uid);
    if (!targetProv || targetProv.status === 'deleted') {
      throw httpError(422, 'Target provision no longer exists or is deleted');
    }

    let applyStart = sug.start_offset;
    let applyEnd = sug.end_offset;

    if (tailCount > 0) {
      const crdtProv = crdtState.provisions[sug.provision_uid] || null;
      const liveReloc = relocateSingleRow(sug, sug.original_text, targetProv, crdtProv);
      if (liveReloc.anchorStatus === 'detached') {
        throw httpError(422, 'Suggestion anchor no longer matches current text');
      }
      applyStart = liveReloc.startOffset;
      applyEnd = liveReloc.endOffset;
    }

    const currentSlice = String(targetProv.text ?? '').slice(applyStart, applyEnd);
    if (currentSlice !== sug.original_text) {
      throw httpError(422, 'Current provision text no longer matches suggestion originalText');
    }

    // Capture pre-accept positions for other pending suggestions if tailCount > 0
    const preAcceptOffsetsBySuggestionId = new Map();
    if (tailCount > 0) {
      const otherSugsRes = await client.query(
        `SELECT * FROM amendment_suggestions
         WHERE draft_id = $1 AND decision_status = 'pending' AND id <> $2 AND provision_uid = $3`,
        [draft.id, sug.id, sug.provision_uid]
      );
      const crdtProv = crdtState.provisions[sug.provision_uid] || null;
      for (const other of otherSugsRes.rows) {
        const rel = relocateSingleRow(other, other.original_text, targetProv, crdtProv);
        if (rel.anchorStatus !== 'detached') {
          preAcceptOffsetsBySuggestionId.set(other.id, {
            startOffset: rel.startOffset,
            endOffset: rel.endOffset,
          });
        }
      }
    }

    const oldText = String(targetProv.text ?? '');
    targetProv.text = `${oldText.slice(0, applyStart)}${sug.suggested_text}${oldText.slice(applyEnd)}`;
    if (targetProv.status !== 'inserted') {
      targetProv.status = 'modified';
    }
    if (sug.rationale && !targetProv.rationale) {
      targetProv.rationale = sug.rationale;
    } else if (sug.rationale && targetProv.rationale && !targetProv.rationale.includes(sug.rationale)) {
      targetProv.rationale = `${targetProv.rationale}\n${sug.rationale}`;
    }
    if (Array.isArray(sug.authority_refs) && sug.authority_refs.length > 0) {
      const existingCitations = new Set(targetProv.authorityRefs.map((r) => r.citation));
      for (const ref of sug.authority_refs) {
        if (ref && ref.citation && !existingCitations.has(ref.citation)) {
          targetProv.authorityRefs.push({ ...ref });
          existingCitations.add(ref.citation);
        }
      }
    }

    const finalized = amendmentService.recomputeProvisionFlagsAndRefs(
      startingProvisions,
      effectiveBaseline
    );
    const nextRevNumber = draft.current_revision_number + 1;
    const nextCrdtSnapshot = crdt.reconcileCrdtWithSnapshot(
      crdtState,
      finalized,
      nextRevNumber,
      maxServerSeq
    );

    const contentDigest = canonicalDigest({
      baselineEditionId: draft.baseline_edition_id,
      provisions: finalized,
    });

    const revIns = await client.query(
      `INSERT INTO amendment_revisions (
         draft_id, revision_number, parent_revision_id, baseline_edition_id,
         actor_user_id, actor_label, idempotency_key, operation,
         restored_from_revision_id, summary_note,
         provisions_snapshot_json, crdt_snapshot_json, content_digest
       ) VALUES ($1, $2, $3, $4, $5, $6, NULL, 'suggestion_accept', NULL, $7, $8::jsonb, $9::jsonb, $10)
       RETURNING *`,
      [
        draft.id,
        nextRevNumber,
        draft.current_revision_id || null,
        draft.baseline_edition_id,
        user.id,
        actorLabel,
        decisionRationale.slice(0, 500),
        JSON.stringify(finalized),
        JSON.stringify(nextCrdtSnapshot),
        contentDigest,
      ]
    );
    const revRow = revIns.rows[0];

    const updDraft = await client.query(
      `UPDATE amendment_drafts
       SET current_revision_id = $2,
           current_revision_number = $3,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [draft.id, revRow.id, nextRevNumber]
    );
    const draftRow = updDraft.rows[0];

    // Auto-supersede any active approval for this draft
    await client.query(
      `UPDATE revision_approvals
       SET status = 'superseded', superseded_by_revision_id = $2
       WHERE draft_id = $1 AND status = 'active'`,
      [draft.id, revRow.id]
    );

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('review', $1, $2, $3, 'suggestion_accepted', 'amendment_suggestion', $4, $5::jsonb)`,
      [
        draft.workspace_id,
        user.id,
        actorLabel,
        sug.id,
        JSON.stringify({
          draftId: draft.id,
          revisionId: revRow.id,
          revisionNumber: nextRevNumber,
          provisionUid: sug.provision_uid,
          suggestionId: sug.id,
          contentDigest,
        }),
      ]
    );

    const accUpd = await client.query(
      `UPDATE amendment_suggestions
       SET decision_status = 'accepted',
           decided_by = $2,
           decided_by_label = $3,
           decided_at = now(),
           decision_rationale = $4,
           decision_idempotency_key = $5,
           applied_revision_id = $6,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [sug.id, user.id, actorLabel, decisionRationale, idempotencyKey, revRow.id]
    );

    await relocateAnchorsForRevision(client, {
      draftId: draft.id,
      revisionId: revRow.id,
      provisions: finalized,
      crdtSnapshot: nextCrdtSnapshot,
      replacedSpan: {
        provisionUid: sug.provision_uid,
        startOffset: applyStart,
        endOffset: applyEnd,
        acceptedSuggestionId: sug.id,
        preAcceptOffsetsBySuggestionId,
      },
    });

    return {
      status: 200,
      broadcast: true,
      body: {
        draft: amendmentService.formatDraft(draftRow),
        suggestion: formatSuggestion(accUpd.rows[0]),
        revision: amendmentService.formatRevision(revRow),
      },
    };
  });

  if (result.broadcast) {
    await notifyBroadcastSync(collabHub, draftId);
  }
  return {
    status: result.status,
    body: result.body,
  };
}

function buildInitialBaselineProvisions(effectiveBaseline) {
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
  }));
}

function diffProvisionSnapshots(prevProvisions, curProvisions) {
  const prevByUid = new Map((prevProvisions || []).map((p) => [p.provisionUid, p]));
  const curByUid = new Map((curProvisions || []).map((p) => [p.provisionUid, p]));
  const changed = [];

  for (const cur of curProvisions || []) {
    const prev = prevByUid.get(cur.provisionUid) || null;
    const prevText = prev && prev.status !== 'deleted' ? String(prev.text ?? '') : '';
    const curText = cur.status !== 'deleted' ? String(cur.text ?? '') : '';

    let changeType = 'unchanged';
    if (!prev || (prev.status === 'deleted' && cur.status !== 'deleted')) {
      changeType = 'inserted';
    } else if (cur.status === 'deleted' && prev.status !== 'deleted') {
      changeType = 'deleted';
    } else if (prevText !== curText) {
      changeType = 'modified';
    } else if (prev.ordinal !== cur.ordinal || (cur.flags && cur.flags.reordered && !prev.flags?.reordered)) {
      changeType = 'reordered';
    }

    if (changeType !== 'unchanged') {
      const tokens = diffWords(prevText, curText);
      changed.push({
        provisionUid: cur.provisionUid,
        baselineAnchorKey: cur.baselineAnchorKey ?? prev?.baselineAnchorKey ?? null,
        sectionNum: cur.sectionNum || prev?.sectionNum || '',
        label: cur.label || prev?.label || '',
        changeType,
        previousText: prevText,
        currentText: curText,
        wordDiff: tokens,
        redlineHtml: renderAccessibleRedlineHtml(tokens),
        rationale: cur.rationale || '',
        authorityRefs: cur.authorityRefs || [],
      });
    }
  }

  for (const prev of prevProvisions || []) {
    if (curByUid.has(prev.provisionUid)) continue;
    const prevText = prev.status !== 'deleted' ? String(prev.text ?? '') : '';
    const tokens = diffWords(prevText, '');
    changed.push({
      provisionUid: prev.provisionUid,
      baselineAnchorKey: prev.baselineAnchorKey ?? null,
      sectionNum: prev.sectionNum || '',
      label: prev.label || '',
      changeType: 'deleted',
      previousText: prevText,
      currentText: '',
      wordDiff: tokens,
      redlineHtml: renderAccessibleRedlineHtml(tokens),
      rationale: prev.rationale || '',
      authorityRefs: prev.authorityRefs || [],
    });
  }

  return changed;
}

async function getReviewItems(pool, { userId, draftId, workspaceService = defaultWorkspaceService }) {
  const { draft } = await amendmentService.assertDraftAccess(
    pool,
    workspaceService,
    userId,
    draftId
  );

  const threadsRes = await pool.query(
    `SELECT * FROM amendment_threads
     WHERE draft_id = $1
     ORDER BY created_at ASC`,
    [draftId]
  );
  const threadIds = threadsRes.rows.map((t) => t.id);
  const commentsByThread = new Map();
  if (threadIds.length > 0) {
    const commentsRes = await pool.query(
      `SELECT * FROM amendment_comments
       WHERE thread_id = ANY($1::uuid[])
       ORDER BY created_at ASC`,
      [threadIds]
    );
    for (const c of commentsRes.rows) {
      const list = commentsByThread.get(c.thread_id) || [];
      list.push(formatComment(c));
      commentsByThread.set(c.thread_id, list);
    }
  }
  const threads = threadsRes.rows.map((t) => formatThread(t, commentsByThread.get(t.id) || []));

  const sugsRes = await pool.query(
    `SELECT * FROM amendment_suggestions
     WHERE draft_id = $1
     ORDER BY created_at ASC`,
    [draftId]
  );
  const suggestions = sugsRes.rows.map(formatSuggestion);

  const cursorRes = await pool.query(
    `SELECT * FROM amendment_review_cursors
     WHERE draft_id = $1 AND user_id = $2
     LIMIT 1`,
    [draftId, userId]
  );
  const cursorRow = cursorRes.rows[0] || null;
  const lastReviewedRevisionNumber = cursorRow ? cursorRow.last_reviewed_revision_number : 0;
  const lastReviewedRevisionId = cursorRow ? cursorRow.last_reviewed_revision_id : null;

  let changedPassagesSinceLastReview = [];
  if (draft.current_revision_id && lastReviewedRevisionNumber < draft.current_revision_number) {
    const curRevRes = await pool.query('SELECT * FROM amendment_revisions WHERE id = $1', [
      draft.current_revision_id,
    ]);
    const currentRev = curRevRes.rows[0];
    if (currentRev) {
      let prevProvisions;
      if (lastReviewedRevisionNumber > 0) {
        const prevRevRes = await pool.query(
          `SELECT * FROM amendment_revisions
           WHERE draft_id = $1 AND revision_number = $2
           LIMIT 1`,
          [draftId, lastReviewedRevisionNumber]
        );
        prevProvisions = prevRevRes.rows[0]
          ? prevRevRes.rows[0].provisions_snapshot_json || []
          : [];
      } else {
        const effective = await baselineService.getEffectiveBaselineProvisions(
          pool,
          draft.baseline_edition_id
        );
        prevProvisions = buildInitialBaselineProvisions(effective);
      }

      changedPassagesSinceLastReview = diffProvisionSnapshots(
        prevProvisions,
        currentRev.provisions_snapshot_json || []
      );
    }
  }

  const openThreadsCount = threads.filter((t) => t.threadStatus === 'open').length;
  const resolvedThreadsCount = threads.filter((t) => t.threadStatus === 'resolved').length;
  const pendingSuggestionsCount = suggestions.filter((s) => s.decisionStatus === 'pending').length;
  const detachedThreadsCount = threads.filter(
    (t) => t.threadStatus === 'open' && t.anchorStatus === 'detached'
  ).length;
  const detachedSuggestionsCount = suggestions.filter(
    (s) => s.decisionStatus === 'pending' && s.anchorStatus === 'detached'
  ).length;
  const detachedAnchorsCount = detachedThreadsCount + detachedSuggestionsCount;

  return {
    draftId: draft.id,
    currentRevisionId: draft.current_revision_id,
    currentRevisionNumber: draft.current_revision_number,
    threads,
    suggestions,
    counts: {
      openThreads: openThreadsCount,
      resolvedThreads: resolvedThreadsCount,
      pendingSuggestions: pendingSuggestionsCount,
      detachedThreads: detachedThreadsCount,
      detachedSuggestions: detachedSuggestionsCount,
      detachedAnchors: detachedAnchorsCount,
      totalThreads: threads.length,
      totalSuggestions: suggestions.length,
    },
    reviewCursor: {
      lastReviewedRevisionId,
      lastReviewedRevisionNumber,
      currentRevisionNumber: draft.current_revision_number,
      updatedAt: cursorRow
        ? cursorRow.updated_at instanceof Date
          ? cursorRow.updated_at.toISOString()
          : cursorRow.updated_at
        : null,
    },
    changedPassagesSinceLastReview,
  };
}

async function updateReviewCursor(
  pool,
  { userId, draftId, revisionId = null, workspaceService = defaultWorkspaceService }
) {
  const { draft } = await amendmentService.assertDraftAccess(
    pool,
    workspaceService,
    userId,
    draftId
  );

  const targetRevisionId = revisionId
    ? assertUuid(revisionId, 'revisionId')
    : draft.current_revision_id;
  if (!targetRevisionId) {
    throw httpError(409, 'Draft has no revisions yet');
  }

  const revRes = await pool.query(
    `SELECT id, revision_number FROM amendment_revisions
     WHERE id = $1 AND draft_id = $2
     LIMIT 1`,
    [targetRevisionId, draft.id]
  );
  if (revRes.rowCount === 0) {
    throw httpError(404, 'Revision not found for draft');
  }
  const rev = revRes.rows[0];

  const upserted = await pool.query(
    `INSERT INTO amendment_review_cursors (
       workspace_id, draft_id, user_id, last_reviewed_revision_id, last_reviewed_revision_number, updated_at
     ) VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (draft_id, user_id)
     DO UPDATE SET
       last_reviewed_revision_id = EXCLUDED.last_reviewed_revision_id,
       last_reviewed_revision_number = EXCLUDED.last_reviewed_revision_number,
       updated_at = now()
     RETURNING *`,
    [draft.workspace_id, draft.id, userId, rev.id, rev.revision_number]
  );
  const row = upserted.rows[0];

  return {
    reviewCursor: {
      workspaceId: row.workspace_id,
      draftId: row.draft_id,
      userId: row.user_id,
      lastReviewedRevisionId: row.last_reviewed_revision_id,
      lastReviewedRevisionNumber: row.last_reviewed_revision_number,
      updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    },
  };
}

module.exports = {
  relocateAnchorsForRevision,
  createThread,
  addComment,
  resolveThread,
  reopenThread,
  createSuggestion,
  decideSuggestion,
  getReviewItems,
  updateReviewCursor,
  formatThread,
  formatComment,
  formatSuggestion,
};
