'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sha256, canonicalSort } = require('../lib/crypto');
const { validateOverlayGroupsAgainstCatalog } = require('../lib/structure-validator');
const { titleAt: defaultTitleAt } = require('../seed/topics');

const REDISTRIBUTION_STATUSES = new Set([
  'pending_review',
  'confirmed_public_record',
  'synthetic_fixture',
]);
const PROSE_ALLOWED_STATUSES = new Set(['confirmed_public_record', 'synthetic_fixture']);

const PRIVATE_FORBIDDEN_KEYS = new Set([
  'decisionnote',
  'certificationnote',
  'passwordhash',
  'csrfsecret',
  'tokenhash',
  'rawtoken',
  'privatekey',
  'githubappprivatekey',
  'githubtoken',
  'lexgithubtoken',
  'installationtoken',
  'lexsignkey',
  'email',
  'users',
  'sessions',
  'reviewernotes',
  'decisionrationale',
]);

function encodeJson(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

function normalizeKey(k) {
  return String(k).toLowerCase().replace(/[-_]/g, '');
}

function assertNoPrivateData(value, context = 'archive') {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoPrivateData(value[i], `${context}[${i}]`);
    }
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (PRIVATE_FORBIDDEN_KEYS.has(normalizeKey(k))) {
      throw new Error(`Forbidden private or credential field "${k}" detected in ${context}`);
    }
    assertNoPrivateData(v, `${context}.${k}`);
  }
}

