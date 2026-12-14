'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { withTransaction } = require('../db/pool');
const { sha256 } = require('../lib/crypto');
const { sanitizeNonPiiLabel } = require('../lib/docx-exporter');
const {
  loadEditionCatalog,
  validateOverlayGroupsAgainstCatalog,
} = require('../lib/structure-validator');
const { collectionMeta } = require('../seed/topics');
const defaultWorkspaceService = require('./workspace-service');
const submissionService = require('./submission-service');
const enactedAmendmentService = require('./enacted-amendment-service');
const gitArchiveService = require('./git-archive-service');
const gitPublisher = require('./git-publisher');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_COLLECTIONS = new Set(['g', 'p', 'h', 'z']);
const VALID_TARGET_TYPES = new Set(['structure', 'amendment']);
const VALID_JOB_STATUSES = new Set(['queued', 'committed', 'deploying', 'verified', 'failed']);
const PROSE_ALLOWED_STATUSES = new Set(['confirmed_public_record', 'synthetic_fixture']);
const MAX_IDEMPOTENCY_LEN = 200;

const activeBackgroundJobs = new Map();

function httpError(status, code, message, extra = null) {
  const err = new Error(message || code);
  err.status = status;
  err.code = code;
  if (extra) err.extra = extra;
  return err;
}

function assertUuid(value, label = 'ID') {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw httpError(400, 'INVALID_ID', `Invalid ${label}`);
  }
  return value;
}

