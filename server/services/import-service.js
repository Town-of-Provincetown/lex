'use strict';

const { canonicalDigest } = require('../lib/crypto');
const { withTransaction } = require('../db/pool');
const { collectionMeta } = require('../seed/topics');
const {
  loadEditionCatalog,
  validateOverlayGroupsAgainstCatalog,
} = require('../lib/structure-validator');
const {
  UUID_RE,
  VALID_COLLECTIONS,
  VALID_SCOPES,
  formatDocument,
  formatRevision,
} = require('./document-service');
const defaultWorkspaceService = require('./workspace-service');

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_EVENTS_PER_COLLECTION = 5000;

function httpError(status, message, extra = null) {
  const err = new Error(message);
  err.status = status;
  if (extra) err.extra = extra;
  return err;
}

function makeOriginalTupleString(row) {
  return JSON.stringify([
    row.block_id,
    row.owner_num ?? null,
    row.provision_num ?? '',
    row.text_content,
  ]);
}

function parsePartTuple(partStr) {
  if (typeof partStr !== 'string') {
    throw httpError(422, 'Malformed block tuple: expected string');
  }
  let parsed;
  try {
    parsed = JSON.parse(partStr);
  } catch {
    throw httpError(422, 'Malformed block tuple: invalid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length !== 4) {
    throw httpError(422, 'Malformed block tuple: expected 4-element array');
  }
  const [blockId, ownerNum, provisionNum, textContent] = parsed;
  if (
    typeof blockId !== 'string' ||
    !blockId ||
    (ownerNum !== null && ownerNum !== undefined && typeof ownerNum !== 'string') ||
    (provisionNum !== null && provisionNum !== undefined && typeof provisionNum !== 'string') ||
    typeof textContent !== 'string'
  ) {
    throw httpError(422, 'Malformed block tuple: invalid field types');
  }
  return { blockId, ownerNum: ownerNum ?? null, provisionNum: provisionNum ?? '', textContent };
}

function groupRecordFromItems(type, items, catalog) {
  const isList = type === 'ol' || type === 'ul';
  return {
    type,
    children: items.map((p) => p.block_id),
    parent: isList ? items[0].owner_num : null,
    numbering: 'preserve',
    citation: isList ? 'parent' : 'individual',
  };
}

function groupKey(group) {
  return JSON.stringify({
    type: group.type,
    children: group.children,
    parent: group.parent ?? null,
    numbering: group.numbering || 'preserve',
    citation: group.citation || (group.type === 'ol' || group.type === 'ul' ? 'parent' : 'individual'),
  });
}

function buildBaseGroupsFromHistory(baseSha, historyRows, catalog) {
  if (!baseSha) {
    return { found: true, groups: [] };
  }
  const targetIdx = historyRows.findIndex((r) => r.revision_sha === baseSha);
  if (targetIdx === -1) {
    return { found: false, groups: [] };
  }

  let active = [];
  for (let i = 0; i <= targetIdx; i += 1) {
    const meta = historyRows[i].metadata || {};
    const removeKeys = new Set((meta.remove || []).map(groupKey));
    const kept = active.filter((g) => !removeKeys.has(groupKey(g)));
    const added = Array.isArray(meta.add) ? meta.add : [];
    const candidate = kept.concat(added);
    active = validateOverlayGroupsAgainstCatalog(
      candidate,
      catalog.provisionsById,
      catalog.ambiguousSet,
      catalog.collectionCode,
      catalog.sectionsByNum
    );
  }
  return { found: true, groups: active };
}

function validateExportEnvelope(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw httpError(400, 'Import payload must be a JSON object');
  }
  if (payload.schema !== 'lex-draft-export/v1') {
    throw httpError(422, 'Unsupported export schema; expected "lex-draft-export/v1"');
  }
  if (typeof payload.exportDigest !== 'string' || !SHA256_HEX_RE.test(payload.exportDigest)) {
    throw httpError(422, 'Invalid or missing exportDigest');
  }
  const { exportDigest, ...rest } = payload;
  const computed = canonicalDigest(rest);
  if (exportDigest !== computed) {
    throw httpError(422, 'Export digest mismatch: payload may be corrupted or tampered');
  }

  if (!payload.collections || typeof payload.collections !== 'object' || Array.isArray(payload.collections)) {
    throw httpError(400, 'collections must be an object');
  }

  const keys = Object.keys(payload.collections);
  if (keys.length === 0) {
    throw httpError(400, 'collections must contain at least one collection');
  }
  for (const c of keys) {
    if (!VALID_COLLECTIONS.has(c)) {
      throw httpError(400, `Invalid collection code "${c}"`);
    }
    const entry = payload.collections[c];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw httpError(400, `Collection "${c}" entry must be an object`);
    }
    const ed = entry.edition ?? entry.sourceEditionId;
    if (typeof ed !== 'string' || !ed.trim()) {
      throw httpError(400, `Collection "${c}" is missing edition`);
    }
    if (typeof entry.checksum !== 'string' || !entry.checksum.trim()) {
      throw httpError(400, `Collection "${c}" is missing checksum`);
    }
    if (entry.base !== undefined && entry.base !== null && typeof entry.base !== 'string') {
      throw httpError(400, `Collection "${c}" base must be a string or null`);
    }
    if (entry.events !== undefined) {
      if (!Array.isArray(entry.events)) {
        throw httpError(400, `Collection "${c}" events must be an array`);
      }
      if (entry.events.length > MAX_EVENTS_PER_COLLECTION) {
        throw httpError(422, `Collection "${c}" events exceeds ${MAX_EVENTS_PER_COLLECTION} entries`);
      }
    }
    if (entry.previousEvents !== undefined) {
      if (!Array.isArray(entry.previousEvents)) {
        throw httpError(400, `Collection "${c}" previousEvents must be an array`);
      }
      if (entry.previousEvents.length > MAX_EVENTS_PER_COLLECTION) {
        throw httpError(
          422,
          `Collection "${c}" previousEvents exceeds ${MAX_EVENTS_PER_COLLECTION} entries`
        );
      }
    }
    const explicitGroups = entry.groups ?? entry.overlayGroups;
    if (explicitGroups !== undefined && !Array.isArray(explicitGroups)) {
      throw httpError(400, `Collection "${c}" groups must be an array`);
    }
  }

  return {
    importDigest: exportDigest,
    origin: typeof payload.origin === 'string' ? payload.origin : '',
    exportedAt: typeof payload.exportedAt === 'string' ? payload.exportedAt : null,
    ownerLabel: typeof payload.ownerLabel === 'string' ? payload.ownerLabel : '',
    collections: payload.collections,
  };
}

