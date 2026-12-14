'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');
const { sha256 } = require('../lib/crypto');
const { withTransaction } = require('../db/pool');
const { MAX_PDF_BYTES, assertPdfBuffer, extractPdfPages, parseCmrPages } = require('../lib/cmr-parser');
const defaultWorkspaceService = require('./workspace-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_RULE_STATUSES = new Set(['proposed', 'effective', 'superseded']);
const VALID_CORRECTION_FIELDS = new Set([
  'text_content',
  'label',
  'anchor_key',
  'section_num',
  'is_definition',
  'defined_term',
  'cross_refs_json',
  'page_num',
]);
const DEFAULT_ALLOWED_OFFICIAL_HOSTS = new Set(['mapostcommission.gov', 'www.mass.gov']);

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

function isDisallowedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function hextetsToIpv4(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function parseIpv6Hextets(ip) {
  if (typeof ip !== 'string' || !ip) return null;
  const zoneIdx = ip.indexOf('%');
  const addr = (zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip).toLowerCase();
  if (!addr) return null;

  const dblParts = addr.split('::');
  if (dblParts.length > 2) return null;

  const parseSide = (sideStr, allowIpv4Tail) => {
    if (!sideStr) return [];
    const tokens = sideStr.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const octets = tok.split('.').map(Number);
        if (
          octets.length !== 4 ||
          !/^\d{1,3}(\.\d{1,3}){3}$/.test(tok) ||
          octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
        ) {
          return null;
        }
        out.push((octets[0] << 8) | octets[1]);
        out.push((octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (dblParts.length === 1) {
    const hextets = parseSide(dblParts[0], true);
    if (!hextets || hextets.length !== 8) return null;
    return hextets;
  }

  const left = parseSide(dblParts[0], false);
  const right = parseSide(dblParts[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isDisallowedIpv6(ip) {
  const h = parseIpv6Hextets(ip);
  if (!h) return true; // Fail closed on malformed IPv6

  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;

  // Unspecified :: (0:0:0:0:0:0:0:0)
  if (h.every((v) => v === 0)) return true;

  // Loopback ::1 (0:0:0:0:0:0:0:1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1) {
    return true;
  }

  // IPv4-mapped ::ffff:0:0/96
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isDisallowedIpv4(hextetsToIpv4(h6, h7));
  }

  // IPv4-compatible ::/96 (e.g. ::127.0.0.1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isDisallowedIpv4(hextetsToIpv4(h6, h7));
  }

  // IPv4-translated ::ffff:0:0:0/96
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return isDisallowedIpv4(hextetsToIpv4(h6, h7));
  }

  // NAT64 well-known prefix 64:ff9b::/96 & local-use 64:ff9b:1::/48
  if (h0 === 0x0064 && h1 === 0xff9b) {
    if (h2 === 0x0001) return true;
    if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      return isDisallowedIpv4(hextetsToIpv4(h6, h7));
    }
  }

  // 6to4 2002::/16 embedding disallowed IPv4
  if (h0 === 0x2002) {
    if (isDisallowedIpv4(hextetsToIpv4(h1, h2))) return true;
  }

  // Teredo 2001:0000::/32
  if (h0 === 0x2001 && h1 === 0x0000) return true;

  // Discard-only 100::/64
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;

  // Unique local fc00::/7
  if ((h0 & 0xfe00) === 0xfc00) return true;

  // Link-local fe80::/10
  if ((h0 & 0xffc0) === 0xfe80) return true;

  // Site-local fec0::/10 (deprecated)
  if ((h0 & 0xffc0) === 0xfec0) return true;

  // Multicast ff00::/8
  if ((h0 & 0xff00) === 0xff00) return true;

  return false;
}

function isDisallowedIp(address) {
  const kind = net.isIP(address);
  if (kind === 4) return isDisallowedIpv4(address);
  if (kind === 6) return isDisallowedIpv6(address);
  return true;
}

async function validateAndFetchOfficialPdf(
  officialUrl,
  {
    fetchImpl = global.fetch,
    dnsLookup = (hostname) => dns.lookup(hostname, { all: true }),
    allowedHosts = DEFAULT_ALLOWED_OFFICIAL_HOSTS,
  } = {}
) {
  let parsed;
  try {
    parsed = new URL(officialUrl);
  } catch {
    throw httpError(400, 'Invalid officialUrl');
  }

  if (parsed.protocol !== 'https:') {
    throw httpError(422, 'officialUrl must use https://');
  }
  if (parsed.username || parsed.password) {
    throw httpError(422, 'officialUrl must not include credentials');
  }

  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(host)) {
    throw httpError(422, `officialUrl host "${host}" is not in the allowlist`);
  }

  if (net.isIP(host)) {
    throw httpError(422, 'officialUrl must use an allowlisted domain name, not an IP literal');
  }

  let addresses;
  try {
    addresses = await dnsLookup(host);
  } catch {
    throw httpError(422, 'Unable to resolve officialUrl hostname');
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw httpError(422, 'officialUrl hostname resolved to no addresses');
  }

  for (const entry of addresses) {
    const ip = typeof entry === 'string' ? entry : entry && entry.address;
    if (!ip || isDisallowedIp(ip)) {
      throw httpError(422, 'officialUrl resolved to a disallowed private or loopback IP address');
    }
  }

  if (typeof fetchImpl !== 'function') {
    throw httpError(500, 'HTTP fetch client is unavailable');
  }

  let response;
  try {
    response = await fetchImpl(parsed.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
      headers: {
        accept: 'application/pdf',
      },
    });
  } catch (err) {
    throw httpError(502, `Failed to fetch officialUrl: ${err && err.message ? err.message : 'network error'}`);
  }

  if (!response || !response.ok) {
    throw httpError(502, `Official URL returned HTTP ${response ? response.status : 'error'}`);
  }

  const contentLength = response.headers && response.headers.get && response.headers.get('content-length');
  if (contentLength && Number(contentLength) > MAX_PDF_BYTES) {
    throw httpError(413, 'Fetched PDF exceeds 15 MB maximum size');
  }

  const arrBuf = await response.arrayBuffer();
  const pdfBuffer = Buffer.from(arrBuf);
  assertPdfBuffer(pdfBuffer);
  return pdfBuffer;
}

function formatEdition(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    regulationCode: row.regulation_code,
    title: row.title,
    ruleStatus: row.rule_status,
    isLatestApplicable: Boolean(row.is_latest_applicable),
    officialUrl: row.official_url,
    retrievedAt: row.retrieved_at instanceof Date ? row.retrieved_at.toISOString() : row.retrieved_at,
    editionDate:
      row.edition_date instanceof Date ? row.edition_date.toISOString().slice(0, 10) : String(row.edition_date).slice(0, 10),
    editionLabel: row.edition_label || '',
    pdfSha256: row.pdf_sha256,
    pageCount: row.page_count,
    verificationStatus: row.verification_status,
    confirmedBy: row.confirmed_by ?? null,
    confirmedAt: row.confirmed_at instanceof Date ? row.confirmed_at.toISOString() : row.confirmed_at ?? null,
    confirmationNote: row.confirmation_note || '',
    supersedesEditionId: row.supersedes_edition_id ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

function formatCorrection(row) {
  return {
    id: row.id,
    editionId: row.edition_id,
    provisionId: row.provision_id ?? null,
    anchorKey: row.anchor_key,
    fieldName: row.field_name,
    originalValue: row.original_value,
    correctedValue: row.corrected_value,
    rationale: row.rationale,
    actorUserId: row.actor_user_id ?? null,
    actorLabel: row.actor_label,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

const CORRECTION_FIELD_MAP = {
  text_content: 'textContent',
  label: 'label',
  anchor_key: 'anchorKey',
  section_num: 'sectionNum',
  is_definition: 'isDefinition',
  defined_term: 'definedTerm',
  cross_refs_json: 'crossRefs',
  page_num: 'pageNum',
};

async function getEffectiveBaselineProvisions(db, editionId) {
  assertUuid(editionId, 'editionId');
  const provRes = await db.query(
    `SELECT
       id, edition_id, anchor_key, section_num, label, parent_anchor_key,
       depth, ordinal, page_num, text_content, is_definition, defined_term,
       cross_refs_json, extraction_flags_json
     FROM baseline_provisions
     WHERE edition_id = $1
     ORDER BY ordinal ASC`,
    [editionId]
  );

  const corrRes = await db.query(
    `SELECT
       id, edition_id, provision_id, anchor_key, field_name,
       original_value, corrected_value, rationale, actor_user_id, actor_label, created_at
     FROM baseline_corrections
     WHERE edition_id = $1
     ORDER BY created_at ASC, id ASC`,
    [editionId]
  );

  const provisions = provRes.rows.map((r) => ({
    id: r.id,
    editionId: r.edition_id,
    anchorKey: r.anchor_key,
    sectionNum: r.section_num,
    label: r.label,
    parentAnchorKey: r.parent_anchor_key ?? null,
    depth: r.depth,
    ordinal: r.ordinal,
    pageNum: r.page_num,
    textContent: r.text_content,
    isDefinition: Boolean(r.is_definition),
    definedTerm: r.defined_term ?? null,
    crossRefs: Array.isArray(r.cross_refs_json) ? r.cross_refs_json : [],
    extractionFlags: Array.isArray(r.extraction_flags_json) ? r.extraction_flags_json : [],
    hasCorrections: false,
    correctionIds: [],
  }));

  const byId = new Map(provisions.map((p) => [p.id, p]));
  const byAnchor = new Map(provisions.map((p) => [p.anchorKey, p]));

  for (const corr of corrRes.rows) {
    const target = (corr.provision_id && byId.get(corr.provision_id)) || byAnchor.get(corr.anchor_key);
    if (!target) continue;
    const prop = CORRECTION_FIELD_MAP[corr.field_name];
    if (!prop) continue;
    const oldAnchor = target.anchorKey;
    target[prop] = corr.corrected_value;
    if (prop === 'anchorKey' && oldAnchor !== target.anchorKey) {
      byAnchor.delete(oldAnchor);
      byAnchor.set(target.anchorKey, target);
    }
    target.hasCorrections = true;
    target.correctionIds.push(corr.id);
  }

  return provisions;
}

function normalizeTextForCompare(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function stripLeadingMarker(text) {
  return normalizeTextForCompare(text)
    .replace(/^(?:\d+\.\d+:\s*|\(\d+\)\s*|\([a-z]{1,2}\)\s*|\d+\.\s*|[a-z]\.\s*)/, '')
    .trim();
}

function jaccardSimilarity(a, b) {
  const wordsA = new Set(stripLeadingMarker(a).toLowerCase().split(/\s+/).filter(Boolean));
  const wordsB = new Set(stripLeadingMarker(b).toLowerCase().split(/\s+/).filter(Boolean));
  if (wordsA.size === 0 && wordsB.size === 0) return 1;
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  let intersection = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) intersection += 1;
  }
  const union = wordsA.size + wordsB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

async function compareBaselineEditions(db, priorEditionId, nextEditionId) {
  assertUuid(priorEditionId, 'priorEditionId');
  assertUuid(nextEditionId, 'nextEditionId');

  const priorProvisions = await getEffectiveBaselineProvisions(db, priorEditionId);
  const nextProvisions = await getEffectiveBaselineProvisions(db, nextEditionId);

  const priorByAnchor = new Map(priorProvisions.map((p) => [p.anchorKey, p]));
  const nextByAnchor = new Map(nextProvisions.map((p) => [p.anchorKey, p]));

  const changes = [];
  const unmatchedPrior = [];
  const unmatchedNext = [];

  for (const p of priorProvisions) {
    const n = nextByAnchor.get(p.anchorKey);
    if (!n) {
      unmatchedPrior.push(p);
      continue;
    }
    const priorNorm = normalizeTextForCompare(p.textContent);
    const nextNorm = normalizeTextForCompare(n.textContent);
    if (priorNorm === nextNorm && p.label === n.label && p.sectionNum === n.sectionNum) {
      changes.push({
        changeType: 'unchanged',
        anchorKey: p.anchorKey,
        priorAnchorKey: p.anchorKey,
        nextAnchorKey: n.anchorKey,
        sectionNum: n.sectionNum,
        priorText: p.textContent,
        nextText: n.textContent,
      });
    } else {
      changes.push({
        changeType: 'modified',
        anchorKey: p.anchorKey,
        priorAnchorKey: p.anchorKey,
        nextAnchorKey: n.anchorKey,
        sectionNum: n.sectionNum,
        priorText: p.textContent,
        nextText: n.textContent,
      });
    }
  }

  for (const n of nextProvisions) {
    if (!priorByAnchor.has(n.anchorKey)) {
      unmatchedNext.push(n);
    }
  }

  // Match renumbered provisions across unmatched prior and unmatched next
  const matchedNextAnchors = new Set();
  const stillRemoved = [];

  for (const p of unmatchedPrior) {
    let bestMatch = null;
    let bestScore = 0;
    const pStripped = stripLeadingMarker(p.textContent);
    for (const n of unmatchedNext) {
      if (matchedNextAnchors.has(n.anchorKey)) continue;
      if (pStripped && pStripped === stripLeadingMarker(n.textContent)) {
        bestMatch = n;
        bestScore = 1;
        break;
      }
      const sim = jaccardSimilarity(p.textContent, n.textContent);
      if (sim >= 0.72 && sim > bestScore) {
        bestMatch = n;
        bestScore = sim;
      }
    }

    if (bestMatch) {
      matchedNextAnchors.add(bestMatch.anchorKey);
      changes.push({
        changeType: 'renumbered',
        anchorKey: p.anchorKey,
        priorAnchorKey: p.anchorKey,
        nextAnchorKey: bestMatch.anchorKey,
        sectionNum: bestMatch.sectionNum,
        similarity: Number(bestScore.toFixed(3)),
        priorText: p.textContent,
        nextText: bestMatch.textContent,
      });
    } else {
      stillRemoved.push(p);
    }
  }

  for (const p of stillRemoved) {
    changes.push({
      changeType: 'removed',
      anchorKey: p.anchorKey,
      priorAnchorKey: p.anchorKey,
      nextAnchorKey: null,
      sectionNum: p.sectionNum,
      priorText: p.textContent,
      nextText: null,
    });
  }

  for (const n of unmatchedNext) {
    if (!matchedNextAnchors.has(n.anchorKey)) {
      changes.push({
        changeType: 'added',
        anchorKey: n.anchorKey,
        priorAnchorKey: null,
        nextAnchorKey: n.anchorKey,
        sectionNum: n.sectionNum,
        priorText: null,
        nextText: n.textContent,
      });
    }
  }

  const summary = {
    unchanged: 0,
    modified: 0,
    added: 0,
    removed: 0,
    renumbered: 0,
  };
  for (const c of changes) {
    summary[c.changeType] += 1;
  }

  const changedProvisionAnchors = changes
    .filter((c) => c.changeType === 'modified' || c.changeType === 'removed' || c.changeType === 'renumbered')
    .map((c) => c.priorAnchorKey);

  return {
    priorEditionId,
    nextEditionId,
    summary,
    changedProvisionAnchors,
    changes,
  };
}

async function flagImpactedDrafts(client, { workspaceId, priorEditionId, newerEdition, diff }) {
  const changedSet = new Set(diff.changedProvisionAnchors);
  const draftsRes = await client.query(
    `SELECT d.id, d.name, d.current_revision_id, r.provisions_snapshot_json
     FROM amendment_drafts d
     LEFT JOIN amendment_revisions r ON r.id = d.current_revision_id
     WHERE d.workspace_id = $1 AND d.baseline_edition_id = $2 AND d.status = 'active'`,
    [workspaceId, priorEditionId]
  );

  const impactedDrafts = [];
  for (const draft of draftsRes.rows) {
    const snapshot = Array.isArray(draft.provisions_snapshot_json) ? draft.provisions_snapshot_json : [];
    const uidToAnchor = new Map();
    const affectedDraftProvisions = [];

    for (const prov of snapshot) {
      if (prov && prov.provisionUid && prov.baselineAnchorKey) {
        uidToAnchor.set(prov.provisionUid, prov.baselineAnchorKey);
        if (changedSet.has(prov.baselineAnchorKey)) {
          affectedDraftProvisions.push({
            provisionUid: prov.provisionUid,
            baselineAnchorKey: prov.baselineAnchorKey,
            draftStatus: prov.status || 'unchanged',
          });
        }
      }
    }

    const threadsRes = await client.query(
      `SELECT id, provision_uid FROM amendment_threads
       WHERE draft_id = $1 AND thread_status = 'open'`,
      [draft.id]
    );
    const affectedThreadIds = [];
    for (const t of threadsRes.rows) {
      const anchor = uidToAnchor.get(t.provision_uid);
      if (anchor && changedSet.has(anchor)) {
        affectedThreadIds.push(t.id);
      }
    }

    const sugRes = await client.query(
      `SELECT id, provision_uid FROM amendment_suggestions
       WHERE draft_id = $1 AND decision_status = 'pending'`,
      [draft.id]
    );
    const affectedSuggestionIds = [];
    for (const s of sugRes.rows) {
      const anchor = uidToAnchor.get(s.provision_uid);
      if (anchor && changedSet.has(anchor)) {
        affectedSuggestionIds.push(s.id);
      }
    }

    const assessRes = await client.query(
      `SELECT a.id, sc.cited_provisions_json
       FROM rule_lab_assessments a
       JOIN rule_lab_scenarios sc ON sc.id = a.scenario_id
       WHERE a.draft_id = $1`,
      [draft.id]
    );
    const affectedAssessmentIds = [];
    for (const a of assessRes.rows) {
      const cited = Array.isArray(a.cited_provisions_json) ? a.cited_provisions_json : [];
      if (cited.some((c) => c && changedSet.has(c.anchorKey))) {
        affectedAssessmentIds.push(a.id);
      }
    }

    const impactPayload = {
      newerEditionId: newerEdition.id,
      newerEditionDate: newerEdition.editionDate,
      newerEditionLabel: newerEdition.editionLabel,
      detectedAt: new Date().toISOString(),
      summary: diff.summary,
      changedProvisionAnchors: diff.changedProvisionAnchors,
      affectedDraftProvisions,
      affectedAnchorIds: {
        threadIds: affectedThreadIds,
        suggestionIds: affectedSuggestionIds,
        assessmentIds: affectedAssessmentIds,
      },
    };

    await client.query(
      `UPDATE amendment_drafts
       SET baseline_impact_json = $2::jsonb, updated_at = now()
       WHERE id = $1`,
      [draft.id, JSON.stringify(impactPayload)]
    );

    impactedDrafts.push({
      draftId: draft.id,
      draftName: draft.name,
      ...impactPayload,
    });
  }

  return impactedDrafts;
}

async function listBaselines({ pool, workspaceService = defaultWorkspaceService, userId, workspaceId }) {
  assertUuid(workspaceId, 'workspaceId');
  const membership = await workspaceService.getMembership(workspaceId, userId, { pool });
  if (!membership) {
    throw httpError(403, 'Access denied');
  }

  const res = await pool.query(
    `SELECT *
     FROM baseline_editions
     WHERE workspace_id = $1
     ORDER BY is_latest_applicable DESC, edition_date DESC, created_at DESC`,
    [workspaceId]
  );

  return {
    editions: res.rows.map(formatEdition),
  };
}

async function importBaseline({
  pool,
  workspaceService = defaultWorkspaceService,
  user,
  body,
  extractor,
  fetchImpl,
  dnsLookup,
  allowedHosts,
}) {
  const payload = body && typeof body === 'object' ? body : {};
  const workspaceId = assertUuid(payload.workspaceId, 'workspaceId');
  const membership = await workspaceService.getMembership(workspaceId, user.id, { pool });
  if (
    !membership ||
    (!workspaceService.hasCapability(membership, 'review') &&
      !workspaceService.hasCapability(membership, 'admin'))
  ) {
    throw httpError(403, 'Access denied');
  }

  const regulationCode =
    typeof payload.regulationCode === 'string' && payload.regulationCode.trim()
      ? payload.regulationCode.trim()
      : '';
  if (!regulationCode || regulationCode.length > 80) {
    throw httpError(400, 'regulationCode is required');
  }

  const ruleStatus = payload.ruleStatus || 'proposed';
  if (!VALID_RULE_STATUSES.has(ruleStatus)) {
    throw httpError(400, 'ruleStatus must be proposed, effective, or superseded');
  }

  const isLatestApplicable = Boolean(payload.isLatestApplicable);

  const officialUrl = typeof payload.officialUrl === 'string' ? payload.officialUrl.trim() : '';
  if (!officialUrl) {
    throw httpError(400, 'officialUrl is required');
  }
  let parsedOfficialUrl;
  try {
    parsedOfficialUrl = new URL(officialUrl);
  } catch {
    throw httpError(400, 'officialUrl must be a valid URL');
  }
  if (parsedOfficialUrl.protocol !== 'https:') {
    throw httpError(422, 'officialUrl must use https://');
  }

  const editionDate = typeof payload.editionDate === 'string' ? payload.editionDate.trim() : '';
  if (!DATE_RE.test(editionDate)) {
    throw httpError(400, 'editionDate must be in YYYY-MM-DD format');
  }

  const retrievedAtDate = payload.retrievedAt ? new Date(payload.retrievedAt) : new Date();
  if (Number.isNaN(retrievedAtDate.getTime())) {
    throw httpError(400, 'Invalid retrievedAt timestamp');
  }

  let supersedesEditionId = null;
  if (payload.supersedesEditionId !== undefined && payload.supersedesEditionId !== null) {
    supersedesEditionId = assertUuid(payload.supersedesEditionId, 'supersedesEditionId');
  }

  let pdfBuffer;
  if (typeof payload.pdfBase64 === 'string' && payload.pdfBase64.trim()) {
    const cleanB64 = payload.pdfBase64.replace(/\s+/g, '');
    pdfBuffer = Buffer.from(cleanB64, 'base64');
    assertPdfBuffer(pdfBuffer);
  } else if (payload.fetchOfficialUrl === true) {
    pdfBuffer = await validateAndFetchOfficialPdf(officialUrl, {
      fetchImpl,
      dnsLookup,
      allowedHosts,
    });
  } else {
    throw httpError(400, 'Either pdfBase64 or fetchOfficialUrl: true is required');
  }

  const pdfSha256 = sha256(pdfBuffer);
  const pages = await extractPdfPages(pdfBuffer, { extractor });
  const parsed = parseCmrPages(pages);

  if (!parsed.provisions || parsed.provisions.length === 0) {
    throw httpError(422, 'No CMR provisions could be parsed from PDF');
  }

  const title =
    typeof payload.title === 'string' && payload.title.trim()
      ? payload.title.trim()
      : parsed.title || `${regulationCode} Baseline`;
  const editionLabel =
    typeof payload.editionLabel === 'string'
      ? payload.editionLabel.trim()
      : parsed.editionLabel || '';
  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  return withTransaction(pool, async (client) => {
    const dupCheck = await client.query(
      `SELECT id FROM baseline_editions
       WHERE workspace_id = $1 AND regulation_code = $2 AND pdf_sha256 = $3
       LIMIT 1`,
      [workspaceId, regulationCode, pdfSha256]
    );
    if (dupCheck.rowCount > 0) {
      throw httpError(409, 'This baseline PDF edition has already been imported in this workspace');
    }

    let supersededRow = null;
    if (supersedesEditionId) {
      const supRes = await client.query(
        `SELECT id, workspace_id, regulation_code
         FROM baseline_editions
         WHERE id = $1
         LIMIT 1`,
        [supersedesEditionId]
      );
      if (supRes.rowCount === 0) {
        throw httpError(404, 'supersedesEditionId not found');
      }
      if (supRes.rows[0].workspace_id !== workspaceId) {
        throw httpError(403, 'supersedesEditionId belongs to a different workspace');
      }
      supersededRow = supRes.rows[0];
    }

    if (isLatestApplicable) {
      await client.query(
        `UPDATE baseline_editions
         SET is_latest_applicable = false
         WHERE workspace_id = $1 AND regulation_code = $2 AND is_latest_applicable = true`,
        [workspaceId, regulationCode]
      );
    }

    const edRes = await client.query(
      `INSERT INTO baseline_editions (
         workspace_id, regulation_code, title, rule_status, is_latest_applicable,
         official_url, retrieved_at, edition_date, edition_label,
         pdf_sha256, page_count, pdf_bytes, raw_pages_json,
         verification_status, supersedes_edition_id, created_by
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13::jsonb,
         'pending_review', $14, $15
       )
       RETURNING *`,
      [
        workspaceId,
        regulationCode,
        title,
        ruleStatus,
        isLatestApplicable,
        officialUrl,
        retrievedAtDate.toISOString(),
        editionDate,
        editionLabel,
        pdfSha256,
        pages.length,
        pdfBuffer,
        JSON.stringify(pages),
        supersedesEditionId,
        user.id,
      ]
    );

    const edition = formatEdition(edRes.rows[0]);

    for (const p of parsed.provisions) {
      await client.query(
        `INSERT INTO baseline_provisions (
           edition_id, anchor_key, section_num, label, parent_anchor_key,
           depth, ordinal, page_num, text_content, is_definition, defined_term,
           cross_refs_json, extraction_flags_json
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10, $11,
           $12::jsonb, $13::jsonb
         )`,
        [
          edition.id,
          p.anchorKey,
          p.sectionNum,
          p.label,
          p.parentAnchorKey,
          p.depth,
          p.ordinal,
          p.pageNum,
          p.textContent,
          p.isDefinition,
          p.definedTerm,
          JSON.stringify(p.crossRefs),
          JSON.stringify(p.extractionFlags),
        ]
      );
    }

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('baseline', $1, $2, $3, 'baseline_imported', 'baseline_edition', $4, $5::jsonb)`,
      [
        workspaceId,
        user.id,
        actorLabel,
        edition.id,
        JSON.stringify({
          regulationCode,
          ruleStatus,
          isLatestApplicable,
          editionDate,
          pdfSha256,
          pageCount: pages.length,
          provisionCount: parsed.provisions.length,
          supersedesEditionId,
        }),
      ]
    );

    const provisions = await getEffectiveBaselineProvisions(client, edition.id);

    // Compare & flag impacted drafts tied to superseded edition or prior editions of same regulationCode
    let diff = null;
    let impactedDrafts = [];
    const priorEditionIdsToCheck = new Set();
    if (supersededRow) {
      priorEditionIdsToCheck.add(supersededRow.id);
    } else {
      const priorEdRes = await client.query(
        `SELECT DISTINCT baseline_edition_id
         FROM amendment_drafts
         WHERE workspace_id = $1 AND status = 'active'
           AND baseline_edition_id IN (
             SELECT id FROM baseline_editions
             WHERE workspace_id = $1 AND regulation_code = $2 AND id <> $3
           )`,
        [workspaceId, regulationCode, edition.id]
      );
      for (const r of priorEdRes.rows) {
        priorEditionIdsToCheck.add(r.baseline_edition_id);
      }
    }

    for (const priorId of priorEditionIdsToCheck) {
      const d = await compareBaselineEditions(client, priorId, edition.id);
      if (supersededRow && priorId === supersededRow.id) {
        diff = d;
      }
      const flagged = await flagImpactedDrafts(client, {
        workspaceId,
        priorEditionId: priorId,
        newerEdition: edition,
        diff: d,
      });
      impactedDrafts.push(...flagged);
    }

    return {
      status: 201,
      body: {
        edition,
        provisions,
        tocSections: parsed.tocSections,
        missingTocSections: parsed.missingTocSections,
        diff,
        impactedDrafts,
      },
    };
  });
}

async function assertBaselineAccess(db, workspaceService, userId, editionId, requiredCapability = null, { forUpdate = false } = {}) {
  assertUuid(editionId, 'editionId');
  const lockSql = forUpdate ? ' FOR UPDATE' : '';
  const edRes = await db.query(`SELECT * FROM baseline_editions WHERE id = $1${lockSql}`, [editionId]);
  if (edRes.rowCount === 0) {
    throw httpError(404, 'Baseline edition not found');
  }
  const row = edRes.rows[0];
  const membership = await workspaceService.getMembership(row.workspace_id, userId, { client: db, pool: db });
  if (!membership || (requiredCapability && !workspaceService.hasCapability(membership, requiredCapability))) {
    throw httpError(403, 'Access denied');
  }
  return { row, membership };
}

async function getBaseline({ pool, workspaceService = defaultWorkspaceService, userId, editionId }) {
  const { row } = await assertBaselineAccess(pool, workspaceService, userId, editionId);
  const edition = formatEdition(row);
  const provisions = await getEffectiveBaselineProvisions(pool, edition.id);
  const corrRes = await pool.query(
    `SELECT * FROM baseline_corrections WHERE edition_id = $1 ORDER BY created_at ASC, id ASC`,
    [edition.id]
  );

  let diff = null;
  if (edition.supersedesEditionId) {
    diff = await compareBaselineEditions(pool, edition.supersedesEditionId, edition.id);
  }

  return {
    edition,
    provisions,
    corrections: corrRes.rows.map(formatCorrection),
    diff,
  };
}

async function getBaselinePdf({ pool, workspaceService = defaultWorkspaceService, userId, editionId }) {
  const { row } = await assertBaselineAccess(pool, workspaceService, userId, editionId);
  if (!row.pdf_bytes) {
    throw httpError(404, 'Original PDF bytes are not stored for this baseline edition');
  }
  return {
    filename: `${row.regulation_code.replace(/[^a-z0-9.-]+/gi, '-')}-${row.edition_date instanceof Date ? row.edition_date.toISOString().slice(0, 10) : String(row.edition_date).slice(0, 10)}.pdf`,
    pdfBytes: row.pdf_bytes,
    pdfSha256: row.pdf_sha256,
  };
}

async function recordCorrection({ pool, workspaceService = defaultWorkspaceService, user, editionId, body }) {
  const payload = body && typeof body === 'object' ? body : {};
  const fieldName = payload.fieldName;
  if (typeof fieldName !== 'string' || !VALID_CORRECTION_FIELDS.has(fieldName)) {
    throw httpError(400, `Invalid fieldName; must be one of: ${[...VALID_CORRECTION_FIELDS].join(', ')}`);
  }

  const anchorKey = typeof payload.anchorKey === 'string' ? payload.anchorKey.trim() : '';
  if (!anchorKey) {
    throw httpError(400, 'anchorKey is required');
  }

  const rationale = typeof payload.rationale === 'string' ? payload.rationale.trim() : '';
  if (!rationale) {
    throw httpError(422, 'rationale is required for baseline corrections');
  }

  const correctedValue = payload.correctedValue;
  if (fieldName === 'is_definition') {
    if (typeof correctedValue !== 'boolean') {
      throw httpError(400, 'correctedValue for is_definition must be a boolean');
    }
  } else if (fieldName === 'page_num') {
    if (!Number.isInteger(correctedValue) || correctedValue <= 0) {
      throw httpError(400, 'correctedValue for page_num must be a positive integer');
    }
  } else if (fieldName === 'cross_refs_json') {
    if (!Array.isArray(correctedValue) || correctedValue.some((x) => typeof x !== 'string')) {
      throw httpError(400, 'correctedValue for cross_refs_json must be an array of strings');
    }
  } else if (fieldName === 'defined_term') {
    if (correctedValue !== null && typeof correctedValue !== 'string') {
      throw httpError(400, 'correctedValue for defined_term must be a string or null');
    }
  } else if (typeof correctedValue !== 'string' || !correctedValue.trim()) {
    throw httpError(400, `correctedValue for ${fieldName} must be a non-empty string`);
  }

  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  return withTransaction(pool, async (client) => {
    const { row } = await assertBaselineAccess(client, workspaceService, user.id, editionId, 'review', {
      forUpdate: true,
    });

    if (row.verification_status === 'confirmed') {
      const draftsRes = await client.query(
        `SELECT count(*)::int AS cnt FROM amendment_drafts WHERE baseline_edition_id = $1`,
        [editionId]
      );
      const draftsCount = draftsRes.rows[0]?.cnt ?? 0;
      if (draftsCount > 0) {
        throw httpError(
          409,
          'Cannot modify a confirmed baseline edition that already has dependent amendment drafts'
        );
      }
      await client.query(
        `UPDATE baseline_editions
         SET verification_status = 'pending_review',
             confirmed_by = NULL,
             confirmed_at = NULL,
             confirmation_note = ''
         WHERE id = $1`,
        [editionId]
      );
    }

    const effective = await getEffectiveBaselineProvisions(client, editionId);
    const targetProv = effective.find((p) => p.anchorKey === anchorKey);
    if (!targetProv) {
      throw httpError(404, `Provision with anchorKey "${anchorKey}" not found in baseline edition`);
    }

    const prop = CORRECTION_FIELD_MAP[fieldName];
    const originalValue = targetProv[prop];

    const insRes = await client.query(
      `INSERT INTO baseline_corrections (
         edition_id, provision_id, anchor_key, field_name,
         original_value, corrected_value, rationale, actor_user_id, actor_label
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9)
       RETURNING *`,
      [
        editionId,
        targetProv.id,
        anchorKey,
        fieldName,
        JSON.stringify(originalValue ?? null),
        JSON.stringify(correctedValue),
        rationale,
        user.id,
        actorLabel,
      ]
    );

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('baseline', $1, $2, $3, 'baseline_correction_recorded', 'baseline_edition', $4, $5::jsonb)`,
      [
        row.workspace_id,
        user.id,
        actorLabel,
        editionId,
        JSON.stringify({ anchorKey, fieldName, correctionId: insRes.rows[0].id }),
      ]
    );

    const updatedEdRes = await client.query('SELECT * FROM baseline_editions WHERE id = $1', [editionId]);
    const provisions = await getEffectiveBaselineProvisions(client, editionId);

    return {
      status: 201,
      body: {
        correction: formatCorrection(insRes.rows[0]),
        edition: formatEdition(updatedEdRes.rows[0]),
        provisions,
      },
    };
  });
}

async function confirmBaseline({ pool, workspaceService = defaultWorkspaceService, user, editionId, body }) {
  const payload = body && typeof body === 'object' ? body : {};
  const confirmationNote = typeof payload.confirmationNote === 'string' ? payload.confirmationNote.trim() : '';
  const hasRuleStatus = payload.ruleStatus !== undefined;
  if (hasRuleStatus && !VALID_RULE_STATUSES.has(payload.ruleStatus)) {
    throw httpError(400, 'ruleStatus must be proposed, effective, or superseded');
  }
  const hasLatestFlag = payload.isLatestApplicable !== undefined;
  const actorLabel = user.displayName || user.display_name || user.email || 'user';

  return withTransaction(pool, async (client) => {
    const { row } = await assertBaselineAccess(client, workspaceService, user.id, editionId, 'review', {
      forUpdate: true,
    });

    const nextRuleStatus = hasRuleStatus ? payload.ruleStatus : row.rule_status;
    const nextLatest = hasLatestFlag ? Boolean(payload.isLatestApplicable) : Boolean(row.is_latest_applicable);

    if (nextLatest) {
      await client.query(
        `UPDATE baseline_editions
         SET is_latest_applicable = false
         WHERE workspace_id = $1 AND regulation_code = $2 AND id <> $3 AND is_latest_applicable = true`,
        [row.workspace_id, row.regulation_code, editionId]
      );
    }

    const updRes = await client.query(
      `UPDATE baseline_editions
       SET verification_status = 'confirmed',
           confirmed_by = $2,
           confirmed_at = now(),
           confirmation_note = $3,
           rule_status = $4,
           is_latest_applicable = $5
       WHERE id = $1
       RETURNING *`,
      [editionId, user.id, confirmationNote, nextRuleStatus, nextLatest]
    );

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('baseline', $1, $2, $3, 'baseline_confirmed', 'baseline_edition', $4, $5::jsonb)`,
      [
        row.workspace_id,
        user.id,
        actorLabel,
        editionId,
        JSON.stringify({
          ruleStatus: nextRuleStatus,
          isLatestApplicable: nextLatest,
        }),
      ]
    );

    return {
      status: 200,
      body: {
        edition: formatEdition(updRes.rows[0]),
      },
    };
  });
}

async function diffBaselines({ pool, workspaceService = defaultWorkspaceService, userId, editionId, otherEditionId }) {
  const { row: edA } = await assertBaselineAccess(pool, workspaceService, userId, editionId);
  const { row: edB } = await assertBaselineAccess(pool, workspaceService, userId, otherEditionId);
  if (edA.workspace_id !== edB.workspace_id) {
    throw httpError(403, 'Cannot compare baseline editions across different workspaces');
  }

  const diff = await compareBaselineEditions(pool, editionId, otherEditionId);
  const draftsRes = await pool.query(
    `SELECT id, name, baseline_impact_json
     FROM amendment_drafts
     WHERE workspace_id = $1 AND baseline_edition_id = $2 AND status = 'active'`,
    [edA.workspace_id, editionId]
  );

  return {
    priorEdition: formatEdition(edA),
    nextEdition: formatEdition(edB),
    diff,
    impactedDrafts: draftsRes.rows.map((r) => ({
      draftId: r.id,
      name: r.name,
      baselineImpact: r.baseline_impact_json,
    })),
  };
}

module.exports = {
  isDisallowedIp,
  validateAndFetchOfficialPdf,
  getEffectiveBaselineProvisions,
  compareBaselineEditions,
  flagImpactedDrafts,
  listBaselines,
  importBaseline,
  getBaseline,
  getBaselinePdf,
  recordCorrection,
  confirmBaseline,
  diffBaselines,
};