function encodeJson(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

function getEffectiveTodayDate(config) {
  if (config && config.isTest && config.publish && config.publish.effectiveDateOverride) {
    return config.publish.effectiveDateOverride;
  }
  return new Date().toISOString().slice(0, 10);
}

function resolvePythonBin(config) {
  if (config && config.publish && config.publish.pythonBin) {
    return config.publish.pythonBin;
  }
  if (fs.existsSync('/opt/venv/bin/python')) return '/opt/venv/bin/python';
  if (fs.existsSync('/opt/homebrew/bin/python3')) return '/opt/homebrew/bin/python3';
  return 'python3';
}

function formatJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    collectionCode: row.collection_code,
    sourceEditionId: row.source_edition_id,
    targetType: row.target_type,
    submissionId: row.submission_id ?? null,
    enactedAmendmentId: row.enacted_amendment_id ?? null,
    actorUserId: row.actor_user_id,
    actorLabel: row.actor_label,
    idempotencyKey: row.idempotency_key,
    expectedBaseSha: row.expected_base_sha ?? null,
    expectedGitCommit: row.expected_git_commit ?? null,
    targetDigest: row.target_digest,
    status: row.status,
    committedUnverified: Boolean(row.committed_unverified),
    resultRevisionSha: row.result_revision_sha ?? null,
    resultGitCommit: row.result_git_commit ?? null,
    releaseRef: row.release_ref ?? null,
    verifiedUrl: row.verified_url ?? null,
    verifiedAt: row.verified_at instanceof Date ? row.verified_at.toISOString() : row.verified_at ?? null,
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    attempts: row.attempts,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function chapterKeyForGroup(collectionCode, record, provisionsById) {
  const firstId = record && Array.isArray(record.children) ? record.children[0] : null;
  const prov = firstId ? provisionsById.get(firstId) : null;
  const owner = prov ? prov.owner_num : null;
  if (collectionCode === 'g' && owner) {
    const match = String(owner).match(/^([0-9]+)-/);
    if (match) {
      return `chapter-${match[1].padStart(2, '0')}`;
    }
  }
  return 'collection';
}

function groupByChapter(collectionCode, overlayGroups, provisionsById, existingStructureDir = null) {
  const chapters = {};
  if (existingStructureDir && fs.existsSync(existingStructureDir)) {
    for (const name of fs.readdirSync(existingStructureDir)) {
      if (name.endsWith('.json')) {
        chapters[name.slice(0, -5)] = [];
      }
    }
  }
  for (const group of overlayGroups || []) {
    const key = chapterKeyForGroup(collectionCode, group, provisionsById);
    if (!chapters[key]) chapters[key] = [];
    chapters[key].push(group);
  }
  return chapters;
}

function extractSharedDataFromHtml(html) {
  if (typeof html !== 'string' || !html) {
    throw new Error('Empty reader HTML');
  }
  const marker = 'const shared=';
  const idx = html.indexOf(marker);
  if (idx === -1) {
    throw new Error('Reader HTML missing SHARED_DATA payload');
  }
  const jsonStart = idx + marker.length;
  const lineEnd = html.indexOf('\n', jsonStart);
  const rawJson = (lineEnd === -1 ? html.slice(jsonStart) : html.slice(jsonStart, lineEnd)).trim();
  return JSON.parse(rawJson);
}

async function collectWorkspacePrivateStrings(db, workspaceId) {
  const forbidden = new Set();
  if (!workspaceId) return [];

  const docsRes = await db.query(
    'SELECT title FROM documents WHERE workspace_id = $1 AND archived_at IS NULL',
    [workspaceId]
  );
  for (const r of docsRes.rows) {
    if (r.title && r.title.trim().length >= 8) forbidden.add(r.title.trim());
  }

  const draftsRes = await db.query(
    'SELECT name FROM amendment_drafts WHERE workspace_id = $1',
    [workspaceId]
  );
  for (const r of draftsRes.rows) {
    if (r.name && r.name.trim().length >= 8) forbidden.add(r.name.trim());
  }

  const subsRes = await db.query(
    "SELECT decision_note FROM structure_submissions WHERE workspace_id = $1 AND decision_note <> ''",
    [workspaceId]
  );
  for (const r of subsRes.rows) {
    if (r.decision_note && r.decision_note.trim().length >= 6) forbidden.add(r.decision_note.trim());
  }

  const eaRes = await db.query(
    "SELECT certification_note FROM enacted_amendments WHERE workspace_id = $1 AND certification_note <> ''",
    [workspaceId]
  );
  for (const r of eaRes.rows) {
    if (r.certification_note && r.certification_note.trim().length >= 6) {
      forbidden.add(r.certification_note.trim());
    }
  }

  const usersRes = await db.query(
    `SELECT u.email
     FROM workspace_memberships wm
     JOIN users u ON u.id = wm.user_id
     WHERE wm.workspace_id = $1`,
    [workspaceId]
  );
  for (const r of usersRes.rows) {
    if (r.email && r.email.trim()) forbidden.add(r.email.trim());
  }

  return [...forbidden];
}

function assertHtmlHasNoPrivateLeaks(html, privateStrings = []) {
  if (/\$scrypt\$|lex_session=|GITHUB_APP_PRIVATE_KEY|decision_note|certification_note|csrfSecret|passwordHash/i.test(html)) {
    throw httpError(500, 'PRIVACY_SCAN_FAILED', 'Built reader HTML contained forbidden internal token or field');
  }
  for (const secret of privateStrings) {
    if (secret && html.includes(secret)) {
      throw httpError(500, 'PRIVACY_SCAN_FAILED', 'Built reader HTML leaked private workspace content');
    }
  }
}

async function reconstructArchiveDirFromDb(client, destJurisdictionDir, config, overrideFiles = []) {
  const srcDir = config.jurisdictionsDir;
  fs.mkdirSync(destJurisdictionDir, { recursive: true });
  fs.cpSync(srcDir, destJurisdictionDir, { recursive: true });

  // Apply latest verified published_editorial state + enacted editions per collection from PostgreSQL
  const edRes = await client.query(
    `SELECT se.*, pe.edition_status, pe.redistribution_status, pe.approval_date, pe.effective_date,
            pe.source_url, pe.retrieved_at, pe.source_evidence_json, pe.parent_edition_id
     FROM source_editions se
     LEFT JOIN public_editions pe ON pe.source_edition_id = se.id
     ORDER BY se.collection_code ASC, se.edition_date ASC`
  );

  const byCollection = new Map();
  for (const row of edRes.rows) {
    if (!byCollection.has(row.collection_code)) byCollection.set(row.collection_code, []);
    byCollection.get(row.collection_code).push(row);
  }

  for (const [c, editions] of byCollection.entries()) {
    const meta = collectionMeta[c];
    if (!meta) continue;
    const folderPath = path.join(destJurisdictionDir, meta.folder);
    const manifestPath = path.join(folderPath, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    const activeRow =
      editions.find((e) => e.edition_status === 'effective') ||
      editions.find((e) => e.is_current_public) ||
      editions[0];
    const editionDates = [...new Set(editions.map((e) => enactedAmendmentService.formatDateCol(e.edition_date)))].sort();

    // Ensure non-base enacted editions exist on disk
    for (const edRow of editions) {
      const edDate = enactedAmendmentService.formatDateCol(edRow.edition_date);
      const edDir = path.join(folderPath, 'editions', edDate);
      const edJsonPath = path.join(edDir, 'edition.json');
      const idxPath = path.join(edDir, 'provisions-index.json');
      if (!fs.existsSync(edJsonPath) || !fs.existsSync(idxPath)) {
        const pvRes = await client.query(
          `SELECT block_id, provision_num, owner_num, kind, page_num, stream_index, text_sha256, text_content, citation_refs_json
           FROM public_provision_versions
           WHERE public_edition_id = $1
           ORDER BY stream_index ASC`,
          [edRow.id]
        );
        if (pvRes.rowCount > 0) {
          fs.mkdirSync(edDir, { recursive: true });
          const evidence = edRow.source_evidence_json || {};
          const idxRows = pvRes.rows.map((p) => ({
            blockId: p.block_id,
            provisionNum: p.provision_num || null,
            ownerNum: p.owner_num ?? null,
            kind: p.kind || '',
            pageNum: p.page_num,
            streamIndex: p.stream_index,
            textSha256: p.text_sha256,
            citationRefs: Array.isArray(p.citation_refs_json) ? p.citation_refs_json : [],
          }));
          const edMeta = {
            schema: 1,
            collection: c,
            folder: meta.folder,
            title: edRow.title,
            editionDate: edDate,
            editionStatus: edRow.edition_status || 'effective',
            sourceUrl: edRow.source_url || '',
            retrievedAt: edRow.retrieved_at ? new Date(edRow.retrieved_at).toISOString() : null,
            pdfFilename: edRow.pdf_filename,
            pdfSha256: edRow.pdf_sha256,
            fingerprint: edRow.fingerprint,
            redistributionStatus: edRow.redistribution_status || 'pending_review',
            printedIndexes: evidence.printedIndexes || [],
            topics: evidence.topics || [],
            aliases: edRow.aliases || {},
            ids: idxRows.map((r) => r.blockId),
            renumberAliases: evidence.renumberAliases || {},
            priorLinks: evidence.priorLinks || {},
            approvalDate: enactedAmendmentService.formatDateCol(edRow.approval_date),
            effectiveDate: enactedAmendmentService.formatDateCol(edRow.effective_date),
            enactingAuthority: evidence.enactingAuthority || null,
          };
          fs.writeFileSync(edJsonPath, encodeJson(edMeta), 'utf8');
          fs.writeFileSync(idxPath, encodeJson(idxRows), 'utf8');
          if (PROSE_ALLOWED_STATUSES.has(edMeta.redistributionStatus)) {
            const proseRows = pvRes.rows.map((p) => ({
              blockId: p.block_id,
              text: p.text_content || '',
            }));
            fs.writeFileSync(path.join(edDir, 'provisions.json'), encodeJson(proseRows), 'utf8');
          }
        }
      } else {
        // Sync editionStatus on disk with DB public_editions status
        const existingEdMeta = JSON.parse(fs.readFileSync(edJsonPath, 'utf8'));
        if (edRow.edition_status && existingEdMeta.editionStatus !== edRow.edition_status) {
          existingEdMeta.editionStatus = edRow.edition_status;
          fs.writeFileSync(edJsonPath, encodeJson(existingEdMeta), 'utf8');
        }
      }
    }

    // Reconstruct published_editorial history chain if DB head differs from manifest.head
    const baseSourceId = `${c}:${manifest.edition}`;
    const baseRow = editions.find((e) => e.id === baseSourceId) || activeRow;
    const dbHead = (activeRow && activeRow.published_head_sha) ?? (baseRow && baseRow.published_head_sha) ?? null;
    const editionIds = editions.map((e) => e.id);

    if (dbHead && dbHead !== manifest.head) {
      const evRes = await client.query(
        `SELECT revision_sha, metadata, actor_label, created_at
         FROM editorial_events
         WHERE event_category = 'published_editorial'
           AND source_edition_id = ANY($1::text[])
           AND revision_sha IS NOT NULL
         ORDER BY created_at ASC, id ASC`,
        [editionIds]
      );
      const historyDir = path.join(folderPath, 'history');
      fs.mkdirSync(historyDir, { recursive: true });
      const byRev = new Map();
      for (const ev of evRes.rows) {
        const m = ev.metadata || {};
        const eventObj = {
          collection: c,
          base: m.base ?? null,
          edition: manifest.edition,
          checksum: manifest.checksum,
          fingerprint: manifest.fingerprint,
          note: m.note || '',
          remove: Array.isArray(m.remove) ? m.remove : [],
          add: Array.isArray(m.add) ? m.add : [],
          restore: m.restore ?? null,
          actor: ev.actor_label,
          approval: m.approval || 'approved',
          time: m.time || (ev.created_at instanceof Date ? ev.created_at.toISOString() : ev.created_at),
          run: m.run || null,
        };
        const raw = encodeJson(eventObj);
        if (sha256(raw) === ev.revision_sha) {
          fs.writeFileSync(path.join(historyDir, `${ev.revision_sha}.json`), raw, 'utf8');
          byRev.set(ev.revision_sha, eventObj);
        }
      }

      if (byRev.has(dbHead)) {
        // Replay active groups and rewrite structure/*.json against active edition catalog
        const catalog = await loadEditionCatalog({ client, sourceEditionId: activeRow.id });
        const ordered = [];
        let cursor = dbHead;
        const visited = new Set();
        while (cursor && !visited.has(cursor) && byRev.has(cursor)) {
          visited.add(cursor);
          ordered.push(byRev.get(cursor));
          cursor = byRev.get(cursor).base ?? null;
        }
        ordered.reverse();
        let active = [];
        for (const ev of ordered) {
          active = submissionService.applyDeltaWithCatalog(catalog, active, {
            remove: ev.remove,
            add: ev.add,
          });
        }
        const chapters = groupByChapter(c, active, catalog.provisionsById, path.join(folderPath, 'structure'));
        for (const [k, recs] of Object.entries(chapters)) {
          fs.writeFileSync(path.join(folderPath, 'structure', `${k}.json`), encodeJson(recs), 'utf8');
        }
        manifest.head = dbHead;
      }
    }

    manifest.activeEdition = enactedAmendmentService.formatDateCol(activeRow.edition_date);
    manifest.editions = editionDates;
    fs.writeFileSync(manifestPath, encodeJson(manifest), 'utf8');
  }

  for (const f of overrideFiles || []) {
    const relUnderJur = f.path.replace(/^jurisdictions\/provincetown\//, '');
    const target = path.join(destJurisdictionDir, relUnderJur);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content, 'utf8');
  }
}

function buildAndSwapReader({ config, jurisdictionDir, outDir, privateStrings = [] }) {
  const resolvedOutDir = path.resolve(outDir || config.prototypeOutDir || config.prototypeDir);
  fs.mkdirSync(resolvedOutDir, { recursive: true });

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-stage-'));
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-bak-'));
  let swapped = false;

  try {
    const pythonBin = resolvePythonBin(config);
    const buildScript = path.join(config.rootDir, 'prototype', 'src', 'build.py');
    try {
      execFileSync(
        pythonBin,
        [buildScript, '--out-dir', stagingDir, '--jurisdiction-dir', jurisdictionDir],
        {
          cwd: path.join(config.rootDir, 'prototype'),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
    } catch (err) {
      const msg = String(err.stderr || err.message || 'Reader build failed');
      throw httpError(500, 'READER_BUILD_FAILED', `Reader build failed: ${msg.slice(0, 400)}`);
    }

    const stagedIndex = path.join(stagingDir, 'index.html');
    const stagedLex = path.join(stagingDir, 'Lex.html');
    if (!fs.existsSync(stagedIndex) || !fs.existsSync(stagedLex)) {
      throw httpError(500, 'READER_BUILD_FAILED', 'Staged reader build did not emit index.html and Lex.html');
    }

    const lexHtml = fs.readFileSync(stagedLex, 'utf8');
    const sharedData = extractSharedDataFromHtml(lexHtml);
    assertHtmlHasNoPrivateLeaks(lexHtml, privateStrings);

    // Backup existing live artifacts before atomic swap
    for (const filename of ['index.html', 'Lex.html']) {
      const livePath = path.join(resolvedOutDir, filename);
      if (fs.existsSync(livePath)) {
        fs.copyFileSync(livePath, path.join(backupDir, filename));
      }
    }

    // Copy figures directory if present
    const stagedFigures = path.join(stagingDir, 'figures');
    const outFigures = path.join(resolvedOutDir, 'figures');
    if (fs.existsSync(stagedFigures)) {
      fs.mkdirSync(outFigures, { recursive: true });
      for (const file of fs.readdirSync(stagedFigures)) {
        fs.copyFileSync(path.join(stagedFigures, file), path.join(outFigures, file));
      }
    }

    // Atomic file replacement via temp file inside target directory
    for (const filename of ['index.html', 'Lex.html']) {
      const tmpTarget = path.join(resolvedOutDir, `.${filename}.tmp.${process.pid}.${Date.now()}`);
      fs.copyFileSync(path.join(stagingDir, filename), tmpTarget);
      fs.renameSync(tmpTarget, path.join(resolvedOutDir, filename));
    }
    swapped = true;

    return {
      sharedData,
      outDir: resolvedOutDir,
      restoreBackup() {
        if (!swapped) return;
        for (const filename of ['index.html', 'Lex.html']) {
          const bakPath = path.join(backupDir, filename);
          const livePath = path.join(resolvedOutDir, filename);
          if (fs.existsSync(bakPath)) {
            const tmpRestore = path.join(resolvedOutDir, `.${filename}.restore.${process.pid}`);
            fs.copyFileSync(bakPath, tmpRestore);
            fs.renameSync(tmpRestore, livePath);
          } else if (fs.existsSync(livePath)) {
            fs.unlinkSync(livePath);
          }
        }
      },
      cleanup() {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        fs.rmSync(backupDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
    throw err;
  }
}

async function verifyPublicReaderHttp({
  config,
  requestOrigin,
  job,
  expected,
  privateStrings = [],
  fetchImpl = globalThis.fetch,
}) {
  const baseUrl = (config.publish && config.publish.publicVerifyUrl) || requestOrigin || config.origin;
  if (!baseUrl) {
    throw httpError(500, 'VERIFY_URL_MISSING', 'No public verification URL could be resolved');
  }
  const verifyToken = job.result_revision_sha || job.result_git_commit || job.id;
  const verifyUrl = `${baseUrl.replace(/\/+$/, '')}/Lex.html?rev=${encodeURIComponent(verifyToken)}&t=${Date.now()}`;

  let res;
  try {
    res = await fetchImpl(verifyUrl, {
      method: 'GET',
      headers: {
        Accept: 'text/html',
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    throw httpError(502, 'READER_VERIFY_UNREACHABLE', `Fresh-reader verification fetch failed: ${err.message}`);
  }

  if (res.status !== 200) {
    throw httpError(
      502,
      'READER_VERIFY_HTTP_ERROR',
      `Fresh-reader verification returned HTTP ${res.status}`
    );
  }

  const html = await res.text();
  let sharedData;
  try {
    sharedData = extractSharedDataFromHtml(html);
  } catch (err) {
    throw httpError(502, 'READER_VERIFY_PARSE_ERROR', err.message);
  }

  const colData = sharedData && sharedData[job.collection_code];
  if (!colData) {
    throw httpError(502, 'READER_VERIFY_MISSING_COLLECTION', `Missing collection "${job.collection_code}" in live reader`);
  }

  if (expected.expectedHeadSha !== undefined && colData.head !== expected.expectedHeadSha) {
    throw httpError(
      502,
      'READER_VERIFY_STALE_HEAD',
      `Live reader head ${colData.head} does not match committed revision ${expected.expectedHeadSha}`
    );
  }

  if (expected.expectedFingerprint && colData.fingerprint !== expected.expectedFingerprint) {
    throw httpError(502, 'READER_VERIFY_FINGERPRINT_MISMATCH', 'Live reader base fingerprint mismatch');
  }

  if (expected.targetEditionDate) {
    const edEntry = colData.editions && colData.editions[expected.targetEditionDate];
    if (!edEntry) {
      throw httpError(
        502,
        'READER_VERIFY_MISSING_EDITION',
        `Live reader missing enacted edition ${expected.targetEditionDate}`
      );
    }
    if (expected.expectedEditionStatus && edEntry.status !== expected.expectedEditionStatus) {
      throw httpError(
        502,
        'READER_VERIFY_EDITION_STATUS_MISMATCH',
        `Live reader edition status ${edEntry.status} != ${expected.expectedEditionStatus}`
      );
    }
    if (
      expected.expectedEditionStatus === 'effective' &&
      colData.activeEdition !== expected.targetEditionDate
    ) {
      throw httpError(
        502,
        'READER_VERIFY_ACTIVE_EDITION_MISMATCH',
        `Live reader activeEdition ${colData.activeEdition} != ${expected.targetEditionDate}`
      );
    }
  }

  assertHtmlHasNoPrivateLeaks(html, privateStrings);
  return { verifyUrl, sharedData };
}

async function loadCurrentJurisdictionDir(client, config, tmpRoot, commitSha = null) {
  const jurDir = path.join(tmpRoot, 'jurisdictions', 'provincetown');
  if (config.publish && config.publish.mode === 'local_git' && config.publish.localGitDir) {
    try {
      const head = commitSha || (await gitPublisher.getHeadCommit(config));
      if (head && gitPublisher.exportArchiveFromLocalGit({ config, commitSha: head, destRootDir: tmpRoot })) {
        return jurDir;
      }
    } catch {
      // Fallback to DB reconstruction
    }
  }
  await reconstructArchiveDirFromDb(client, jurDir, config);
  return jurDir;
}

async function prepareStructureCommitArtifacts(
  client,
  {
    submission,
    sourceEdition,
    config,
    user,
    job = null,
    jobId = null,
    jobCreatedAt = null,
    actorLabel: passedActorLabel = null,
  }
) {
  const catalog = await loadEditionCatalog({ client, sourceEditionId: submission.source_edition_id });
  const c = submission.collection_code;
  const meta = collectionMeta[c];

  // Collect affected blockIds & provisionNums for verification_flags
  const affectedBlocks = [];
  const seenBlocks = new Set();
  for (const g of [...(submission.patch_json.remove || []), ...(submission.patch_json.add || [])]) {
    for (const bid of g.children || []) {
      if (seenBlocks.has(bid)) continue;
      seenBlocks.add(bid);
      const row = catalog.provisionsById.get(bid);
      affectedBlocks.push({
        blockId: bid,
        provisionNum: (row && (row.provision_num || row.owner_num)) || null,
      });
    }
  }

  const isCommittedRetry = Boolean(
    job && job.committed_unverified && job.result_git_commit && job.result_revision_sha
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-prep-struct-'));
  let manifest;
  let chapters;
  let committedEventObj = null;
  let committedRawEvent = null;
  try {
    const jurDir = await loadCurrentJurisdictionDir(
      client,
      config,
      tmpRoot,
      isCommittedRetry ? job.result_git_commit : null
    );
    const folderPath = path.join(jurDir, meta.folder);
    const manifestPath = path.join(folderPath, 'manifest.json');
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const structureDir = path.join(folderPath, 'structure');

    if (isCommittedRetry) {
      const committedHistoryPath = path.join(folderPath, 'history', `${job.result_revision_sha}.json`);
      if (fs.existsSync(committedHistoryPath)) {
        committedRawEvent = fs.readFileSync(committedHistoryPath, 'utf8');
        committedEventObj = JSON.parse(committedRawEvent);
        chapters = {};
        if (fs.existsSync(structureDir)) {
          for (const name of fs.readdirSync(structureDir)) {
            if (name.endsWith('.json')) {
              chapters[name.slice(0, -5)] = JSON.parse(
                fs.readFileSync(path.join(structureDir, name), 'utf8')
              );
            }
          }
        }
      }
    }

    if (!committedEventObj) {
      const { activeGroups } = await submissionService.replayActivePublicGroups(client, {
        catalog,
        sourceEdition,
        config,
      });
      const nextGroups = submissionService.applyDeltaWithCatalog(
        catalog,
        activeGroups,
        submission.patch_json
      );
      chapters = groupByChapter(c, nextGroups, catalog.provisionsById, structureDir);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  let eventObj;
  let rawEvent;
  let revisionSha;
  if (committedEventObj) {
    eventObj = committedEventObj;
    rawEvent = committedRawEvent;
    revisionSha = job.result_revision_sha;
  } else {
    const resolvedActor = sanitizeNonPiiLabel(
      passedActorLabel || (job && job.actor_label) || (user && (user.displayName || user.display_name)),
      'Town Publisher'
    );
    const resolvedTime = jobCreatedAt
      ? new Date(jobCreatedAt).toISOString()
      : job && job.created_at
        ? new Date(job.created_at).toISOString()
        : new Date().toISOString();
    const resolvedRun = `lex-${jobId || (job && job.id) || Date.now()}`;
    eventObj = {
      collection: c,
      base: submission.base_public_revision_sha ?? null,
      edition: manifest.edition,
      checksum: manifest.checksum,
      fingerprint: manifest.fingerprint,
      note: submission.proposed_note,
      remove: submission.patch_json.remove || [],
      add: submission.patch_json.add || [],
      restore: submission.restore_target_sha ?? null,
      actor: resolvedActor,
      approval: 'approved',
      time: resolvedTime,
      run: resolvedRun,
    };
    gitArchiveService.assertNoPrivateData(eventObj, 'history_event');
    rawEvent = encodeJson(eventObj);
    const computedSha = sha256(rawEvent);
    revisionSha = isCommittedRetry ? job.result_revision_sha : computedSha;
  }

  const nextManifest = {
    ...manifest,
    head: revisionSha,
  };
  gitArchiveService.assertNoPrivateData(nextManifest, 'manifest');

  const files = [
    {
      path: `jurisdictions/provincetown/${meta.folder}/history/${revisionSha}.json`,
      content: rawEvent,
    },
    {
      path: `jurisdictions/provincetown/${meta.folder}/manifest.json`,
      content: encodeJson(nextManifest),
    },
  ];
  for (const [key, records] of Object.entries(chapters)) {
    gitArchiveService.assertNoPrivateData(records, `structure/${key}.json`);
    files.push({
      path: `jurisdictions/provincetown/${meta.folder}/structure/${key}.json`,
      content: encodeJson(records),
    });
  }

  return {
    revisionSha,
    eventObj,
    files,
    expectedHeadSha: revisionSha,
    expectedFingerprint: manifest.fingerprint,
    affectedBlocks,
    commitMessage: `Publish ${c} structure revision ${revisionSha.slice(0, 8)}`,
  };
}

async function prepareAmendmentCommitArtifacts(
  client,
  {
    enactedAmendment,
    baseSourceEdition,
    config,
    user,
    job = null,
    jobId = null,
    jobCreatedAt = null,
    actorLabel: passedActorLabel = null,
  }
) {
  const c = enactedAmendment.collection_code;
  const meta = collectionMeta[c];

  const baseCatalog = await loadEditionCatalog({ client, sourceEditionId: baseSourceEdition.id });
  const origRowsRes = await client.query(
    `SELECT block_id, original_tuple_json
     FROM provisions
     WHERE source_edition_id = $1
     ORDER BY stream_index ASC`,
    [baseSourceEdition.id]
  );
  const tupleById = new Map(origRowsRes.rows.map((r) => [r.block_id, r.original_tuple_json]));
  for (const row of baseCatalog.rows) {
    row.original_tuple_json = tupleById.get(row.block_id) || null;
  }

  const basePubRes = await client.query('SELECT * FROM public_editions WHERE source_edition_id = $1 LIMIT 1', [
    baseSourceEdition.id,
  ]);
  const basePublicEdition = basePubRes.rows[0] || null;

  const { activeGroups } = await submissionService.replayActivePublicGroups(client, {
    catalog: baseCatalog,
    sourceEdition: baseSourceEdition,
    config,
  });

  const todayDate = getEffectiveTodayDate(config);
  const artifacts = enactedAmendmentService.computeNewEditionArtifacts({
    enactedAmendment,
    baseSourceEdition,
    basePublicEdition,
    baseCatalog,
    activeStructureGroups: activeGroups,
    todayDate,
  });

  const files = [
    {
      path: `jurisdictions/provincetown/${meta.folder}/editions/${artifacts.targetEditionDate}/edition.json`,
      content: encodeJson(artifacts.editionMeta),
    },
    {
      path: `jurisdictions/provincetown/${meta.folder}/editions/${artifacts.targetEditionDate}/provisions-index.json`,
      content: encodeJson(artifacts.provisionsIndex),
    },
    {
      path: `jurisdictions/provincetown/${meta.folder}/amendments/${enactedAmendment.id}.json`,
      content: encodeJson(artifacts.amendmentRecord),
    },
  ];

  if (PROSE_ALLOWED_STATUSES.has(artifacts.redistributionStatus)) {
    files.push({
      path: `jurisdictions/provincetown/${meta.folder}/editions/${artifacts.targetEditionDate}/provisions.json`,
      content: encodeJson(artifacts.provisions),
    });
  }

  const isCommittedRetry = Boolean(
    job && job.committed_unverified && job.result_git_commit
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-prep-amend-'));
  let manifest;
  let cleanupChapters = null;
  let nextHeadSha;
  let cleanupEventObj = null;

  try {
    const jurDir = await loadCurrentJurisdictionDir(
      client,
      config,
      tmpRoot,
      isCommittedRetry ? job.result_git_commit : null
    );
    const folderPath = path.join(jurDir, meta.folder);
    const manifestPath = path.join(folderPath, 'manifest.json');
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    // If effective now, update parent editionStatus on disk if present
    const parentDate = enactedAmendmentService.formatDateCol(baseSourceEdition.edition_date);
    const parentEditionPath = path.join(folderPath, 'editions', parentDate, 'edition.json');
    if (artifacts.isEffectiveNow && fs.existsSync(parentEditionPath)) {
      const parentMeta = JSON.parse(fs.readFileSync(parentEditionPath, 'utf8'));
      parentMeta.editionStatus = 'superseded';
      files.push({
        path: `jurisdictions/provincetown/${meta.folder}/editions/${parentDate}/edition.json`,
        content: encodeJson(parentMeta),
      });
    }

    const baseHeadSha = baseSourceEdition.published_head_sha ?? null;
    nextHeadSha = isCommittedRetry
      ? manifest.head ?? baseHeadSha
      : baseHeadSha ?? manifest.head ?? null;

    if (
      isCommittedRetry &&
      manifest.head &&
      manifest.head !== baseHeadSha &&
      fs.existsSync(path.join(folderPath, 'history', `${manifest.head}.json`))
    ) {
      cleanupEventObj = JSON.parse(
        fs.readFileSync(path.join(folderPath, 'history', `${manifest.head}.json`), 'utf8')
      );
      nextHeadSha = manifest.head;
    } else if (artifacts.isEffectiveNow && artifacts.droppedGroups.length > 0) {
      const resolvedActor = sanitizeNonPiiLabel(
        passedActorLabel || (job && job.actor_label) || (user && (user.displayName || user.display_name)),
        'Town Publisher'
      );
      const resolvedTime = jobCreatedAt
        ? new Date(jobCreatedAt).toISOString()
        : job && job.created_at
          ? new Date(job.created_at).toISOString()
          : new Date().toISOString();
      const resolvedRun = `lex-enact-${jobId || (job && job.id) || Date.now()}`;
      cleanupEventObj = {
        collection: c,
        base: baseHeadSha ?? manifest.head ?? null,
        edition: manifest.edition,
        checksum: manifest.checksum,
        fingerprint: manifest.fingerprint,
        note: `Drop ${artifacts.droppedGroups.length} invalidated structure group(s) on enactment of ${artifacts.targetEditionDate}`,
        remove: artifacts.droppedGroups,
        add: [],
        restore: null,
        actor: resolvedActor,
        approval: 'approved',
        time: resolvedTime,
        run: resolvedRun,
      };
      gitArchiveService.assertNoPrivateData(cleanupEventObj, 'cleanup_history_event');
      const rawCleanup = encodeJson(cleanupEventObj);
      const cleanupSha = sha256(rawCleanup);
      nextHeadSha = cleanupSha;

      files.push({
        path: `jurisdictions/provincetown/${meta.folder}/history/${cleanupSha}.json`,
        content: rawCleanup,
      });
      const newProvMap = new Map(
        artifacts.provisionsIndex.map((p) => [
          p.blockId,
          {
            block_id: p.blockId,
            provision_num: p.provisionNum,
            owner_num: p.ownerNum,
            kind: p.kind,
            page_num: p.pageNum,
            stream_index: p.streamIndex,
          },
        ])
      );
      cleanupChapters = groupByChapter(
        c,
        artifacts.carriedForwardGroups,
        newProvMap,
        path.join(folderPath, 'structure')
      );
      for (const [key, records] of Object.entries(cleanupChapters)) {
        files.push({
          path: `jurisdictions/provincetown/${meta.folder}/structure/${key}.json`,
          content: encodeJson(records),
        });
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const existingEditions = Array.isArray(manifest.editions) ? [...manifest.editions] : [manifest.edition];
  if (!existingEditions.includes(artifacts.targetEditionDate)) {
    existingEditions.push(artifacts.targetEditionDate);
    existingEditions.sort();
  }

  const nextManifest = {
    ...manifest,
    head: nextHeadSha,
    activeEdition: artifacts.isEffectiveNow
      ? artifacts.targetEditionDate
      : manifest.activeEdition || manifest.edition,
    editions: existingEditions,
  };
  gitArchiveService.assertNoPrivateData(nextManifest, 'manifest');
  files.push({
    path: `jurisdictions/provincetown/${meta.folder}/manifest.json`,
    content: encodeJson(nextManifest),
  });

  return {
    revisionSha: isCommittedRetry && job.result_revision_sha ? job.result_revision_sha : artifacts.editionMeta.fingerprint,
    headSha: nextHeadSha,
    cleanupEventObj,
    artifacts,
    files,
    expectedHeadSha: nextHeadSha,
    expectedFingerprint: manifest.fingerprint,
    targetEditionDate: artifacts.targetEditionDate,
    expectedEditionStatus: artifacts.editionStatus,
    commitMessage: `Publish enacted amendment for ${c} edition ${artifacts.targetEditionDate}`,
  };
}

async function createVerificationFlagsForPublish(client, {
  workspaceId,
  collectionCode,
  sourceEditionId,
  triggerType,
  triggerRevisionSha = null,
  enactedAmendmentId = null,
  passages = [],
}) {
  if (!passages || passages.length === 0) return;

  const scenRes = await client.query(
    `SELECT rls.id AS scenario_id, rls.cited_provisions_json, rla.id AS assessment_id
     FROM rule_lab_scenarios rls
     LEFT JOIN rule_lab_assessments rla
       ON rla.scenario_id = rls.id
     WHERE rls.workspace_id = $1`,
    [workspaceId]
  );

  for (const p of passages) {
    const matching = [];
    if (p.provisionNum) {
      for (const s of scenRes.rows) {
        const cited = Array.isArray(s.cited_provisions_json) ? s.cited_provisions_json : [];
        const hit = cited.some((c) => {
          const anchor = c && typeof c.anchorKey === 'string' ? c.anchorKey.trim() : '';
          return anchor && (anchor === p.provisionNum || anchor.startsWith(`${p.provisionNum}(`));
        });
        if (hit) matching.push(s);
      }
    }

    if (matching.length === 0) {
      await client.query(
        `INSERT INTO verification_flags (
           workspace_id, collection_code, source_edition_id, provision_num, block_id,
           trigger_type, trigger_revision_sha, enacted_amendment_id,
           scenario_id, assessment_id, status, reason
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, 'flagged', $9)`,
        [
          workspaceId || null,
          collectionCode,
          sourceEditionId,
          p.provisionNum || null,
          p.blockId || null,
          triggerType,
          triggerRevisionSha,
          enactedAmendmentId,
          p.reason || `Passage changed by ${triggerType}`,
        ]
      );
    } else {
      for (const m of matching) {
        await client.query(
          `INSERT INTO verification_flags (
             workspace_id, collection_code, source_edition_id, provision_num, block_id,
             trigger_type, trigger_revision_sha, enacted_amendment_id,
             scenario_id, assessment_id, status, reason
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'flagged', $11)`,
          [
            workspaceId || null,
            collectionCode,
            sourceEditionId,
            p.provisionNum || null,
            p.blockId || null,
            triggerType,
            triggerRevisionSha,
            enactedAmendmentId,
            m.scenario_id,
            m.assessment_id || null,
            p.reason || `Passage changed by ${triggerType}`,
          ]
        );
      }
    }
  }
}

async function finalizeVerifiedJob(client, {
  job,
  prepared,
  verifyUrl,
  config,
}) {
  const lockedJobRes = await client.query('SELECT * FROM publication_jobs WHERE id = $1 FOR UPDATE', [
    job.id,
  ]);
  const lockedJob = lockedJobRes.rows[0];
  if (!lockedJob) {
    throw httpError(404, 'JOB_NOT_FOUND', 'Publication job not found');
  }

  await client.query(
    `UPDATE publication_jobs
     SET status = 'verified',
         committed_unverified = false,
         verified_url = $2,
         verified_at = now(),
         error_code = NULL,
         error_message = NULL,
         updated_at = now()
     WHERE id = $1`,
    [job.id, verifyUrl]
  );

  if (job.target_type === 'structure') {
    const subRes = await client.query('SELECT * FROM structure_submissions WHERE id = $1 FOR UPDATE', [
      job.submission_id,
    ]);
    const submission = subRes.rows[0];
    const newHeadSha = job.result_revision_sha;

    await client.query(
      'UPDATE source_editions SET published_head_sha = $2 WHERE id = $1',
      [job.source_edition_id, newHeadSha]
    );
    await client.query(
      `UPDATE public_editions
       SET published_head_sha = $2,
           git_commit = COALESCE($3, git_commit)
       WHERE source_edition_id = $1`,
      [job.source_edition_id, newHeadSha, job.result_git_commit]
    );
    await client.query(
      `UPDATE structure_submissions
       SET status = 'published', updated_at = now()
       WHERE id = $1`,
      [submission.id]
    );

    // Cross-document base advance invalidation
    await client.query(
      `UPDATE structure_submissions
       SET status = 'invalidated',
           invalidation_reason = 'base_advanced',
           updated_at = now()
       WHERE collection_code = $1
         AND id <> $2
         AND status IN ('pending_review', 'approved')
         AND base_public_revision_sha IS DISTINCT FROM $3`,
      [job.collection_code, submission.id, newHeadSha]
    );

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, document_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id,
         metadata, revision_sha, git_commit
       ) VALUES (
         'published_editorial', $1, $2, $3,
         $4, $5, 'published_revision', 'source_edition', $3,
         $6::jsonb, $7, $8
       )
       ON CONFLICT (source_edition_id, revision_sha)
         WHERE event_category = 'published_editorial' AND revision_sha IS NOT NULL
         DO NOTHING`,
      [
        job.workspace_id,
        submission.document_id,
        job.source_edition_id,
        job.actor_user_id,
        job.actor_label,
        JSON.stringify({
          base: prepared.eventObj.base,
          approval: 'approved',
          note: prepared.eventObj.note,
          remove: prepared.eventObj.remove,
          add: prepared.eventObj.add,
          restore: prepared.eventObj.restore,
          run: prepared.eventObj.run,
          time: prepared.eventObj.time,
          submissionId: submission.id,
          jobId: job.id,
        }),
        newHeadSha,
        job.result_git_commit,
      ]
    );

    await createVerificationFlagsForPublish(client, {
      workspaceId: job.workspace_id,
      collectionCode: job.collection_code,
      sourceEditionId: job.source_edition_id,
      triggerType: 'structure_publish',
      triggerRevisionSha: newHeadSha,
      passages: prepared.affectedBlocks.map((b) => ({
        ...b,
        reason: `Structure layout updated in ${job.collection_code} revision ${newHeadSha.slice(0, 8)}`,
      })),
    });
  } else {
    const eaRes = await client.query('SELECT * FROM enacted_amendments WHERE id = $1 FOR UPDATE', [
      job.enacted_amendment_id,
    ]);
    const ea = eaRes.rows[0];
    const { artifacts } = prepared;
    const c = artifacts.collectionCode;
    const newSourceEditionId = `${c}:${artifacts.targetEditionDate}`;
    const newHeadSha = prepared.headSha ?? null;
    const manifestFile = prepared.files.find((f) => f.path.endsWith('/manifest.json'));
    const manifestSha256 = manifestFile ? sha256(manifestFile.content) : sha256(newSourceEditionId);

    if (artifacts.isEffectiveNow) {
      await client.query(
        'UPDATE source_editions SET is_current_public = false WHERE collection_code = $1 AND is_current_public = true',
        [c]
      );
      await client.query(
        `UPDATE public_editions
         SET edition_status = 'superseded'
         WHERE collection_code = $1 AND edition_status = 'effective'`,
        [c]
      );
      await client.query(
        `UPDATE structure_submissions
         SET status = 'invalidated',
             invalidation_reason = 'edition_superseded',
             updated_at = now()
         WHERE collection_code = $1
           AND source_edition_id <> $2
           AND status IN ('pending_review', 'approved')`,
        [c, newSourceEditionId]
      );
    }

    const baseSeRes = await client.query('SELECT * FROM source_editions WHERE id = $1', [
      ea.base_source_edition_id,
    ]);
    const baseSe = baseSeRes.rows[0];

    await client.query(
      `INSERT INTO source_editions (
         id, collection_code, folder, title, edition_date, pdf_filename,
         pdf_sha256, fingerprint, aliases, published_head_sha, is_current_public
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
       ON CONFLICT (id) DO NOTHING`,
      [
        newSourceEditionId,
        c,
        artifacts.folder,
        artifacts.editionMeta.title,
        artifacts.targetEditionDate,
        artifacts.editionMeta.pdfFilename,
        artifacts.editionMeta.pdfSha256,
        artifacts.editionMeta.fingerprint,
        JSON.stringify(artifacts.editionMeta.aliases),
        newHeadSha,
        artifacts.isEffectiveNow,
      ]
    );

    const existingProvCount = (
      await client.query('SELECT COUNT(*)::int AS cnt FROM provisions WHERE source_edition_id = $1', [
        newSourceEditionId,
      ])
    ).rows[0].cnt;

    if (existingProvCount === 0 && artifacts.working.length > 0) {
      const batchSize = 250;
      for (let offset = 0; offset < artifacts.working.length; offset += batchSize) {
        const end = Math.min(offset + batchSize, artifacts.working.length);
        const values = [];
        const placeholders = [];
        let pIdx = 1;
        for (let i = offset; i < end; i += 1) {
          const w = artifacts.working[i];
          const idxEntry = artifacts.provisionsIndex[i];
          const tuple = artifacts.regRows[i];
          placeholders.push(
            `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}::jsonb)`
          );
          values.push(
            newSourceEditionId,
            c,
            w.blockId,
            w.provisionNum,
            w.ownerNum,
            w.kind || '',
            w.pageNum,
            i,
            w.text,
            idxEntry.textSha256,
            JSON.stringify(tuple)
          );
        }
        await client.query(
          `INSERT INTO provisions (
             source_edition_id, collection_code, block_id, provision_num, owner_num,
             kind, page_num, stream_index, text_content, text_sha256, original_tuple_json
           ) VALUES ${placeholders.join(', ')}
           ON CONFLICT (source_edition_id, block_id) DO NOTHING`,
          values
        );
      }
    }

    const basePubRes = await client.query('SELECT id FROM public_editions WHERE source_edition_id = $1 LIMIT 1', [
      baseSe.id,
    ]);
    const parentPublicEditionId = basePubRes.rows[0] ? basePubRes.rows[0].id : null;
    const pubEvidence = {
      folder: artifacts.folder,
      printedIndexes: artifacts.editionMeta.printedIndexes,
      topics: artifacts.editionMeta.topics,
      enactingAuthority: artifacts.editionMeta.enactingAuthority,
      renumberAliases: artifacts.renumberAliases,
      priorLinks: artifacts.priorLinks,
    };

    await client.query(
      `INSERT INTO public_editions (
         id, collection_code, source_edition_id, parent_edition_id, edition_date,
         approval_date, effective_date, edition_status, redistribution_status,
         title, source_url, retrieved_at, pdf_sha256, fingerprint,
         manifest_sha256, published_head_sha, git_commit, source_evidence_json
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13, $14,
         $15, $16, $17, $18::jsonb
       )
       ON CONFLICT (id) DO NOTHING`,
      [
        newSourceEditionId,
        c,
        newSourceEditionId,
        parentPublicEditionId,
        artifacts.targetEditionDate,
        artifacts.approvalDate,
        artifacts.effectiveDate,
        artifacts.editionStatus,
        artifacts.redistributionStatus,
        artifacts.editionMeta.title,
        artifacts.editionMeta.sourceUrl || '',
        artifacts.editionMeta.retrievedAt || null,
        artifacts.editionMeta.pdfSha256,
        artifacts.editionMeta.fingerprint,
        manifestSha256,
        newHeadSha,
        job.result_git_commit,
        JSON.stringify(pubEvidence),
      ]
    );

    const provRowsDb = await client.query(
      'SELECT id, block_id, text_content FROM provisions WHERE source_edition_id = $1 ORDER BY stream_index ASC',
      [newSourceEditionId]
    );
    const provIdByBlock = new Map(provRowsDb.rows.map((r) => [r.block_id, r.id]));
    const archivePath = PROSE_ALLOWED_STATUSES.has(artifacts.redistributionStatus)
      ? `editions/${artifacts.targetEditionDate}/provisions.json`
      : `editions/${artifacts.targetEditionDate}/provisions-index.json`;
    const includeProse = PROSE_ALLOWED_STATUSES.has(artifacts.redistributionStatus);

    const existingVerCnt = (
      await client.query('SELECT COUNT(*)::int AS cnt FROM public_provision_versions WHERE public_edition_id = $1', [
        newSourceEditionId,
      ])
    ).rows[0].cnt;

    if (existingVerCnt === 0 && artifacts.provisionsIndex.length > 0) {
      const batchSize = 250;
      for (let offset = 0; offset < artifacts.provisionsIndex.length; offset += batchSize) {
        const end = Math.min(offset + batchSize, artifacts.provisionsIndex.length);
        const values = [];
        const placeholders = [];
        let pIdx = 1;
        for (let i = offset; i < end; i += 1) {
          const idxEntry = artifacts.provisionsIndex[i];
          const prose = artifacts.provisions[i];
          placeholders.push(
            `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}::jsonb, $${pIdx++})`
          );
          values.push(
            newSourceEditionId,
            provIdByBlock.get(idxEntry.blockId) || null,
            c,
            idxEntry.blockId,
            idxEntry.provisionNum,
            idxEntry.ownerNum,
            idxEntry.kind || '',
            idxEntry.pageNum,
            idxEntry.streamIndex,
            idxEntry.textSha256,
            includeProse ? prose.text : null,
            JSON.stringify(idxEntry.citationRefs || []),
            archivePath
          );
        }
        await client.query(
          `INSERT INTO public_provision_versions (
             public_edition_id, provision_id, collection_code, block_id,
             provision_num, owner_num, kind, page_num, stream_index,
             text_sha256, text_content, citation_refs_json, archive_path
           ) VALUES ${placeholders.join(', ')}
           ON CONFLICT (public_edition_id, block_id) DO NOTHING`,
          values
        );
      }
    }

    await client.query(
      `UPDATE enacted_amendments
       SET certification_status = 'published', updated_at = now()
       WHERE id = $1`,
      [ea.id]
    );

    if (prepared.cleanupEventObj && newHeadSha) {
      await client.query(
        `INSERT INTO editorial_events (
           event_category, workspace_id, source_edition_id,
           actor_user_id, actor_label, action, target_type, target_id,
           metadata, revision_sha, git_commit
         ) VALUES (
           'published_editorial', $1, $2,
           $3, $4, 'published_revision', 'source_edition', $2,
           $5::jsonb, $6, $7
         )
         ON CONFLICT (source_edition_id, revision_sha)
           WHERE event_category = 'published_editorial' AND revision_sha IS NOT NULL
           DO NOTHING`,
        [
          job.workspace_id,
          newSourceEditionId,
          job.actor_user_id,
          job.actor_label,
          JSON.stringify(prepared.cleanupEventObj),
          newHeadSha,
          job.result_git_commit,
        ]
      );
    }

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, source_edition_id,
         actor_user_id, actor_label, action, target_type, target_id,
         metadata, revision_sha, git_commit
       ) VALUES (
         'legislative_enactment', $1, $2,
         $3, $4, 'enacted_amendment_published', 'enacted_amendment', $5,
         $6::jsonb, $7, $8
       )
       ON CONFLICT (target_id)
         WHERE event_category = 'legislative_enactment' AND target_id IS NOT NULL
         DO NOTHING`,
      [
        job.workspace_id,
        newSourceEditionId,
        job.actor_user_id,
        job.actor_label,
        ea.id,
        JSON.stringify({
          collectionCode: c,
          targetEditionDate: artifacts.targetEditionDate,
          approvalDate: artifacts.approvalDate,
          effectiveDate: artifacts.effectiveDate,
          editionStatus: artifacts.editionStatus,
          enactingAuthority: ea.enacting_authority,
          voteRecord: ea.vote_record || '',
          sourceEvidence: ea.source_evidence_json || {},
          adoptedDigest: ea.adopted_digest,
          renumberAliases: artifacts.renumberAliases,
          priorLinks: artifacts.priorLinks,
          jobId: job.id,
        }),
        job.result_revision_sha,
        job.result_git_commit,
      ]
    );

    const flagPassages = [...artifacts.affectedPassages];
    for (const dropped of artifacts.droppedGroups) {
      for (const bid of dropped.children || []) {
        flagPassages.push({
          blockId: bid,
          provisionNum: dropped.parent || null,
          reason: `Structure group dropped on enactment of ${artifacts.targetEditionDate} because underlying passage changed`,
        });
      }
    }

    await createVerificationFlagsForPublish(client, {
      workspaceId: job.workspace_id,
      collectionCode: c,
      sourceEditionId: newSourceEditionId,
      triggerType: 'legislative_enactment',
      triggerRevisionSha: job.result_revision_sha,
      enactedAmendmentId: ea.id,
      passages: flagPassages,
    });
  }

  const finalRes = await client.query('SELECT * FROM publication_jobs WHERE id = $1', [job.id]);
  return finalRes.rows[0];
}

async function deployAndVerifyJob({
  pool,
  config,
  job,
  prepared,
  requestOrigin = null,
  outDir = null,
  fetchImpl = globalThis.fetch,
  verifyHook = null,
}) {
  await pool.query(
    `UPDATE publication_jobs
     SET status = 'deploying', updated_at = now()
     WHERE id = $1`,
    [job.id]
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-pub-build-'));
  let readerSwap = null;
  try {
    const privateStrings = await collectWorkspacePrivateStrings(pool, job.workspace_id);
    const jurDir = path.join(tmpDir, 'jurisdictions', 'provincetown');

    if (config.publish.mode === 'local_git' && config.publish.localGitDir) {
      const exported = gitPublisher.exportArchiveFromLocalGit({
        config,
        commitSha: job.result_git_commit,
        destRootDir: tmpDir,
      });
      if (!exported) {
        await withTransaction(pool, async (client) => {
          await reconstructArchiveDirFromDb(client, jurDir, config, prepared.files);
        });
      }
    } else {
      await withTransaction(pool, async (client) => {
        await reconstructArchiveDirFromDb(client, jurDir, config, prepared.files);
      });
    }

    readerSwap = buildAndSwapReader({
      config,
      jurisdictionDir: jurDir,
      outDir,
      privateStrings,
    });

    if (typeof verifyHook === 'function') {
      await verifyHook({ job, prepared, outDir: readerSwap.outDir });
    }

    const { verifyUrl } = await verifyPublicReaderHttp({
      config,
      requestOrigin,
      job,
      expected: prepared,
      privateStrings,
      fetchImpl,
    });

    const verifiedRow = await withTransaction(pool, async (client) =>
      finalizeVerifiedJob(client, { job, prepared, verifyUrl, config })
    );
    return verifiedRow;
  } catch (err) {
    if (readerSwap) {
      try {
        readerSwap.restoreBackup();
      } catch {
        // Ignore restore errors
      }
    }
    const errCode = err && err.code ? String(err.code) : 'DEPLOY_VERIFY_FAILED';
    const errMessage = err && err.message ? String(err.message).slice(0, 1000) : 'Deployment verification failed';
    const failedRes = await pool.query(
      `UPDATE publication_jobs
       SET status = 'failed',
           committed_unverified = true,
           error_code = $2,
           error_message = $3,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [job.id, errCode, errMessage]
    );
    return failedRes.rows[0];
  } finally {
    if (readerSwap) {
      readerSwap.cleanup();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function prepareArtifactsForExistingJob(client, { job, config, user }) {
  if (job.target_type === 'structure') {
    const subRes = await client.query('SELECT * FROM structure_submissions WHERE id = $1', [
      job.submission_id,
    ]);
    const submission = subRes.rows[0];
    const seRes = await client.query('SELECT * FROM source_editions WHERE id = $1', [
      job.source_edition_id,
    ]);
    const sourceEdition = seRes.rows[0];
    return prepareStructureCommitArtifacts(client, {
      submission,
      sourceEdition,
      config,
      user,
      job,
      jobId: job.id,
      jobCreatedAt: job.created_at,
      actorLabel: job.actor_label,
    });
  }
  const eaRes = await client.query('SELECT * FROM enacted_amendments WHERE id = $1', [
    job.enacted_amendment_id,
  ]);
  const enactedAmendment = eaRes.rows[0];
  const seRes = await client.query('SELECT * FROM source_editions WHERE id = $1', [
    enactedAmendment.base_source_edition_id,
  ]);
  const baseSourceEdition = seRes.rows[0];
  return prepareAmendmentCommitArtifacts(client, {
    enactedAmendment,
    baseSourceEdition,
    config,
    user,
    job,
    jobId: job.id,
    jobCreatedAt: job.created_at,
    actorLabel: job.actor_label,
  });
}

async function listPublicationJobs({
  pool,
  workspaceService = defaultWorkspaceService,
  userId,
  workspaceId = null,
  collectionCode = null,
  status = null,
  targetType = null,
}) {
  if (collectionCode) {
    if (!VALID_COLLECTIONS.has(collectionCode)) {
      throw httpError(400, 'INVALID_COLLECTION', 'Invalid collectionCode');
    }
  } else {
    collectionCode = null;
  }
  if (status) {
    if (!VALID_JOB_STATUSES.has(status)) {
      throw httpError(400, 'INVALID_STATUS', 'Invalid publication status');
    }
  } else {
    status = null;
  }
  if (targetType) {
    if (!VALID_TARGET_TYPES.has(targetType)) {
      throw httpError(400, 'INVALID_TARGET_TYPE', 'Invalid targetType');
    }
  } else {
    targetType = null;
  }

  if (workspaceId) {
    assertUuid(workspaceId, 'workspaceId');
    const membership = await workspaceService.getMembership(workspaceId, userId, { pool });
    if (!membership) {
      throw httpError(403, 'ACCESS_DENIED', 'Access denied');
    }
  } else {
    workspaceId = null;
  }

  const params = [userId];
  const conditions = [
    `EXISTS (
      SELECT 1 FROM workspace_memberships wm
      WHERE wm.workspace_id = pj.workspace_id AND wm.user_id = $1
    )`,
  ];
  if (workspaceId) {
    params.push(workspaceId);
    conditions.push(`pj.workspace_id = $${params.length}`);
  }
  if (collectionCode) {
    params.push(collectionCode);
    conditions.push(`pj.collection_code = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`pj.status = $${params.length}`);
  }
  if (targetType) {
    params.push(targetType);
    conditions.push(`pj.target_type = $${params.length}`);
  }

  const res = await pool.query(
    `SELECT pj.*
     FROM publication_jobs pj
     WHERE ${conditions.join(' AND ')}
     ORDER BY pj.created_at DESC`,
    params
  );

  return {
    jobs: res.rows.map(formatJob),
  };
}

async function getPublicationJob({
  pool,
  workspaceService = defaultWorkspaceService,
  userId,
  jobId,
}) {
  assertUuid(jobId, 'jobId');
  const res = await pool.query('SELECT * FROM publication_jobs WHERE id = $1 LIMIT 1', [jobId]);
  if (res.rowCount === 0) {
    throw httpError(404, 'JOB_NOT_FOUND', 'Publication job not found');
  }
  const job = res.rows[0];
  const membership = await workspaceService.getMembership(job.workspace_id, userId, { pool });
  if (!membership) {
    throw httpError(403, 'ACCESS_DENIED', 'Access denied');
  }
  return {
    job: formatJob(job),
  };
}

async function validateStructurePublishPreconditions(
  client,
  {
    submission,
    document,
    sourceEdition,
    membership,
    user,
    expectedBaseSha = undefined,
    workspaceService = defaultWorkspaceService,
  }
) {
  if (!workspaceService.hasCapability(membership, 'public_release', submission.collection_code)) {
    throw httpError(403, 'ACCESS_DENIED', 'Missing public_release capability for this collection');
  }
  const policy = workspaceService.resolveCollectionPolicy(
    membership.release_policy,
    submission.collection_code
  );
  if (Array.isArray(policy.publishRoles) && !policy.publishRoles.includes(membership.role)) {
    throw httpError(
      403,
      'ROLE_RESTRICTED',
      `Workspace collection policy restricts publishing to roles: ${policy.publishRoles.join(', ')}`
    );
  }

  if (submission.status !== 'approved') {
    throw httpError(
      409,
      'SUBMISSION_NOT_APPROVED',
      `Submission must be approved before publishing (current status: "${submission.status}")`
    );
  }

  const recomputedDigest = submissionService.computeSubmissionDigest({
    sourceEditionId: submission.source_edition_id,
    basePublicRevisionSha: submission.base_public_revision_sha ?? null,
    overlayGroups: submission.overlay_groups_json,
    patch: submission.patch_json,
    proposedNote: submission.proposed_note,
    restoreTargetSha: submission.restore_target_sha ?? null,
  });
  if (recomputedDigest !== submission.submission_digest) {
    throw httpError(409, 'DIGEST_MISMATCH', 'Submission digest verification failed');
  }

  if (document && document.current_revision_id !== submission.document_revision_id) {
    throw httpError(409, 'DRAFT_CHANGED', 'Draft has changed since submission; resubmit before publishing');
  }

  if (!sourceEdition.is_current_public) {
    throw httpError(409, 'EDITION_SUPERSEDED', 'Source edition is no longer the effective public edition');
  }
  const pubEdRes = await client.query(
    'SELECT edition_status FROM public_editions WHERE source_edition_id = $1 LIMIT 1',
    [sourceEdition.id]
  );
  if (pubEdRes.rowCount > 0 && pubEdRes.rows[0].edition_status !== 'effective') {
    throw httpError(409, 'EDITION_SUPERSEDED', 'Source edition is no longer the effective public edition');
  }

  const currentHead = sourceEdition.published_head_sha ?? null;
  if ((submission.base_public_revision_sha ?? null) !== currentHead) {
    throw httpError(409, 'BASE_ADVANCED', 'Public base revision has advanced; reconcile and resubmit');
  }
  if (expectedBaseSha !== undefined && (expectedBaseSha ?? null) !== currentHead) {
    throw httpError(409, 'EXPECTED_BASE_MISMATCH', 'Public base revision changed since confirmation');
  }

  const revRes = await client.query(
    'SELECT actor_user_id FROM document_revisions WHERE id = $1 LIMIT 1',
    [submission.document_revision_id]
  );
  const revActorId = revRes.rowCount > 0 ? revRes.rows[0].actor_user_id : null;
  if (policy.requireSeparatePublisher) {
    if (
      user.id === submission.decided_by ||
      user.id === submission.submitted_by ||
      (revActorId && user.id === revActorId)
    ) {
      throw httpError(
        403,
        'SEPARATION_OF_DUTIES',
        'Workspace release policy requires a publisher separate from the submitter, author, and approver'
      );
    }
  }
  return { currentHead, policy };
}

async function validateAmendmentPublishPreconditions(
  client,
  { ea, baseSourceEdition, membership, user, expectedBaseSha = undefined, workspaceService = defaultWorkspaceService }
) {
  if (!workspaceService.hasCapability(membership, 'publish_amendment', ea.collection_code)) {
    throw httpError(403, 'ACCESS_DENIED', 'Missing publish_amendment capability for this collection');
  }
  const policy = workspaceService.resolveCollectionPolicy(
    membership.release_policy,
    ea.collection_code
  );
  if (Array.isArray(policy.publishRoles) && !policy.publishRoles.includes(membership.role)) {
    throw httpError(
      403,
      'ROLE_RESTRICTED',
      `Workspace collection policy restricts publishing to roles: ${policy.publishRoles.join(', ')}`
    );
  }

  if (ea.certification_status !== 'certified') {
    throw httpError(
      409,
      'AMENDMENT_NOT_CERTIFIED',
      `Enacted amendment must be certified before publishing (current status: "${ea.certification_status}")`
    );
  }

  await enactedAmendmentService.verifyCertificationPreconditions(client, ea);

  const targetDate = enactedAmendmentService.formatDateCol(ea.target_edition_date);
  const collisionRes = await client.query(
    'SELECT 1 FROM public_editions WHERE collection_code = $1 AND edition_date = $2 LIMIT 1',
    [ea.collection_code, targetDate]
  );
  if (collisionRes.rowCount > 0) {
    throw httpError(
      409,
      'EDITION_ALREADY_EXISTS',
      `A public edition for ${ea.collection_code} on ${targetDate} already exists`
    );
  }

  if (policy.requireSeparatePublisher && user.id === ea.certified_by) {
    throw httpError(
      403,
      'SEPARATION_OF_DUTIES',
      'Workspace release policy requires a publisher separate from the amendment certifier'
    );
  }

  const currentHead = baseSourceEdition.published_head_sha ?? null;
  if (expectedBaseSha !== undefined && (expectedBaseSha ?? null) !== currentHead) {
    throw httpError(409, 'EXPECTED_BASE_MISMATCH', 'Base edition head changed since confirmation');
  }
  return { currentHead, policy };
}

function workspaceServiceOrDefault() {
  return defaultWorkspaceService;
}

async function publishTarget({
  pool,
  config,
  workspaceService = defaultWorkspaceService,
  user,
  body,
  requestOrigin = null,
  wait = false,
  outDir = null,
  fetchImpl = globalThis.fetch,
  verifyHook = null,
}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'INVALID_BODY', 'Request body must be a JSON object');
  }
  const caps = gitPublisher.getCapabilities(config);
  if (!caps.configured) {
    throw httpError(503, 'PUBLISH_NOT_CONFIGURED', caps.reason);
  }

  const targetType = body.targetType || (body.enactedAmendmentId ? 'amendment' : 'structure');
  if (!VALID_TARGET_TYPES.has(targetType)) {
    throw httpError(400, 'INVALID_TARGET_TYPE', 'targetType must be "structure" or "amendment"');
  }

  const targetId =
    targetType === 'structure'
      ? assertUuid(body.submissionId, 'submissionId')
      : assertUuid(body.enactedAmendmentId, 'enactedAmendmentId');

  const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  if (!idempotencyKey || idempotencyKey.length > MAX_IDEMPOTENCY_LEN) {
    throw httpError(400, 'INVALID_IDEMPOTENCY_KEY', 'idempotencyKey is required (1 to 200 characters)');
  }

  if (body.confirmed === false) {
    throw httpError(422, 'CONFIRMATION_REQUIRED', 'Explicit publication confirmation is required');
  }

  const expectedBaseSha = body.expectedBaseSha;
  const expectedGitCommit = body.expectedGitCommit;

  // Check remote/local git HEAD commit before taking DB write locks
  const currentGitCommit = await gitPublisher.getHeadCommit(config, { fetchImpl });
  if (
    expectedGitCommit !== undefined &&
    expectedGitCommit !== null &&
    expectedGitCommit !== currentGitCommit
  ) {
    throw httpError(
      409,
      'GIT_HEAD_CONFLICT',
      'Public repository commit head has advanced; reload before publishing'
    );
  }

  const txResult = await withTransaction(pool, async (client) => {
    // Check idempotency across user's workspaces first by target
    if (targetType === 'structure') {
      const subPre = await client.query('SELECT id, workspace_id, document_id FROM structure_submissions WHERE id = $1', [
        targetId,
      ]);
      if (subPre.rowCount === 0) {
        throw httpError(404, 'SUBMISSION_NOT_FOUND', 'Submission not found');
      }
      const { workspace_id: workspaceId, document_id: docId } = subPre.rows[0];
      const membership = await workspaceService.getMembership(workspaceId, user.id, { client });
      if (!membership) {
        throw httpError(403, 'ACCESS_DENIED', 'Access denied');
      }

      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `pub:${workspaceId}:structure:${idempotencyKey}`,
      ]);
      const dupRes = await client.query(
        `SELECT * FROM publication_jobs
         WHERE workspace_id = $1 AND target_type = 'structure' AND idempotency_key = $2
         LIMIT 1`,
        [workspaceId, idempotencyKey]
      );
      if (dupRes.rowCount > 0) {
        return { idempotent: true, job: dupRes.rows[0] };
      }

      // Lock order: documents -> structure_submissions -> source_editions -> publication_jobs
      let document = null;
      if (docId) {
        const dRes = await client.query('SELECT * FROM documents WHERE id = $1 FOR UPDATE', [docId]);
        document = dRes.rows[0] || null;
      }
      const subRes = await client.query('SELECT * FROM structure_submissions WHERE id = $1 FOR UPDATE', [
        targetId,
      ]);
      const submission = subRes.rows[0];

      const seRes = await client.query('SELECT * FROM source_editions WHERE id = $1 FOR UPDATE', [
        submission.source_edition_id,
      ]);
      if (seRes.rowCount === 0) {
        throw httpError(404, 'SOURCE_EDITION_NOT_FOUND', 'Source edition not found');
      }
      const sourceEdition = seRes.rows[0];

      const { currentHead } = await validateStructurePublishPreconditions(client, {
        submission,
        document,
        sourceEdition,
        membership,
        user,
        expectedBaseSha,
        workspaceService,
      });

      const inflight = await client.query(
        `SELECT id FROM publication_jobs
         WHERE collection_code = $1 AND status IN ('queued', 'committed', 'deploying')
         LIMIT 1`,
        [submission.collection_code]
      );
      if (inflight.rowCount > 0) {
        throw httpError(409, 'PUBLISH_IN_FLIGHT', 'Another publication is already in progress for this collection');
      }

      const jobId = crypto.randomUUID();
      const jobCreatedAt = new Date();
      const actorLabel = sanitizeNonPiiLabel(user.displayName || user.display_name, 'Town Publisher');
      const prepared = await prepareStructureCommitArtifacts(client, {
        submission,
        sourceEdition,
        config,
        user,
        jobId,
        jobCreatedAt,
        actorLabel,
      });

      const insJob = await client.query(
        `INSERT INTO publication_jobs (
           id, workspace_id, collection_code, source_edition_id, target_type,
           submission_id, enacted_amendment_id, actor_user_id, actor_label,
           idempotency_key, expected_base_sha, expected_git_commit,
           target_digest, status, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, 'structure',
           $5, NULL, $6, $7,
           $8, $9, $10,
           $11, 'queued', $12, $12
         )
         RETURNING *`,
        [
          jobId,
          workspaceId,
          submission.collection_code,
          submission.source_edition_id,
          submission.id,
          user.id,
          actorLabel,
          idempotencyKey,
          currentHead,
          currentGitCommit,
          submission.submission_digest,
          jobCreatedAt,
        ]
      );

      return { idempotent: false, job: insJob.rows[0], prepared };
    }

    // targetType === 'amendment'
    const eaPre = await client.query('SELECT id, workspace_id FROM enacted_amendments WHERE id = $1', [
      targetId,
    ]);
    if (eaPre.rowCount === 0) {
      throw httpError(404, 'ENACTED_AMENDMENT_NOT_FOUND', 'Enacted amendment not found');
    }
    const workspaceId = eaPre.rows[0].workspace_id;
    const membership = await workspaceService.getMembership(workspaceId, user.id, { client });
    if (!membership) {
      throw httpError(403, 'ACCESS_DENIED', 'Access denied');
    }

    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `pub:${workspaceId}:amendment:${idempotencyKey}`,
    ]);
    const dupRes = await client.query(
      `SELECT * FROM publication_jobs
       WHERE workspace_id = $1 AND target_type = 'amendment' AND idempotency_key = $2
       LIMIT 1`,
      [workspaceId, idempotencyKey]
    );
    if (dupRes.rowCount > 0) {
      return { idempotent: true, job: dupRes.rows[0] };
    }

    const eaRes = await client.query('SELECT * FROM enacted_amendments WHERE id = $1 FOR UPDATE', [
      targetId,
    ]);
    const ea = eaRes.rows[0];
    const seRes = await client.query('SELECT * FROM source_editions WHERE id = $1 FOR UPDATE', [
      ea.base_source_edition_id,
    ]);
    const baseSourceEdition = seRes.rows[0];

    const { currentHead } = await validateAmendmentPublishPreconditions(client, {
      ea,
      baseSourceEdition,
      membership,
      user,
      expectedBaseSha,
      workspaceService,
    });

    const inflight = await client.query(
      `SELECT id FROM publication_jobs
       WHERE collection_code = $1 AND status IN ('queued', 'committed', 'deploying')
       LIMIT 1`,
      [ea.collection_code]
    );
    if (inflight.rowCount > 0) {
      throw httpError(409, 'PUBLISH_IN_FLIGHT', 'Another publication is already in progress for this collection');
    }

    const jobId = crypto.randomUUID();
    const jobCreatedAt = new Date();
    const actorLabel = sanitizeNonPiiLabel(user.displayName || user.display_name, 'Town Publisher');
    const prepared = await prepareAmendmentCommitArtifacts(client, {
      enactedAmendment: ea,
      baseSourceEdition,
      config,
      user,
      jobId,
      jobCreatedAt,
      actorLabel,
    });

    const insJob = await client.query(
      `INSERT INTO publication_jobs (
         id, workspace_id, collection_code, source_edition_id, target_type,
         submission_id, enacted_amendment_id, actor_user_id, actor_label,
         idempotency_key, expected_base_sha, expected_git_commit,
         target_digest, status, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, 'amendment',
         NULL, $5, $6, $7,
         $8, $9, $10,
         $11, 'queued', $12, $12
       )
       RETURNING *`,
      [
        jobId,
        workspaceId,
        ea.collection_code,
        ea.base_source_edition_id,
        ea.id,
        user.id,
        actorLabel,
        idempotencyKey,
        currentHead,
        currentGitCommit,
        ea.adopted_digest,
        jobCreatedAt,
      ]
    );

    return { idempotent: false, job: insJob.rows[0], prepared };
  });

  if (txResult.idempotent) {
    return {
      status: 200,
      body: { job: formatJob(txResult.job) },
    };
  }

  let job = txResult.job;
  const { prepared } = txResult;

  // Step 2: Commit to Git (still synchronous before returning 202/201 so conflicts/credential failures return immediately)
  let commitResult;
  try {
    commitResult = await gitPublisher.commitFiles({
      config,
      expectedGitCommit: job.expected_git_commit,
      files: prepared.files,
      commitMessage: prepared.commitMessage,
      authorName: sanitizeNonPiiLabel(user.displayName || user.display_name, 'Town Publisher'),
      authorEmail: 'lex-publisher@provincetown.local',
      fetchImpl,
    });
  } catch (err) {
    const errStatus = err && err.status ? err.status : 503;
    const errCode = err && err.code ? err.code : 'GIT_COMMIT_FAILED';
    const errMessage = err && err.message ? err.message : 'Git commit failed';
    await pool.query(
      `UPDATE publication_jobs
       SET status = 'failed',
           committed_unverified = false,
           error_code = $2,
           error_message = $3,
           updated_at = now()
       WHERE id = $1`,
      [job.id, errCode, errMessage.slice(0, 1000)]
    );
    throw httpError(errStatus, errCode, errMessage, { jobId: job.id });
  }

  const committedRes = await pool.query(
    `UPDATE publication_jobs
     SET status = 'committed',
         result_revision_sha = $2,
         result_git_commit = $3,
         release_ref = $4,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [job.id, prepared.revisionSha, commitResult.commitSha, commitResult.branch]
  );
  job = committedRes.rows[0];

  const runDeploy = () =>
    deployAndVerifyJob({
      pool,
      config,
      job,
      prepared,
      requestOrigin,
      outDir,
      fetchImpl,
      verifyHook,
    });

  if (config.publish.mode === 'local_git' || wait) {
    const finalJob = await runDeploy();
    return {
      status: 201,
      body: { job: formatJob(finalJob) },
    };
  }

  const bgPromise = runDeploy()
    .catch(() => null)
    .finally(() => {
      activeBackgroundJobs.delete(job.id);
    });
  activeBackgroundJobs.set(job.id, bgPromise);

  return {
    status: 202,
    body: { job: formatJob(job) },
  };
}

async function retryPublicationJob({
  pool,
  config,
  workspaceService = defaultWorkspaceService,
  user,
  jobId,
  requestOrigin = null,
  wait = false,
  outDir = null,
  fetchImpl = globalThis.fetch,
  verifyHook = null,
}) {
  assertUuid(jobId, 'jobId');
  const caps = gitPublisher.getCapabilities(config);
  if (!caps.configured) {
    throw httpError(503, 'PUBLISH_NOT_CONFIGURED', caps.reason);
  }

  const preCheckRes = await pool.query('SELECT committed_unverified, result_git_commit FROM publication_jobs WHERE id = $1 LIMIT 1', [jobId]);
  if (preCheckRes.rowCount === 0) {
    throw httpError(404, 'JOB_NOT_FOUND', 'Publication job not found');
  }
  const needsPreCommit = !preCheckRes.rows[0].committed_unverified || !preCheckRes.rows[0].result_git_commit;
  const currentGitCommit = needsPreCommit ? await gitPublisher.getHeadCommit(config, { fetchImpl }) : null;

  const txResult = await withTransaction(pool, async (client) => {
    // Read job metadata first so we can lock tables in strict deadlock-free order:
    // documents -> structure_submissions -> source_editions -> enacted_amendments -> publication_jobs
    const jMetaRes = await client.query('SELECT * FROM publication_jobs WHERE id = $1 LIMIT 1', [jobId]);
    if (jMetaRes.rowCount === 0) {
      throw httpError(404, 'JOB_NOT_FOUND', 'Publication job not found');
    }
    const jMeta = jMetaRes.rows[0];

    let submission = null;
    let document = null;
    let sourceEdition = null;
    let enactedAmendment = null;

    if (jMeta.target_type === 'structure' && jMeta.submission_id) {
      const subPre = await client.query('SELECT document_id FROM structure_submissions WHERE id = $1', [
        jMeta.submission_id,
      ]);
      const docId = subPre.rows[0]?.document_id || null;
      if (docId) {
        const dRes = await client.query('SELECT * FROM documents WHERE id = $1 FOR UPDATE', [docId]);
        document = dRes.rows[0] || null;
      }
      const sRes = await client.query('SELECT * FROM structure_submissions WHERE id = $1 FOR UPDATE', [
        jMeta.submission_id,
      ]);
      submission = sRes.rows[0] || null;
    }

    const seRes = await client.query('SELECT * FROM source_editions WHERE id = $1 FOR UPDATE', [
      jMeta.source_edition_id,
    ]);
    sourceEdition = seRes.rows[0] || null;

    if (jMeta.target_type === 'amendment' && jMeta.enacted_amendment_id) {
      const eaRes = await client.query('SELECT * FROM enacted_amendments WHERE id = $1 FOR UPDATE', [
        jMeta.enacted_amendment_id,
      ]);
      enactedAmendment = eaRes.rows[0] || null;
    }

    const jRes = await client.query('SELECT * FROM publication_jobs WHERE id = $1 FOR UPDATE', [jobId]);
    const job = jRes.rows[0];

    const membership = await workspaceService.getMembership(job.workspace_id, user.id, { client });
    const reqCap = job.target_type === 'amendment' ? 'publish_amendment' : 'public_release';
    if (!membership || !workspaceService.hasCapability(membership, reqCap, job.collection_code)) {
      throw httpError(403, 'ACCESS_DENIED', 'Access denied');
    }

    if (job.status === 'verified') {
      return { alreadyVerified: true, job };
    }
    if (job.status !== 'failed') {
      throw httpError(409, 'JOB_NOT_RETRYABLE', `Cannot retry job in status "${job.status}"`);
    }

    const inflight = await client.query(
      `SELECT id FROM publication_jobs
       WHERE collection_code = $1 AND id <> $2 AND status IN ('queued', 'committed', 'deploying')
       LIMIT 1`,
      [job.collection_code, job.id]
    );
    if (inflight.rowCount > 0) {
      throw httpError(409, 'PUBLISH_IN_FLIGHT', 'Another publication is already in progress for this collection');
    }

    const isPostCommitRetry = Boolean(job.committed_unverified && job.result_git_commit);
    if (!isPostCommitRetry) {
      if (job.target_type === 'structure') {
        if (!submission || !sourceEdition) {
          throw httpError(404, 'SUBMISSION_NOT_FOUND', 'Submission or source edition not found');
        }
        await validateStructurePublishPreconditions(client, {
          submission,
          document,
          sourceEdition,
          membership,
          user,
          workspaceService,
        });
      } else {
        if (!enactedAmendment || !sourceEdition) {
          throw httpError(404, 'ENACTED_AMENDMENT_NOT_FOUND', 'Enacted amendment or source edition not found');
        }
        await validateAmendmentPublishPreconditions(client, {
          ea: enactedAmendment,
          baseSourceEdition: sourceEdition,
          membership,
          user,
          workspaceService,
        });
      }
    }

    const prepared = await prepareArtifactsForExistingJob(client, { job, config, user });

    const upd = await client.query(
      `UPDATE publication_jobs
       SET status = 'deploying',
           attempts = attempts + 1,
           expected_git_commit = CASE WHEN committed_unverified AND result_git_commit IS NOT NULL THEN expected_git_commit ELSE $2 END,
           error_code = NULL,
           error_message = NULL,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [job.id, isPostCommitRetry ? job.expected_git_commit : currentGitCommit]
    );
    return { alreadyVerified: false, job: upd.rows[0], prepared };
  });

  if (txResult.alreadyVerified) {
    return { status: 200, body: { job: formatJob(txResult.job) } };
  }

  let job = txResult.job;
  const { prepared } = txResult;

  // If the prior attempt failed BEFORE committing to Git, perform the commit now;
  // if committed_unverified is true (commit already exists), DO NOT create a second Git commit!
  if (!job.committed_unverified || !job.result_git_commit) {
    let commitResult;
    try {
      commitResult = await gitPublisher.commitFiles({
        config,
        expectedGitCommit: job.expected_git_commit,
        files: prepared.files,
        commitMessage: prepared.commitMessage,
        authorName: sanitizeNonPiiLabel(user.displayName || user.display_name, 'Town Publisher'),
        authorEmail: 'lex-publisher@provincetown.local',
        fetchImpl,
      });
    } catch (err) {
      const errStatus = err && err.status ? err.status : 503;
      const errCode = err && err.code ? err.code : 'GIT_COMMIT_FAILED';
      const errMessage = err && err.message ? err.message : 'Git commit failed';
      await pool.query(
        `UPDATE publication_jobs
         SET status = 'failed',
             committed_unverified = false,
             error_code = $2,
             error_message = $3,
             updated_at = now()
         WHERE id = $1`,
        [job.id, errCode, errMessage.slice(0, 1000)]
      );
      throw httpError(errStatus, errCode, errMessage, { jobId: job.id });
    }
    const upd = await pool.query(
      `UPDATE publication_jobs
       SET status = 'committed',
           result_revision_sha = $2,
           result_git_commit = $3,
           release_ref = $4,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [job.id, prepared.revisionSha, commitResult.commitSha, commitResult.branch]
    );
    job = upd.rows[0];
  }

  const runDeploy = () =>
    deployAndVerifyJob({
      pool,
      config,
      job,
      prepared,
      requestOrigin,
      outDir,
      fetchImpl,
      verifyHook,
    });

  if (config.publish.mode === 'local_git' || wait) {
    const finalJob = await runDeploy();
    return {
      status: 200,
      body: { job: formatJob(finalJob) },
    };
  }

  const bgPromise = runDeploy()
    .catch(() => null)
    .finally(() => {
      activeBackgroundJobs.delete(job.id);
    });
  activeBackgroundJobs.set(job.id, bgPromise);

  return {
    status: 202,
    body: { job: formatJob(job) },
  };
}

async function recoverOrphanedJobs({ pool, logger = null } = {}) {
  if (!pool) return { recoveredCount: 0, jobs: [] };
  const res = await pool.query(
    `UPDATE publication_jobs
     SET status = 'failed',
         error_code = 'SERVER_RESTARTED',
         error_message = 'Publication interrupted by server restart; safe to retry.',
         updated_at = now()
     WHERE status IN ('queued', 'committed', 'deploying')
     RETURNING id, collection_code, committed_unverified, result_git_commit`
  );
  if (res.rowCount > 0 && logger) {
    logger.warn('Recovered orphaned publication jobs on startup', {
      recoveredCount: res.rowCount,
      jobIds: res.rows.map((r) => r.id),
    });
  }
  return { recoveredCount: res.rowCount, jobs: res.rows };
}

async function syncPublicReaderOnBoot({ pool, config, logger = null, outDir = null, forceRebuild = false } = {}) {
  if (!pool) return { rebuilt: false, reason: 'no_pool' };

  const resolvedOutDir = path.resolve(outDir || config.prototypeOutDir || config.prototypeDir);
  const lexPath = path.join(resolvedOutDir, 'Lex.html');
  const indexPath = path.join(resolvedOutDir, 'index.html');

  let needsRebuild = forceRebuild || !fs.existsSync(lexPath) || !fs.existsSync(indexPath);
  let currentShared = null;
  if (!needsRebuild) {
    try {
      currentShared = extractSharedDataFromHtml(fs.readFileSync(lexPath, 'utf8'));
    } catch {
      needsRebuild = true;
    }
  }

  const dbEdRes = await pool.query(
    `SELECT pe.collection_code, pe.edition_date, pe.edition_status, se.published_head_sha
     FROM public_editions pe
     JOIN source_editions se ON se.id = pe.source_edition_id`
  );

  if (!needsRebuild && currentShared) {
    for (const row of dbEdRes.rows) {
      const edDate = enactedAmendmentService.formatDateCol(row.edition_date);
      const col = currentShared[row.collection_code];
      if (!col) {
        needsRebuild = true;
        break;
      }
      if (row.edition_status === 'effective') {
        if ((col.activeEdition || col.edition) !== edDate) {
          needsRebuild = true;
          break;
        }
        if ((col.head ?? null) !== (row.published_head_sha ?? null)) {
          needsRebuild = true;
          break;
        }
      } else if (!col.editions || !col.editions[edDate] || col.editions[edDate].status !== row.edition_status) {
        needsRebuild = true;
        break;
      }
    }
  }

  if (!needsRebuild && config.publish && config.publish.mode === 'local_git' && config.publish.localGitDir) {
    try {
      const head = await gitPublisher.getHeadCommit(config);
      if (head) {
        const tmpCheck = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-boot-chk-'));
        try {
          if (gitPublisher.exportArchiveFromLocalGit({ config, commitSha: head, destRootDir: tmpCheck })) {
            for (const c of VALID_COLLECTIONS) {
              const mPath = path.join(tmpCheck, 'jurisdictions', 'provincetown', collectionMeta[c].folder, 'manifest.json');
              if (fs.existsSync(mPath)) {
                const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
                if (!currentShared || !currentShared[c] || currentShared[c].head !== m.head || (currentShared[c].activeEdition || currentShared[c].edition) !== (m.activeEdition || m.edition)) {
                  needsRebuild = true;
                  break;
                }
              }
            }
          }
        } finally {
          fs.rmSync(tmpCheck, { recursive: true, force: true });
        }
      }
    } catch {
      // Ignore if local_git repo not initialized yet
    }
  }

  if (!needsRebuild) {
    return { rebuilt: false, reason: 'up_to_date' };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-boot-sync-'));
  let readerSwap = null;
  try {
    const jurDir = path.join(tmpDir, 'jurisdictions', 'provincetown');
    let usedLocalGit = false;
    if (config.publish && config.publish.mode === 'local_git' && config.publish.localGitDir) {
      try {
        const head = await gitPublisher.getHeadCommit(config);
        if (head) {
          usedLocalGit = gitPublisher.exportArchiveFromLocalGit({
            config,
            commitSha: head,
            destRootDir: tmpDir,
          });
        }
      } catch {
        usedLocalGit = false;
      }
    }
    if (!usedLocalGit) {
      await withTransaction(pool, async (client) => {
        await reconstructArchiveDirFromDb(client, jurDir, config);
      });
    } else {
      // Ensure effective edition statuses in DB are reflected even if local_git was not yet updated
      for (const row of dbEdRes.rows) {
        const meta = collectionMeta[row.collection_code];
        if (!meta) continue;
        const folderPath = path.join(jurDir, meta.folder);
        const edDate = enactedAmendmentService.formatDateCol(row.edition_date);
        const edJsonPath = path.join(folderPath, 'editions', edDate, 'edition.json');
        if (fs.existsSync(edJsonPath)) {
          const edMeta = JSON.parse(fs.readFileSync(edJsonPath, 'utf8'));
          if (edMeta.editionStatus !== row.edition_status) {
            edMeta.editionStatus = row.edition_status;
            fs.writeFileSync(edJsonPath, encodeJson(edMeta), 'utf8');
          }
        }
        if (row.edition_status === 'effective') {
          const mPath = path.join(folderPath, 'manifest.json');
          if (fs.existsSync(mPath)) {
            const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
            if (m.activeEdition !== edDate) {
              m.activeEdition = edDate;
              fs.writeFileSync(mPath, encodeJson(m), 'utf8');
            }
          }
        }
      }
    }

    readerSwap = buildAndSwapReader({
      config,
      jurisdictionDir: jurDir,
      outDir: resolvedOutDir,
    });
    if (logger) {
      logger.info('Synchronized public reader artifacts on boot', { outDir: resolvedOutDir, usedLocalGit });
    }
    return { rebuilt: true, outDir: resolvedOutDir };
  } finally {
    if (readerSwap) readerSwap.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function ensureEffectiveEditionsActivated({
  pool,
  config,
  logger = null,
  skipRebuild = false,
  outDir = null,
} = {}) {
  if (!pool) return { activated: [] };
  const todayDate = getEffectiveTodayDate(config);

  const dueRes = await pool.query(
    `SELECT id FROM public_editions
     WHERE edition_status = 'adopted_pending_effective'
       AND COALESCE(effective_date, edition_date) <= $1::date
     LIMIT 1`,
    [todayDate]
  );
  if (dueRes.rowCount === 0) {
    return { activated: [] };
  }

  const activated = await withTransaction(pool, async (client) => {
    const pendingRes = await client.query(
      `SELECT * FROM public_editions
       WHERE edition_status = 'adopted_pending_effective'
         AND COALESCE(effective_date, edition_date) <= $1::date
       ORDER BY COALESCE(effective_date, edition_date) ASC, edition_date ASC
       FOR UPDATE`,
      [todayDate]
    );

    const out = [];
    for (const pe of pendingRes.rows) {
      await client.query(
        `UPDATE public_editions
         SET edition_status = 'superseded'
         WHERE collection_code = $1 AND edition_status = 'effective'`,
        [pe.collection_code]
      );
      await client.query(
        `UPDATE public_editions
         SET edition_status = 'effective'
         WHERE id = $1`,
        [pe.id]
      );
      await client.query(
        `UPDATE source_editions
         SET is_current_public = (id = $2)
         WHERE collection_code = $1`,
        [pe.collection_code, pe.source_edition_id]
      );
      await client.query(
        `UPDATE structure_submissions
         SET status = 'invalidated',
             invalidation_reason = 'edition_superseded',
             updated_at = now()
         WHERE collection_code = $1
           AND source_edition_id <> $2
           AND status IN ('pending_review', 'approved')`,
        [pe.collection_code, pe.source_edition_id]
      );
      await client.query(
        `INSERT INTO editorial_events (
           event_category, source_edition_id, actor_label, action,
           target_type, target_id, metadata
         ) VALUES (
           'publication', $1, 'system', 'effective_edition_activated',
           'public_edition', $2, $3::jsonb
         )`,
        [
          pe.source_edition_id,
          pe.id,
          JSON.stringify({
            collectionCode: pe.collection_code,
            editionDate: enactedAmendmentService.formatDateCol(pe.edition_date),
            effectiveDate: enactedAmendmentService.formatDateCol(pe.effective_date),
            activatedOn: todayDate,
          }),
        ]
      );
      out.push({
        id: pe.id,
        collectionCode: pe.collection_code,
        editionDate: enactedAmendmentService.formatDateCol(pe.edition_date),
      });
    }
    return out;
  });

  if (activated.length > 0 && config && config.publish && config.publish.mode === 'local_git' && config.publish.localGitDir) {
    const tmpSyncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-activate-git-'));
    try {
      const head = await gitPublisher.getHeadCommit(config);
      if (head && gitPublisher.exportArchiveFromLocalGit({ config, commitSha: head, destRootDir: tmpSyncDir })) {
        const filesToCommit = [];
        for (const item of activated) {
          const meta = collectionMeta[item.collectionCode];
          if (!meta) continue;
          const folderPath = path.join(tmpSyncDir, 'jurisdictions', 'provincetown', meta.folder);
          const mPath = path.join(folderPath, 'manifest.json');
          if (fs.existsSync(mPath)) {
            const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
            m.activeEdition = item.editionDate;
            filesToCommit.push({
              path: `jurisdictions/provincetown/${meta.folder}/manifest.json`,
              content: encodeJson(m),
            });
          }
          const edDir = path.join(folderPath, 'editions');
          if (fs.existsSync(edDir)) {
            for (const d of fs.readdirSync(edDir)) {
              const ejPath = path.join(edDir, d, 'edition.json');
              if (fs.existsSync(ejPath)) {
                const em = JSON.parse(fs.readFileSync(ejPath, 'utf8'));
                const nextSt = d === item.editionDate ? 'effective' : em.editionStatus === 'effective' ? 'superseded' : em.editionStatus;
                if (nextSt && em.editionStatus !== nextSt) {
                  em.editionStatus = nextSt;
                  filesToCommit.push({
                    path: `jurisdictions/provincetown/${meta.folder}/editions/${d}/edition.json`,
                    content: encodeJson(em),
                  });
                }
              }
            }
          }
        }
        if (filesToCommit.length > 0) {
          await gitPublisher.commitFiles({
            config,
            expectedGitCommit: head,
            files: filesToCommit,
            commitMessage: `Activate effective edition(s): ${activated.map((a) => `${a.collectionCode}:${a.editionDate}`).join(', ')}`,
          });
        }
      }
    } catch (err) {
      if (logger) {
        logger.warn('Failed to sync activated edition to local_git', { err });
      }
    } finally {
      fs.rmSync(tmpSyncDir, { recursive: true, force: true });
    }
  }

  if (activated.length > 0 && !skipRebuild) {
    await syncPublicReaderOnBoot({ pool, config, logger, outDir, forceRebuild: true });
  }

  return { activated };
}

function getBackgroundJobPromise(jobId) {
  return activeBackgroundJobs.get(jobId) || null;
}

module.exports = {
  formatJob,
  extractSharedDataFromHtml,
  getCapabilities: gitPublisher.getCapabilities,
  listPublicationJobs,
  getPublicationJob,
  publishTarget,
  retryPublicationJob,
  recoverOrphanedJobs,
  syncPublicReaderOnBoot,
  ensureEffectiveEditionsActivated,
  getBackgroundJobPromise,
};