function replayCollectionEvents(events, seedGroups, catalog, originalsByStr, staleCitations) {
  const seed = seedGroups.map((g, i) => ({
    id: -1 - i,
    record: g,
    items: g.children.map((bid) => catalog.provisionsById.get(bid)),
  }));

  const activeGroups = new Set(seed);
  const blockOwnerGroup = new Map();
  for (const s of seed) {
    for (const item of s.items) {
      blockOwnerGroup.set(item.block_id, s);
    }
  }

  const log = [];
  const redoStack = [];
  const findById = (id) => (id < 0 ? seed[-id - 1] : log[id]?.change || null);

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      throw httpError(422, `Malformed editorial event at index ${i}`);
    }
    if (!Number.isFinite(ev.time) || Math.abs(ev.time) > 8.64e15) {
      throw httpError(422, `Invalid event timestamp at index ${i}`);
    }

    if (ev.redo !== undefined) {
      if (!Number.isInteger(ev.redo)) {
        throw httpError(422, `Invalid redo index at event ${i}`);
      }
      const change = redoStack.at(-1);
      if (!change || change.id !== ev.redo) {
        staleCitations.push({
          type: 'event_replay',
          eventIndex: i,
          reason: 'Redo event could not be replayed against current catalog',
        });
        log.push({ event: ev, change: null });
        continue;
      }
      if (change.before) {
        activeGroups.delete(change.before);
        for (const p of change.before.items) blockOwnerGroup.delete(p.block_id);
      }
      activeGroups.add(change);
      for (const p of change.items) blockOwnerGroup.set(p.block_id, change);
      redoStack.pop();
      log.push({ event: ev, change });
      continue;
    }

    if (ev.undo !== undefined) {
      if (!Number.isInteger(ev.undo)) {
        throw httpError(422, `Invalid undo index at event ${i}`);
      }
      const change = findById(ev.undo);
      if (!change || ev.undo !== change.id || !activeGroups.has(change)) {
        staleCitations.push({
          type: 'event_replay',
          eventIndex: i,
          reason: 'Undo event could not be replayed against current catalog',
        });
        log.push({ event: ev, change: null });
        continue;
      }
      activeGroups.delete(change);
      for (const p of change.items) blockOwnerGroup.delete(p.block_id);
      if (change.before) {
        activeGroups.add(change.before);
        for (const p of change.before.items) blockOwnerGroup.set(p.block_id, change.before);
      }
      redoStack.push(change);
      log.push({ event: ev, change });
      continue;
    }

    if (!Array.isArray(ev.parts) || ev.parts.length === 0 || typeof ev.type !== 'string') {
      throw httpError(422, `Malformed editorial event at index ${i}`);
    }

    const parsedParts = ev.parts.map(parsePartTuple);
    const items = [];
    const missingOrChanged = [];
    for (let j = 0; j < parsedParts.length; j += 1) {
      const tuple = parsedParts[j];
      const rawStr = ev.parts[j];
      const prov = catalog.provisionsById.get(tuple.blockId);
      if (!prov) {
        missingOrChanged.push({ blockId: tuple.blockId, reason: 'missing_block' });
      } else if (!originalsByStr.has(rawStr)) {
        missingOrChanged.push({ blockId: tuple.blockId, reason: 'changed_source_tuple' });
      } else {
        items.push(prov);
      }
    }

    if (missingOrChanged.length > 0) {
      staleCitations.push({
        type: 'stale_citation',
        eventIndex: i,
        groupType: ev.type,
        blockIds: parsedParts.map((p) => p.blockId),
        details: missingOrChanged,
        reason: 'One or more referenced blocks do not match current source edition provisions',
      });
      log.push({ event: ev, change: null });
      continue;
    }

    const before = ev.before === null || ev.before === undefined ? null : findById(ev.before);
    if ((ev.before !== null && ev.before !== undefined) && (!before || before.id !== ev.before)) {
      staleCitations.push({
        type: 'stale_citation',
        eventIndex: i,
        groupType: ev.type,
        blockIds: items.map((p) => p.block_id),
        reason: 'Prior group referenced by edit could not be resolved',
      });
      log.push({ event: ev, change: null });
      continue;
    }

    // Check overlap with existing active groups other than `before`
    let overlap = false;
    for (const p of items) {
      const holder = blockOwnerGroup.get(p.block_id) || null;
      if (holder !== before) {
        overlap = true;
        break;
      }
    }
    if (overlap) {
      staleCitations.push({
        type: 'stale_citation',
        eventIndex: i,
        groupType: ev.type,
        blockIds: items.map((p) => p.block_id),
        reason: 'Block range overlaps with an existing active group',
      });
      log.push({ event: ev, change: null });
      continue;
    }

    const candidateRecord = groupRecordFromItems(ev.type, items, catalog);
    try {
      validateOverlayGroupsAgainstCatalog(
        [candidateRecord],
        catalog.provisionsById,
        catalog.ambiguousSet,
        catalog.collectionCode,
        catalog.sectionsByNum
      );
    } catch (err) {
      staleCitations.push({
        type: 'stale_citation',
        eventIndex: i,
        groupType: ev.type,
        blockIds: items.map((p) => p.block_id),
        reason: err.message,
      });
      log.push({ event: ev, change: null });
      continue;
    }

    const change = {
      id: i,
      record: candidateRecord,
      items,
      before,
    };
    if (before) {
      activeGroups.delete(before);
      for (const p of before.items) blockOwnerGroup.delete(p.block_id);
    }
    activeGroups.add(change);
    for (const p of items) blockOwnerGroup.set(p.block_id, change);
    redoStack.length = 0;
    log.push({ event: ev, change });
  }

  const ordered = [...activeGroups].sort(
    (a, b) => a.items[0].stream_index - b.items[0].stream_index
  );
  return ordered.map((g) => g.record);
}