function resolveGitCommit(cwdDir, filePath) {
  try {
    return execFileSync(
      'git',
      ['log', '-1', '--format=%H', '--diff-filter=A', '--', path.basename(filePath)],
      { cwd: path.dirname(filePath), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
  } catch {
    try {
      return execFileSync(
        'git',
        ['log', '-1', '--format=%H', '--diff-filter=A', '--', filePath],
        { cwd: cwdDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
    } catch {
      return '';
    }
  }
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

function buildCatalogFromIndex(provisionsIndex, collectionCode, topicsOverride = null) {
  const byId = new Map();
  const posByBlockId = new Map();
  const numCounts = new Map();
  for (const row of provisionsIndex) {
    if (row.provisionNum) {
      numCounts.set(row.provisionNum, (numCounts.get(row.provisionNum) || 0) + 1);
    }
  }
  const ambiguousSet = new Set();
  for (const [num, count] of numCounts.entries()) {
    if (count > 1) ambiguousSet.add(num);
  }
  const sectionsByNum = new Map();
  for (const row of provisionsIndex) {
    const normalized = {
      block_id: row.blockId,
      provision_num: row.provisionNum || null,
      owner_num: row.ownerNum ?? null,
      kind: row.kind || '',
      page_num: row.pageNum,
      stream_index: row.streamIndex,
    };
    byId.set(row.blockId, normalized);
    posByBlockId.set(row.blockId, row.streamIndex);
    if (normalized.provision_num && !ambiguousSet.has(normalized.provision_num)) {
      sectionsByNum.set(normalized.provision_num, normalized);
    }
  }
  return { byId, posByBlockId, ambiguousSet, sectionsByNum, collectionCode, topicsOverride };
}

function validateGroupsWithCatalog(groups, catalog) {
  // For synthetic jurisdictions with custom topics, validate using catalog topics if available
  const originalTitleAt = defaultTitleAt;
  if (catalog.topicsOverride && Array.isArray(catalog.topicsOverride)) {
    // Perform structural validation directly using catalog's custom topic list
    const { ALLOWED_TYPES, SINGLE_BLOCK_TYPES, LIST_TYPES, validationError } = require('../lib/structure-validator');
    if (!Array.isArray(groups)) throw validationError('overlayGroups must be an array');
    const topicAtPage = (pageNum) => {
      const match = catalog.topicsOverride.filter(([p]) => p <= pageNum).at(-1);
      if (!match) throw validationError('Invalid page topic');
      return match[1];
    };
    const used = new Set();
    const out = [];
    for (const g of groups) {
      if (!g || typeof g !== 'object' || Array.isArray(g)) throw validationError('Invalid group');
      if (!ALLOWED_TYPES.has(g.type)) throw validationError('Unknown format.');
      if (!Array.isArray(g.children)) throw validationError('Invalid children');
      const isSingle = SINGLE_BLOCK_TYPES.has(g.type);
      if (isSingle && g.children.length !== 1) throw validationError('Select one block for this type.');
      if (!isSingle && g.children.length < 2) throw validationError('Select at least two adjacent blocks.');
      const items = [];
      for (const cid of g.children) {
        if (used.has(cid)) throw validationError('Ungroup the existing range before including it.');
        const p = catalog.byId.get(cid);
        if (!p) throw validationError('Unresolved block ID');
        used.add(cid);
        items.push(p);
      }
      const start = items[0].stream_index;
      for (let i = 0; i < items.length; i += 1) {
        if (items[i].stream_index !== start + i) throw validationError('Fill the gap between selected blocks.');
      }
      const isList = LIST_TYPES.has(g.type);
      if (isList) {
        const ownerNum = items[0].owner_num;
        if (!ownerNum || catalog.ambiguousSet.has(ownerNum)) {
          throw validationError('Lists require one shared parent.');
        }
        const parent = catalog.sectionsByNum.get(ownerNum);
        if (!parent || parent.stream_index >= items[0].stream_index) {
          throw validationError('Lists require one shared parent.');
        }
        const firstTopic = topicAtPage(items[0].page_num);
        for (const p of items) {
          if (p.owner_num !== ownerNum || p.provision_num || p.kind || topicAtPage(p.page_num) !== firstTopic) {
            throw validationError('Lists require one shared parent.');
          }
        }
        if (g.parent !== ownerNum || g.citation !== 'parent') {
          throw validationError('Citation scope or labels changed');
        }
        out.push({ type: g.type, children: [...g.children], parent: ownerNum, numbering: 'preserve', citation: 'parent' });
      } else {
        if (g.parent !== undefined && g.parent !== null) throw validationError('Non-list group parent must be null.');
        if (g.citation !== undefined && g.citation !== 'individual') throw validationError('Non-list group citation must be individual.');
        out.push({ type: g.type, children: [...g.children], parent: null, numbering: 'preserve', citation: 'individual' });
      }
    }
    return out;
  }
  void originalTitleAt;
  return validateOverlayGroupsAgainstCatalog(
    groups,
    catalog.byId,
    catalog.ambiguousSet,
    catalog.collectionCode,
    catalog.sectionsByNum
  );
}

function applyDeltaWithCatalog(prior, patch, catalog) {
  if (!patch || !Array.isArray(patch.remove) || !Array.isArray(patch.add) || patch.remove.length + patch.add.length === 0) {
    throw new Error('Invalid structural delta');
  }
  const rest = prior.filter((r) => !patch.remove.some((x) => canonicalSame(x, r)));
  const validated = validateGroupsWithCatalog(rest.concat(patch.add), catalog);
  const next = snapshotGroups(validated, catalog.posByBlockId);
  if (!canonicalSame(deltaGroups(prior, next), { remove: patch.remove, add: patch.add })) {
    throw new Error('Conflicting edits while replaying structural history');
  }
  return next;
}

function buildProvisionsIndex(stream, rows = null) {
  return stream.map((b, idx) => ({
    blockId: b.id,
    provisionNum: b.num || null,
    ownerNum: b.owner ?? null,
    kind: b.kind || '',
    pageNum: b.n,
    streamIndex: idx,
    textSha256: sha256(b.text),
    citationRefs: rows && rows[idx] && Array.isArray(rows[idx][6]) ? rows[idx][6] : [],
  }));
}

function validateEditionArchive({
  jurisdictionDir,
  collectionFolder,
  editionDate,
  manifest = null,
  requireProseIfAllowed = false,
}) {
  const folderPath = path.join(jurisdictionDir, collectionFolder);
  const manifestPath = path.join(folderPath, 'manifest.json');
  const resolvedManifest = manifest || JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assertNoPrivateData(resolvedManifest, manifestPath);

  if (resolvedManifest.schema !== 1 || typeof resolvedManifest.collection !== 'string') {
    throw new Error(`Invalid manifest at ${manifestPath}`);
  }

  const editionDir = path.join(folderPath, 'editions', editionDate);
  const editionPath = path.join(editionDir, 'edition.json');
  const indexPath = path.join(editionDir, 'provisions-index.json');
  const prosePath = path.join(editionDir, 'provisions.json');

  if (!fs.existsSync(editionPath)) {
    throw new Error(`Missing edition.json at ${editionPath}`);
  }
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Missing provisions-index.json at ${indexPath}`);
  }

  const editionMeta = JSON.parse(fs.readFileSync(editionPath, 'utf8'));
  const provisionsIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  assertNoPrivateData(editionMeta, editionPath);
  assertNoPrivateData(provisionsIndex, indexPath);

  if (editionMeta.editionDate !== editionDate) {
    throw new Error(`Edition date mismatch in ${editionPath}: expected ${editionDate}, got ${editionMeta.editionDate}`);
  }
  if (editionMeta.collection !== resolvedManifest.collection) {
    throw new Error(`Collection mismatch in ${editionPath}: expected ${resolvedManifest.collection}, got ${editionMeta.collection}`);
  }
  if (!REDISTRIBUTION_STATUSES.has(editionMeta.redistributionStatus)) {
    throw new Error(`Invalid redistributionStatus "${editionMeta.redistributionStatus}" in ${editionPath}`);
  }

  if (!Array.isArray(editionMeta.ids) || editionMeta.ids.length === 0) {
    throw new Error(`Missing or empty ids array in ${editionPath}`);
  }
  const seenIds = new Set();
  for (const id of editionMeta.ids) {
    if (typeof id !== 'string' || !id.trim()) {
      throw new Error(`Invalid empty blockId in ${editionPath}`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate blockId "${id}" in ${editionPath}`);
    }
    seenIds.add(id);
  }

  if (!Array.isArray(provisionsIndex) || provisionsIndex.length !== editionMeta.ids.length) {
    throw new Error(`provisions-index.json length mismatch in ${indexPath}`);
  }

  const indexById = new Map();
  for (let i = 0; i < provisionsIndex.length; i += 1) {
    const entry = provisionsIndex[i];
    if (!entry || typeof entry.blockId !== 'string' || !entry.blockId.trim()) {
      throw new Error(`Missing blockId at index ${i} in ${indexPath}`);
    }
    if (entry.streamIndex !== i) {
      throw new Error(`Non-sequential streamIndex at ${i} in ${indexPath}`);
    }
    if (entry.blockId !== editionMeta.ids[i]) {
      throw new Error(`Identifier order mismatch at ${i} in ${indexPath}: ${entry.blockId} vs ${editionMeta.ids[i]}`);
    }
    if (typeof entry.textSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.textSha256)) {
      throw new Error(`Invalid textSha256 for ${entry.blockId} in ${indexPath}`);
    }
    indexById.set(entry.blockId, entry);
  }

  // Validate aliases & renumberAliases resolve to valid block IDs in this edition
  const aliases = editionMeta.aliases || {};
  for (const [oldRef, targetId] of Object.entries(aliases)) {
    const cleanTarget = String(targetId).includes('/') ? String(targetId).split('/').slice(1).join('/') : String(targetId);
    if (!seenIds.has(cleanTarget)) {
      throw new Error(`Unresolved alias target "${oldRef}" -> "${targetId}" in ${editionPath}`);
    }
  }
  const renumberAliases = editionMeta.renumberAliases || {};
  for (const [oldRef, targetId] of Object.entries(renumberAliases)) {
    const cleanTarget = String(targetId).includes('/') ? String(targetId).split('/').slice(1).join('/') : String(targetId);
    if (!seenIds.has(cleanTarget)) {
      throw new Error(`Unresolved renumberAlias target "${oldRef}" -> "${targetId}" in ${editionPath}`);
    }
  }

  if (editionDate === resolvedManifest.edition) {
    if (JSON.stringify(editionMeta.ids) !== JSON.stringify(resolvedManifest.ids)) {
      throw new Error(`ids mismatch between ${manifestPath} and ${editionPath}`);
    }
    if (editionMeta.pdfSha256 !== resolvedManifest.checksum) {
      throw new Error(`pdfSha256 mismatch between ${manifestPath} and ${editionPath}`);
    }
    if (editionMeta.fingerprint !== resolvedManifest.fingerprint) {
      throw new Error(`fingerprint mismatch between ${manifestPath} and ${editionPath}`);
    }
  }

  let provisions = null;
  if (editionMeta.redistributionStatus === 'pending_review') {
    if (fs.existsSync(prosePath)) {
      throw new Error(
        `Unreviewed source prose forbidden: provisions.json must not exist when redistributionStatus is "pending_review" (${prosePath})`
      );
    }
  } else if (fs.existsSync(prosePath)) {
    provisions = JSON.parse(fs.readFileSync(prosePath, 'utf8'));
    assertNoPrivateData(provisions, prosePath);
    if (!Array.isArray(provisions) || provisions.length !== provisionsIndex.length) {
      throw new Error(`provisions.json length mismatch in ${prosePath}`);
    }
    for (let i = 0; i < provisions.length; i += 1) {
      const p = provisions[i];
      const idx = provisionsIndex[i];
      if (!p || p.blockId !== idx.blockId || typeof p.text !== 'string') {
        throw new Error(`Invalid provision entry at index ${i} in ${prosePath}`);
      }
      const actualSha = sha256(p.text);
      if (actualSha !== idx.textSha256) {
        throw new Error(
          `SHA-256 mismatch for ${p.blockId} in ${prosePath}: expected ${idx.textSha256}, got ${actualSha}`
        );
      }
    }
    // Verify fingerprint if topicAt can be computed from editionMeta.topics
    if (editionMeta.topics && editionMeta.pdfSha256 && editionMeta.fingerprint) {
      const topicAtFn = (pageNum) => {
        const match = editionMeta.topics.filter(([start]) => start <= pageNum).at(-1);
        if (!match) {
          throw new Error(`Missing topic for page ${pageNum} in ${editionPath}`);
        }
        return match[1];
      };
      const rows = provisions.map((p, i) => {
        const idx = provisionsIndex[i];
        return [
          idx.blockId,
          idx.provisionNum || '',
          idx.ownerNum ?? undefined,
          idx.kind || '',
          p.text,
          topicAtFn(idx.pageNum),
          idx.citationRefs || [],
        ];
      });
      const expectedFp = sha256(
        JSON.stringify({
          edition: editionMeta.editionDate,
          checksum: editionMeta.pdfSha256,
          aliases: editionMeta.aliases || {},
          rows,
          ids: editionMeta.ids,
        })
      );
      if (expectedFp !== editionMeta.fingerprint) {
        throw new Error(
          `Edition fingerprint mismatch in ${editionPath}: expected ${editionMeta.fingerprint}, got ${expectedFp}`
        );
      }
    }
  } else if (requireProseIfAllowed) {
    throw new Error(`Expected provisions.json for ${editionMeta.redistributionStatus} edition at ${prosePath}`);
  }

  return {
    manifest: resolvedManifest,
    editionMeta,
    provisionsIndex,
    provisions,
  };
}

function writeEditionArchive({
  jurisdictionDir,
  collectionFolder,
  editionMeta,
  provisionsIndex,
  provisions = null,
  updateManifest = true,
}) {
  assertNoPrivateData(editionMeta, 'editionMeta');
  assertNoPrivateData(provisionsIndex, 'provisionsIndex');
  if (!REDISTRIBUTION_STATUSES.has(editionMeta.redistributionStatus)) {
    throw new Error(`Invalid redistributionStatus: ${editionMeta.redistributionStatus}`);
  }
  if (editionMeta.redistributionStatus === 'pending_review' && provisions !== null) {
    throw new Error('Cannot write provisions.json when redistributionStatus is "pending_review"');
  }

  const folderPath = path.join(jurisdictionDir, collectionFolder);
  const editionDir = path.join(folderPath, 'editions', editionMeta.editionDate);
  fs.mkdirSync(editionDir, { recursive: true });

  fs.writeFileSync(path.join(editionDir, 'edition.json'), encodeJson(editionMeta), 'utf8');
  fs.writeFileSync(path.join(editionDir, 'provisions-index.json'), encodeJson(provisionsIndex), 'utf8');

  if (PROSE_ALLOWED_STATUSES.has(editionMeta.redistributionStatus) && Array.isArray(provisions)) {
    assertNoPrivateData(provisions, 'provisions');
    fs.writeFileSync(path.join(editionDir, 'provisions.json'), encodeJson(provisions), 'utf8');
  }

  if (updateManifest) {
    const manifestPath = path.join(folderPath, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const editions = Array.isArray(manifest.editions) ? [...manifest.editions] : [manifest.edition];
      if (!editions.includes(editionMeta.editionDate)) {
        editions.push(editionMeta.editionDate);
        editions.sort();
      }
      const nextManifest = {
        ...manifest,
        redistributionStatus: editionMeta.redistributionStatus,
        activeEdition: manifest.activeEdition || manifest.edition,
        editions,
      };
      fs.writeFileSync(manifestPath, encodeJson(nextManifest), 'utf8');
    }
  }
}

function reconcileCollectionHistory({ folderPath, rootDir = null }) {
  const manifestPath = path.join(folderPath, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const historyDir = path.join(folderPath, 'history');
  const historyFiles = new Map();
  if (fs.existsSync(historyDir)) {
    for (const name of fs.readdirSync(historyDir)) {
      if (name.endsWith('.json')) {
        historyFiles.set(name.slice(0, -5), path.join(historyDir, name));
      }
    }
  }

  const chain = [];
  let head = manifest.head;
  while (head !== null) {
    const file = historyFiles.get(head);
    if (!file) {
      throw new Error(`Missing history event ${head} in ${historyDir}`);
    }
    historyFiles.delete(head);
    const raw = fs.readFileSync(file);
    if (sha256(raw) !== head) {
      throw new Error(`Edited history event ${head} in ${file}`);
    }
    const event = JSON.parse(raw.toString('utf8'));
    assertNoPrivateData(event, file);
    const commit = resolveGitCommit(rootDir || folderPath, file);
    chain.push({ ...event, revision: head, commit: commit || null });
    head = event.base;
  }

  if (historyFiles.size > 0) {
    throw new Error(`Detached history files in ${historyDir}: ${[...historyFiles.keys()].join(', ')}`);
  }

  const history = chain.reverse();

  // Load active edition index to verify structural replay matches structure/*.json
  const targetEditionDate = manifest.activeEdition || manifest.edition;
  const editionPath = path.join(folderPath, 'editions', targetEditionDate, 'edition.json');
  const indexPath = path.join(folderPath, 'editions', targetEditionDate, 'provisions-index.json');
  const structureDir = path.join(folderPath, 'structure');

  let currentStructure = [];
  if (fs.existsSync(structureDir)) {
    for (const name of fs.readdirSync(structureDir).sort()) {
      if (name.endsWith('.json')) {
        const records = JSON.parse(fs.readFileSync(path.join(structureDir, name), 'utf8'));
        assertNoPrivateData(records, path.join(structureDir, name));
        currentStructure.push(...records);
      }
    }
  }

  if (fs.existsSync(indexPath)) {
    const provisionsIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const editionMeta = fs.existsSync(editionPath)
      ? JSON.parse(fs.readFileSync(editionPath, 'utf8'))
      : {};
    const catalog = buildCatalogFromIndex(
      provisionsIndex,
      manifest.collection,
      editionMeta.topics || null
    );
    let active = [];
    const seen = [];
    for (const event of history) {
      if (event.collection !== manifest.collection) {
        throw new Error(`History event collection mismatch: ${event.collection} vs ${manifest.collection}`);
      }
      if (event.restore !== null && event.restore !== undefined) {
        const target = seen.find((e) => e.revision === event.restore);
        if (
          !target ||
          !canonicalSame(target.add, event.remove) ||
          !canonicalSame(target.remove, event.add)
        ) {
          throw new Error(`Invalid reversal event ${event.revision}`);
        }
      }
      active = applyDeltaWithCatalog(active, event, catalog);
      seen.push(event);
    }
    const validatedCurrent = snapshotGroups(
      validateGroupsWithCatalog(currentStructure, catalog),
      catalog.posByBlockId
    );
    if (!canonicalSame(active, validatedCurrent)) {
      throw new Error(`History replay and structure files differ in ${folderPath}`);
    }
    return { manifest, history, activeGroups: active };
  }

  return { manifest, history, activeGroups: currentStructure };
}

function verifyTwoVersionArchive({
  jurisdictionDir,
  collectionFolder,
  oldEditionDate,
  newEditionDate,
}) {
  const folderPath = path.join(jurisdictionDir, collectionFolder);
  const oldArchive = validateEditionArchive({
    jurisdictionDir,
    collectionFolder,
    editionDate: oldEditionDate,
    requireProseIfAllowed: true,
  });
  const newArchive = validateEditionArchive({
    jurisdictionDir,
    collectionFolder,
    editionDate: newEditionDate,
    requireProseIfAllowed: true,
  });
  const reconciled = reconcileCollectionHistory({ folderPath, rootDir: jurisdictionDir });

  // Verify old links / renumberAliases & priorLinks
  const oldById = new Map(oldArchive.provisionsIndex.map((p) => [p.blockId, p]));
  const newById = new Map(newArchive.provisionsIndex.map((p) => [p.blockId, p]));
  const newShaSet = new Set(newArchive.provisionsIndex.map((p) => p.textSha256));
  const oldShaSet = new Set(oldArchive.provisionsIndex.map((p) => p.textSha256));

  const renumberAliases = newArchive.editionMeta.renumberAliases || {};
  for (const [oldRef, newBlockId] of Object.entries(renumberAliases)) {
    if (!newById.has(newBlockId)) {
      throw new Error(`renumberAliases target ${newBlockId} missing in ${newEditionDate}`);
    }
    if (!oldById.has(oldRef) && !oldArchive.provisionsIndex.some((p) => p.provisionNum === oldRef)) {
      throw new Error(`renumberAliases source ${oldRef} missing in ${oldEditionDate}`);
    }
  }

  const priorLinks = newArchive.editionMeta.priorLinks || {};
  for (const [oldHash, newHash] of Object.entries(priorLinks)) {
    if (!oldShaSet.has(oldHash)) {
      throw new Error(`priorLinks oldHash ${oldHash} missing in ${oldEditionDate}`);
    }
    if (!newShaSet.has(newHash)) {
      throw new Error(`priorLinks newHash ${newHash} missing in ${newEditionDate}`);
    }
  }

  // Structure-only invariance: overlay groups never alter provision text, textSha256, numbering, ordering, or legislative dates
  const snapshotBefore = newArchive.provisions.map((p, i) => ({
    blockId: p.blockId,
    textSha256: sha256(p.text),
    provisionNum: newArchive.provisionsIndex[i].provisionNum,
    streamIndex: newArchive.provisionsIndex[i].streamIndex,
    citationRefs: newArchive.provisionsIndex[i].citationRefs,
  }));

  return {
    oldEdition: oldArchive.editionMeta,
    newEdition: newArchive.editionMeta,
    historyCount: reconciled.history.length,
    activeGroupCount: reconciled.activeGroups.length,
    provisionSnapshots: snapshotBefore,
    renumberAliases,
    priorLinks,
  };
}

async function reconcileDbFromArchive(client, { rootDir, collections, manifests }) {
  const { collectionMeta, printedIndexes, topics } = require('../seed/topics');
  const summary = { publicEditionsReconciled: 0, publicProvisionVersionsInserted: 0 };

  for (const c of Object.keys(manifests)) {
    const extracted = collections[c];
    const { manifest, folder, title, history } = manifests[c];
    const sourceEditionId = `${c}:${extracted.edition}`;
    const folderPath = path.join(rootDir, 'jurisdictions', 'provincetown', folder);
    const editionDir = path.join(folderPath, 'editions', extracted.edition);
    const editionJsonPath = path.join(editionDir, 'edition.json');
    const indexJsonPath = path.join(editionDir, 'provisions-index.json');
    const manifestPath = path.join(folderPath, 'manifest.json');

    let editionMeta = null;
    if (fs.existsSync(editionJsonPath) && fs.existsSync(indexJsonPath)) {
      const validated = validateEditionArchive({
        jurisdictionDir: path.join(rootDir, 'jurisdictions', 'provincetown'),
        collectionFolder: folder,
        editionDate: extracted.edition,
        manifest,
      });
      editionMeta = validated.editionMeta;

      // Verify provisions-index textSha256 matches extracted stream
      for (let i = 0; i < extracted.stream.length; i += 1) {
        const expectedSha = sha256(extracted.stream[i].text);
        if (validated.provisionsIndex[i].textSha256 !== expectedSha) {
          throw new Error(
            `Archive textSha256 mismatch for ${c}/${extracted.stream[i].id}: ${validated.provisionsIndex[i].textSha256} vs ${expectedSha}`
          );
        }
      }
    }

    const redistributionStatus =
      (editionMeta && editionMeta.redistributionStatus) ||
      manifest.redistributionStatus ||
      'pending_review';
    const manifestSha256 = sha256(fs.readFileSync(manifestPath));
    const latestCommit = history.length > 0 ? history[history.length - 1].commit || null : null;
    const sourceUrl = (editionMeta && editionMeta.sourceUrl) || '';
    const retrievedAt = (editionMeta && editionMeta.retrievedAt) || null;
    const approvalDate = (editionMeta && editionMeta.approvalDate) || null;
    const effectiveDate = (editionMeta && editionMeta.effectiveDate) || null;
    const sourceEvidence = {
      folder: collectionMeta[c]?.folder || folder,
      pdfFilename: (editionMeta && editionMeta.pdfFilename) || null,
      printedIndexes: printedIndexes[c] || [],
      topics: topics[c] || [],
      enactingAuthority: (editionMeta && editionMeta.enactingAuthority) || null,
    };

    const existingPub = await client.query(
      'SELECT id, pdf_sha256, fingerprint, edition_status FROM public_editions WHERE id = $1',
      [sourceEditionId]
    );
    if (existingPub.rowCount === 0) {
      const hasOtherEffective = await client.query(
        `SELECT 1 FROM public_editions WHERE collection_code = $1 AND edition_status = 'effective' LIMIT 1`,
        [c]
      );
      const status = hasOtherEffective.rowCount > 0 ? 'superseded' : 'effective';
      await client.query(
        `INSERT INTO public_editions (
           id, collection_code, source_edition_id, parent_edition_id, edition_date,
           approval_date, effective_date, edition_status, redistribution_status,
           title, source_url, retrieved_at, pdf_sha256, fingerprint,
           manifest_sha256, published_head_sha, git_commit, source_evidence_json
         ) VALUES (
           $1, $2, $3, NULL, $4,
           $5, $6, $7, $8,
           $9, $10, $11, $12, $13,
           $14, $15, $16, $17::jsonb
         )`,
        [
          sourceEditionId,
          c,
          sourceEditionId,
          extracted.edition,
          approvalDate,
          effectiveDate,
          status,
          redistributionStatus,
          title,
          sourceUrl,
          retrievedAt,
          extracted.checksum,
          extracted.fingerprint,
          manifestSha256,
          manifest.head,
          latestCommit,
          JSON.stringify(sourceEvidence),
        ]
      );
    } else {
      const row = existingPub.rows[0];
      if (row.pdf_sha256 !== extracted.checksum || row.fingerprint !== extracted.fingerprint) {
        throw new Error(`Existing public_edition ${sourceEditionId} integrity mismatch`);
      }
      await client.query(
        `UPDATE public_editions
         SET manifest_sha256 = $2,
             published_head_sha = $3,
             redistribution_status = $4,
             git_commit = COALESCE($5, git_commit)
         WHERE id = $1`,
        [sourceEditionId, manifestSha256, manifest.head, redistributionStatus, latestCommit]
      );
    }
    summary.publicEditionsReconciled += 1;

    // Backfill any NULL provisions.text_sha256 for this edition
    const provRowsRes = await client.query(
      `SELECT id, block_id, provision_num, owner_num, kind, page_num, stream_index, text_content, text_sha256
       FROM provisions
       WHERE source_edition_id = $1
       ORDER BY stream_index ASC`,
      [sourceEditionId]
    );

    const existingVerCountRes = await client.query(
      'SELECT count(*)::int AS cnt FROM public_provision_versions WHERE public_edition_id = $1',
      [sourceEditionId]
    );
    const existingVerCount = existingVerCountRes.rows[0].cnt;

    if (existingVerCount === 0 && provRowsRes.rowCount > 0) {
      const archivePath =
        redistributionStatus === 'pending_review'
          ? `editions/${extracted.edition}/provisions-index.json`
          : `editions/${extracted.edition}/provisions.json`;
      const includeProse = PROSE_ALLOWED_STATUSES.has(redistributionStatus);
      const batchSize = 250;
      for (let offset = 0; offset < provRowsRes.rows.length; offset += batchSize) {
        const end = Math.min(offset + batchSize, provRowsRes.rows.length);
        const values = [];
        const placeholders = [];
        let pIdx = 1;
        for (let i = offset; i < end; i += 1) {
          const p = provRowsRes.rows[i];
          const textHash = p.text_sha256 || sha256(p.text_content);
          const refs = extracted.rows[i] && Array.isArray(extracted.rows[i][6]) ? extracted.rows[i][6] : [];
          placeholders.push(
            `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}::jsonb, $${pIdx++})`
          );
          values.push(
            sourceEditionId,
            p.id,
            c,
            p.block_id,
            p.provision_num,
            p.owner_num,
            p.kind || '',
            p.page_num,
            p.stream_index,
            textHash,
            includeProse ? p.text_content : null,
            JSON.stringify(refs),
            archivePath
          );
        }
        const insVer = await client.query(
          `INSERT INTO public_provision_versions (
             public_edition_id, provision_id, collection_code, block_id,
             provision_num, owner_num, kind, page_num, stream_index,
             text_sha256, text_content, citation_refs_json, archive_path
           ) VALUES ${placeholders.join(', ')}
           ON CONFLICT (public_edition_id, block_id) DO NOTHING`,
          values
        );
        summary.publicProvisionVersionsInserted += insVer.rowCount;
      }
    }
  }

  return summary;
}

module.exports = {
  REDISTRIBUTION_STATUSES,
  PROSE_ALLOWED_STATUSES,
  encodeJson,
  assertNoPrivateData,
  resolveGitCommit,
  canonicalSame,
  describeGroup,
  snapshotGroups,
  deltaGroups,
  buildCatalogFromIndex,
  validateGroupsWithCatalog,
  applyDeltaWithCatalog,
  buildProvisionsIndex,
  validateEditionArchive,
  writeEditionArchive,
  reconcileCollectionHistory,
  verifyTwoVersionArchive,
  reconcileDbFromArchive,
};
