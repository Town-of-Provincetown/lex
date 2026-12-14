'use strict';

const { titleAt } = require('../seed/topics');

const ALLOWED_TYPES = new Set(['group', 'ol', 'ul', 'blockquote', 'h3', 'p', 'aside']);
const SINGLE_BLOCK_TYPES = new Set(['p', 'h3', 'aside']);
const LIST_TYPES = new Set(['ol', 'ul']);

function validationError(message) {
  const err = new Error(message);
  err.status = 422;
  return err;
}

function getField(p, snake, camel) {
  if (p[snake] !== undefined) return p[snake];
  return p[camel];
}

function normalizeProvision(p) {
  return {
    block_id: p.block_id ?? p.id,
    provision_num: p.provision_num ?? (p.num || null),
    owner_num: p.owner_num ?? (p.owner ?? null),
    kind: p.kind ?? '',
    page_num: p.page_num ?? p.n,
    stream_index: p.stream_index,
  };
}

function validateOverlayGroupsAgainstCatalog(
  overlayGroups,
  provisionsById,
  ambiguousSet = new Set(),
  collectionCode,
  sectionsByNum = null
) {
  if (!Array.isArray(overlayGroups)) {
    throw validationError('overlayGroups must be an array');
  }

  const byId =
    provisionsById instanceof Map
      ? provisionsById
      : new Map(Object.entries(provisionsById || {}));

  const sections = sectionsByNum instanceof Map ? sectionsByNum : new Map();
  if (!(sectionsByNum instanceof Map)) {
    for (const raw of byId.values()) {
      const p = normalizeProvision(raw);
      if (p.provision_num) {
        const isAmb =
          ambiguousSet.has(p.provision_num) ||
          (collectionCode && ambiguousSet.has(`${collectionCode}/${p.provision_num}`));
        if (!isAmb) {
          sections.set(p.provision_num, p);
        }
      }
    }
  }

  const usedBlocks = new Set();
  const normalized = [];

  for (let idx = 0; idx < overlayGroups.length; idx += 1) {
    const group = overlayGroups[idx];
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      throw validationError(`Group at index ${idx} must be an object`);
    }

    if (group.id !== undefined) {
      if (typeof group.id !== 'string' || group.id.trim().length === 0) {
        throw validationError(`Group at index ${idx} has invalid id`);
      }
    }

    const { type, children } = group;
    if (!ALLOWED_TYPES.has(type)) {
      throw validationError('Unknown format.');
    }

    if (!Array.isArray(children)) {
      throw validationError('Group children must be an array of block IDs');
    }

    const isSingle = SINGLE_BLOCK_TYPES.has(type);
    if (isSingle && children.length !== 1) {
      throw validationError('Select one block for this type.');
    }
    if (!isSingle && children.length < 2) {
      throw validationError('Select at least two adjacent blocks.');
    }

    const items = [];
    for (const childId of children) {
      if (typeof childId !== 'string' || childId.length === 0) {
        throw validationError('Unresolved block ID');
      }
      if (usedBlocks.has(childId)) {
        throw validationError('Ungroup the existing range before including it.');
      }
      const raw = byId.get(childId);
      if (!raw) {
        throw validationError('Unresolved block ID');
      }
      const p = normalizeProvision(raw);
      if (typeof p.stream_index !== 'number' || !Number.isInteger(p.stream_index)) {
        throw validationError('Invalid provision stream index');
      }
      usedBlocks.add(childId);
      items.push(p);
    }

    const startStreamIndex = items[0].stream_index;
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].stream_index !== startStreamIndex + i) {
        throw validationError('Fill the gap between selected blocks.');
      }
    }

    const isList = LIST_TYPES.has(type);
    const first = items[0];
    let firstTopic;
    try {
      firstTopic = titleAt(collectionCode, first.page_num);
    } catch {
      throw validationError('Invalid collection or page topic');
    }

    if (isList) {
      const ownerNum = first.owner_num;
      const isAmbiguous =
        !ownerNum ||
        ambiguousSet.has(ownerNum) ||
        ambiguousSet.has(`${collectionCode}/${ownerNum}`);
      if (isAmbiguous) {
        throw validationError(
          'Lists require one shared parent. Use a visual group to preserve separate citations.'
        );
      }

      const parentBlockRaw = sections.get(ownerNum);
      const parentBlock = parentBlockRaw ? normalizeProvision(parentBlockRaw) : null;
      if (
        !parentBlock ||
        parentBlock.provision_num !== ownerNum ||
        parentBlock.stream_index >= first.stream_index
      ) {
        throw validationError(
          'Lists require one shared parent. Use a visual group to preserve separate citations.'
        );
      }

      for (const p of items) {
        let pTopic;
        try {
          pTopic = titleAt(collectionCode, p.page_num);
        } catch {
          throw validationError('Invalid collection or page topic');
        }
        if (
          p.owner_num !== ownerNum ||
          Boolean(p.provision_num) ||
          Boolean(p.kind) ||
          pTopic !== firstTopic
        ) {
          throw validationError(
            'Lists require one shared parent. Use a visual group to preserve separate citations.'
          );
        }
      }

      if (group.parent !== ownerNum) {
        throw validationError('List parent must equal shared owner provision.');
      }
      if (group.citation !== 'parent') {
        throw validationError('List citation must be "parent".');
      }
      if (group.numbering !== undefined && group.numbering !== 'preserve') {
        throw validationError('Numbering must be "preserve".');
      }

      normalized.push({
        ...(group.id !== undefined ? { id: group.id } : {}),
        type,
        children: [...children],
        parent: ownerNum,
        numbering: 'preserve',
        citation: 'parent',
      });
    } else {
      if (type === 'blockquote') {
        const firstOwner = first.owner_num ?? null;
        for (const p of items) {
          let pTopic;
          try {
            pTopic = titleAt(collectionCode, p.page_num);
          } catch {
            throw validationError('Invalid collection or page topic');
          }
          if ((p.owner_num ?? null) !== firstOwner || Boolean(p.kind) || pTopic !== firstTopic) {
            throw validationError('Choose a quotation within one passage.');
          }
        }
      }

      const parentVal = getField(group, 'parent', 'parent');
      if (parentVal !== undefined && parentVal !== null) {
        throw validationError('Non-list group parent must be null.');
      }
      if (group.citation !== undefined && group.citation !== 'individual') {
        throw validationError('Non-list group citation must be "individual".');
      }
      if (group.numbering !== undefined && group.numbering !== 'preserve') {
        throw validationError('Numbering must be "preserve".');
      }

      normalized.push({
        ...(group.id !== undefined ? { id: group.id } : {}),
        type,
        children: [...children],
        parent: null,
        numbering: 'preserve',
        citation: 'individual',
      });
    }
  }

  return normalized;
}