function validateExplicitGroups(explicitGroups, catalog, staleCitations) {
  const accepted = [];
  const used = new Set();

  for (let i = 0; i < explicitGroups.length; i += 1) {
    const g = explicitGroups[i];
    if (!g || typeof g !== 'object' || Array.isArray(g) || !Array.isArray(g.children)) {
      throw httpError(422, `Malformed group entry at index ${i}`);
    }
    const overlaps = g.children.some((cid) => used.has(cid));
    if (overlaps) {
      staleCitations.push({
        type: 'stale_citation',
        groupIndex: i,
        groupType: g.type || null,
        blockIds: g.children,
        reason: 'Group overlaps with another group',
      });
      continue;
    }
    try {
      const [norm] = validateOverlayGroupsAgainstCatalog(
        [g],
        catalog.provisionsById,
        catalog.ambiguousSet,
        catalog.collectionCode,
        catalog.sectionsByNum
      );
      accepted.push(norm);
      for (const cid of norm.children) used.add(cid);
    } catch (err) {
      staleCitations.push({
        type: 'stale_citation',
        groupIndex: i,
        groupType: g.type || null,
        blockIds: g.children,
        reason: err.message,
      });
    }
  }

  return accepted;
}

async function analyzeImportPayload({ db, userId, payload }) {
  const envelope = validateExportEnvelope(payload);
  const collectionResults = {};

  for (const [c, entry] of Object.entries(envelope.collections)) {
    const editionDateOrId = entry.edition ?? entry.sourceEditionId;
    const edRes = await db.query(
      `SELECT id, collection_code, edition_date, pdf_sha256, fingerprint, published_head_sha
       FROM source_editions
       WHERE collection_code = $1
         AND pdf_sha256 = $2
         AND (id = $3 OR to_char(edition_date, 'YYYY-MM-DD') = $4)
       LIMIT 1`,
      [c, entry.checksum, editionDateOrId, editionDateOrId]
    );

    const events = Array.isArray(entry.events) ? entry.events : [];
    const previousEvents = Array.isArray(entry.previousEvents) ? entry.previousEvents : [];
    const explicitGroups = entry.groups ?? entry.overlayGroups;

    if (edRes.rowCount === 0) {
      collectionResults[c] = {
        collectionCode: c,
        collectionTitle: collectionMeta[c]?.title || c,
        sourceEditionId: editionDateOrId.includes(':') ? editionDateOrId : `${c}:${editionDateOrId}`,
        unsupportedEdition: true,
        alreadyImported: false,
        staleBase: false,
        staleCitations: [],
        validGroupCount: 0,
        eventCount: events.length,
        previousEventCount: previousEvents.length,
        candidateGroups: [],
        events,
        base: entry.base ?? null,
      };
      continue;
    }

    const edRow = edRes.rows[0];
    const sourceEditionId = edRow.id;
    const catalog = await loadEditionCatalog({ client: db, sourceEditionId });
    const originalsByStr = new Map();
    for (const row of catalog.rows) {
      originalsByStr.set(makeOriginalTupleString(row), row);
    }

    const histRes = await db.query(
      `SELECT revision_sha, metadata
       FROM editorial_events
       WHERE event_category = 'published_editorial' AND source_edition_id = $1
       ORDER BY created_at ASC`,
      [sourceEditionId]
    );

    const staleCitations = [];
    const baseSha = entry.base ?? null;
    let staleBase = false;
    if (edRow.published_head_sha && baseSha !== edRow.published_head_sha) {
      staleBase = true;
      staleCitations.push({
        type: 'stale_base',
        base: baseSha,
        currentHead: edRow.published_head_sha,
        reason: 'Exported draft base revision differs from current published head',
      });
    }

    const { found: baseFound, groups: seedGroups } = buildBaseGroupsFromHistory(
      baseSha,
      histRes.rows,
      catalog
    );
    if (baseSha && !baseFound && !staleBase) {
      staleBase = true;
      staleCitations.push({
        type: 'stale_base',
        base: baseSha,
        currentHead: edRow.published_head_sha,
        reason: 'Exported base revision SHA was not found in published history',
      });
    }

    let candidateGroups = [];
    if (events.length > 0) {
      candidateGroups = replayCollectionEvents(
        events,
        seedGroups,
        catalog,
        originalsByStr,
        staleCitations
      );
    } else if (Array.isArray(explicitGroups)) {
      candidateGroups = validateExplicitGroups(explicitGroups, catalog, staleCitations);
    } else {
      candidateGroups = seedGroups;
    }

    // Final catalog-wide validation on surviving groups
    candidateGroups = validateOverlayGroupsAgainstCatalog(
      candidateGroups,
      catalog.provisionsById,
      catalog.ambiguousSet,
      catalog.collectionCode,
      catalog.sectionsByNum
    );

    const dupRes = await db.query(
      `SELECT id, document_id
       FROM draft_imports
       WHERE user_id = $1 AND import_digest = $2 AND collection_code = $3
       LIMIT 1`,
      [userId, envelope.importDigest, c]
    );

    collectionResults[c] = {
      collectionCode: c,
      collectionTitle: collectionMeta[c]?.title || c,
      sourceEditionId,
      publishedHeadSha: edRow.published_head_sha ?? null,
      unsupportedEdition: false,
      alreadyImported: dupRes.rowCount > 0,
      existingDocumentId: dupRes.rows[0]?.document_id ?? null,
      staleBase,
      staleCitations,
      validGroupCount: candidateGroups.length,
      eventCount: events.length,
      previousEventCount: previousEvents.length,
      candidateGroups,
      events,
      base: baseSha,
    };
  }

  return {
    importDigest: envelope.importDigest,
    origin: envelope.origin,
    exportedAt: envelope.exportedAt,
    ownerLabel: envelope.ownerLabel,
    collections: collectionResults,
  };
}

async function previewImport({ pool, userId, payload, originLabel = null }) {
  if (originLabel !== null && originLabel !== undefined && typeof originLabel !== 'string') {
    throw httpError(400, 'originLabel must be a string');
  }
  const analysis = await analyzeImportPayload({ db: pool, userId, payload });
  const collections = {};
  for (const [c, info] of Object.entries(analysis.collections)) {
    collections[c] = {
      collectionCode: info.collectionCode,
      collectionTitle: info.collectionTitle,
      sourceEditionId: info.sourceEditionId,
      unsupportedEdition: info.unsupportedEdition,
      alreadyImported: info.alreadyImported,
      existingDocumentId: info.existingDocumentId ?? null,
      staleBase: info.staleBase,
      staleCitations: info.staleCitations,
      validGroupCount: info.validGroupCount,
      eventCount: info.eventCount,
      previousEventCount: info.previousEventCount,
      candidateGroups: info.candidateGroups,
    };
  }
  return {
    importDigest: analysis.importDigest,
    origin: originLabel || analysis.origin,
    exportedAt: analysis.exportedAt,
    ownerLabel: analysis.ownerLabel,
    collections,
  };
}

async function commitImport({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  body,
}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }

  const {
    payload,
    targetScope,
    workspaceId = null,
    title = null,
    originLabel = null,
    allowStaleRebase = false,
  } = body;

  if (!VALID_SCOPES.has(targetScope)) {
    throw httpError(400, 'targetScope must be "personal" or "workspace"');
  }
  if (targetScope === 'workspace') {
    if (typeof workspaceId !== 'string' || !UUID_RE.test(workspaceId)) {
      throw httpError(400, 'Invalid workspaceId');
    }
  } else if (workspaceId !== null && workspaceId !== undefined) {
    throw httpError(400, 'workspaceId must be null for personal imports');
  }

  if (title !== null && title !== undefined && (typeof title !== 'string' || title.length > 300)) {
    throw httpError(400, 'Invalid title');
  }
  if (
    originLabel !== null &&
    originLabel !== undefined &&
    (typeof originLabel !== 'string' || originLabel.length > 300)
  ) {
    throw httpError(400, 'Invalid originLabel');
  }

  return withTransaction(pool, async (client) => {
    if (targetScope === 'workspace') {
      const membership = await workspaceService.getMembership(workspaceId, user.id, { client });
      if (!membership || !workspaceService.hasCapability(membership, 'structural_editing')) {
        throw httpError(403, 'Access denied');
      }
    }

    const analysis = await analyzeImportPayload({ db: client, userId: user.id, payload });
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `import:${user.id}:${analysis.importDigest}`,
    ]);
    // Re-check draft_imports after acquiring advisory lock to prevent concurrent 23505 races
    const entries = Object.values(analysis.collections);
    for (const entry of entries) {
      const dupLockCheck = await client.query(
        `SELECT 1 FROM draft_imports WHERE user_id = $1 AND import_digest = $2 AND collection_code = $3 LIMIT 1`,
        [user.id, analysis.importDigest, entry.collectionCode]
      );
      if (dupLockCheck.rowCount > 0) {
        entry.alreadyImported = true;
      }
    }

    const unsupported = entries.filter((e) => e.unsupportedEdition);
    if (unsupported.length > 0) {
      return {
        status: 422,
        body: {
          error: 'Import references an unsupported or unknown source edition',
          unsupportedCollections: unsupported.map((e) => e.collectionCode),
        },
      };
    }

    const duplicates = entries.filter((e) => e.alreadyImported);
    if (duplicates.length > 0) {
      return {
        status: 409,
        body: {
          error: 'Draft export has already been imported',
          duplicateCollections: duplicates.map((e) => e.collectionCode),
        },
      };
    }

    const staleEntries = entries.filter((e) => e.staleCitations.length > 0);
    if (staleEntries.length > 0 && !allowStaleRebase) {
      return {
        status: 422,
        body: {
          error: 'Import contains stale citations or base revision; confirm allowStaleRebase to import',
          staleCitationsByCollection: Object.fromEntries(
            staleEntries.map((e) => [e.collectionCode, e.staleCitations])
          ),
        },
      };
    }

    const resolvedOrigin = originLabel || analysis.origin || 'browser-local-export';
    const actorLabel = user.displayName || user.email || 'User';
    const imported = [];

    for (const entry of entries) {
      const docTitle = title && title.trim()
        ? entries.length > 1
          ? `${title.trim()} (${entry.collectionTitle})`
          : title.trim()
        : `Imported ${entry.collectionTitle} draft`;

      const overlayGroups = entry.candidateGroups;
      const baseSha = entry.base ?? entry.publishedHeadSha ?? null;
      const contentDigest = canonicalDigest({
        sourceEditionId: entry.sourceEditionId,
        basePublicRevisionSha: baseSha,
        overlayGroups,
      });

      const docIns = await client.query(
        `INSERT INTO documents (
           scope_type, workspace_id, owner_user_id, collection_code,
           source_edition_id, title, current_revision_number
         ) VALUES ($1, $2, $3, $4, $5, $6, 1)
         RETURNING *`,
        [
          targetScope,
          targetScope === 'workspace' ? workspaceId : null,
          user.id,
          entry.collectionCode,
          entry.sourceEditionId,
          docTitle,
        ]
      );
      const docRow = docIns.rows[0];

      const note = `Imported from ${resolvedOrigin}`.slice(0, 500);
      const revIns = await client.query(
        `INSERT INTO document_revisions (
           document_id, revision_number, parent_revision_id, source_edition_id,
           base_public_revision_sha, actor_user_id, actor_label,
           operation, note, overlay_groups, editorial_events, content_digest
         ) VALUES ($1, 1, NULL, $2, $3, $4, $5, 'import', $6, $7::jsonb, $8::jsonb, $9)
         RETURNING *`,
        [
          docRow.id,
          entry.sourceEditionId,
          baseSha,
          user.id,
          actorLabel,
          note,
          JSON.stringify(overlayGroups),
          JSON.stringify(entry.events),
          contentDigest,
        ]
      );
      const revRow = revIns.rows[0];

      await client.query(
        'UPDATE documents SET current_revision_id = $2, updated_at = now() WHERE id = $1',
        [docRow.id, revRow.id]
      );

      await client.query(
        `INSERT INTO draft_imports (
           user_id, workspace_id, document_id, collection_code,
           source_edition_id, import_digest, origin_label, stale_citations
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          user.id,
          targetScope === 'workspace' ? workspaceId : null,
          docRow.id,
          entry.collectionCode,
          entry.sourceEditionId,
          analysis.importDigest,
          resolvedOrigin,
          JSON.stringify(entry.staleCitations),
        ]
      );

      await client.query(
        `INSERT INTO editorial_events (
           event_category, workspace_id, document_id, source_edition_id,
           actor_user_id, actor_label, action, target_type, target_id, metadata
         ) VALUES ('import', $1, $2, $3, $4, $5, 'draft_imported', 'document', $6, $7::jsonb)`,
        [
          targetScope === 'workspace' ? workspaceId : null,
          docRow.id,
          entry.sourceEditionId,
          user.id,
          actorLabel,
          docRow.id,
          JSON.stringify({
            importDigest: analysis.importDigest,
            originLabel: resolvedOrigin,
            collectionCode: entry.collectionCode,
            staleCount: entry.staleCitations.length,
            rebased: Boolean(allowStaleRebase && entry.staleCitations.length > 0),
            eventCount: entry.events.length,
            importedEvents: entry.events,
          }),
        ]
      );

      const fullDocRes = await client.query(
        `SELECT d.*, w.name AS workspace_name, r.actor_label AS last_actor_label,
                r.base_public_revision_sha, r.content_digest
         FROM documents d
         LEFT JOIN workspaces w ON w.id = d.workspace_id
         LEFT JOIN document_revisions r ON r.id = d.current_revision_id
         WHERE d.id = $1`,
        [docRow.id]
      );

      imported.push({
        collectionCode: entry.collectionCode,
        document: formatDocument(fullDocRes.rows[0]),
        currentRevision: formatRevision(revRow),
        staleCitations: entry.staleCitations,
        rebased: Boolean(allowStaleRebase && entry.staleCitations.length > 0),
      });
    }

    return {
      status: 201,
      body: {
        importDigest: analysis.importDigest,
        origin: resolvedOrigin,
        imported,
      },
    };
  });
}

module.exports = {
  validateExportEnvelope,
  previewImport,
  commitImport,
};