async function loadEditionCatalog({ pool, client, sourceEditionId }) {
  const db = client || pool;
  if (!db) {
    throw new Error('Database pool or client is required');
  }
  if (typeof sourceEditionId !== 'string' || !sourceEditionId) {
    throw validationError('Invalid sourceEditionId');
  }

  const edRes = await db.query(
    'SELECT id, collection_code, published_head_sha FROM source_editions WHERE id = $1',
    [sourceEditionId]
  );
  if (edRes.rowCount === 0) {
    throw validationError('Unknown source edition');
  }
  const editionRow = edRes.rows[0];

  const provRes = await db.query(
    `SELECT block_id, provision_num, owner_num, kind, page_num, stream_index, text_content
     FROM provisions
     WHERE source_edition_id = $1
     ORDER BY stream_index ASC`,
    [sourceEditionId]
  );

  const numCounts = new Map();
  for (const row of provRes.rows) {
    if (row.provision_num) {
      numCounts.set(row.provision_num, (numCounts.get(row.provision_num) || 0) + 1);
    }
  }

  const ambiguousSet = new Set();
  for (const [num, count] of numCounts.entries()) {
    if (count > 1) {
      ambiguousSet.add(num);
    }
  }

  const provisionsById = new Map();
  const sectionsByNum = new Map();
  for (const row of provRes.rows) {
    provisionsById.set(row.block_id, row);
    if (row.provision_num && !ambiguousSet.has(row.provision_num)) {
      sectionsByNum.set(row.provision_num, row);
    }
  }

  return {
    editionRow,
    collectionCode: editionRow.collection_code,
    provisionsById,
    sectionsByNum,
    ambiguousSet,
    rows: provRes.rows,
  };
}

async function validateOverlayGroups({ pool, client, sourceEditionId, overlayGroups }) {
  const { collectionCode, provisionsById, sectionsByNum, ambiguousSet } = await loadEditionCatalog({
    pool,
    client,
    sourceEditionId,
  });

  return validateOverlayGroupsAgainstCatalog(
    overlayGroups,
    provisionsById,
    ambiguousSet,
    collectionCode,
    sectionsByNum
  );
}

module.exports = {
  ALLOWED_TYPES,
  SINGLE_BLOCK_TYPES,
  LIST_TYPES,
  validationError,
  loadEditionCatalog,
  validateOverlayGroupsAgainstCatalog,
  validateOverlayGroups,
};
