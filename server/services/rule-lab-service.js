'use strict';

const { withTransaction } = require('../db/pool');
const { sha256 } = require('../lib/crypto');
const baselineService = require('./baseline-service');
const defaultWorkspaceService = require('./workspace-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_CATEGORIES = new Set(['maritime_duties', 'appointment_type', 'dual_role', 'custom']);
const VALID_TARGET_TYPES = new Set(['baseline', 'draft_revision']);
const VALID_ASSESSMENT_STATES = new Set(['assessed', 'unresolved', 'unassessed']);

const MANUAL_JUDGMENT_NOTICE =
  'Manual Reviewer Judgment — Human assessment per revision; not an automated legal determination.';

const DELETED_DIGEST_SENTINEL = '__DELETED__';
const MISSING_DIGEST_SENTINEL = '__MISSING__';

const DEFAULT_SYNTHETIC_SCENARIOS = Object.freeze([
  {
    category: 'maritime_duties',
    title: 'Routine Maritime Duties — Assistant Harbormaster at MacMillan Pier',
    facts: {
      syntheticActor: 'Assistant Harbormaster (uncertified by POST)',
      role: 'Assistant Harbormaster',
      location: 'MacMillan Pier, Provincetown Harbor',
      conduct:
        'Directing boat traffic at MacMillan Pier, checking mooring permits, and warning boaters of no-wake zones.',
      carriesFirearm: false,
      exercisesArrestPower: false,
      postCertificationStatus: 'uncertified',
    },
    citedProvisions: [
      { anchorKey: '3.04(1)(a)', citation: '555 CMR 3.04(1)(a)' },
      { anchorKey: '3.04(2)', citation: '555 CMR 3.04(2)' },
      { anchorKey: '3.07', citation: '555 CMR 3.07' },
      { anchorKey: '3.08(1)(a)', citation: '555 CMR 3.08(1)(a)' },
      { anchorKey: '3.08(1)(b)', citation: '555 CMR 3.08(1)(b)' },
    ],
    assumptions: [
      'Employee performs strictly non-sworn harbor traffic control, mooring fee verification, and no-wake advisories.',
      'Employee does not carry a firearm and is not authorized to execute criminal arrests.',
    ],
    expectedOutcome: 'Not Covered — Exempt Maritime Duty',
    isSynthetic: true,
  },
  {
    category: 'appointment_type',
    title: 'Appointment Type Comparison — Municipal, Seasonal Reserve, Constable, and Special State Police',
    facts: {
      syntheticActor: 'Multi-appointment Municipal and Special Officer Comparison',
      appointmentClasses: [
        'Full-time municipal police officer',
        'Seasonal/part-time reserve officer',
        'Town constable (civil process vs. criminal arrest)',
        'Special State Police Officer / Campus / Environmental / Regional',
      ],
      conduct:
        'Comparing officer classification across general municipal police powers, statutory special police appointments, seasonal reserve shifts, and civil-only constable service.',
      postCertificationStatus: 'varies_by_appointment_authority',
    },
    citedProvisions: [
      { anchorKey: '3.04(1)(a)', citation: '555 CMR 3.04(1)(a)' },
      { anchorKey: '3.04(1)(b)', citation: '555 CMR 3.04(1)(b)' },
      { anchorKey: '3.04(1)(c)', citation: '555 CMR 3.04(1)(c)' },
      { anchorKey: '3.04(1)(d)', citation: '555 CMR 3.04(1)(d)' },
      { anchorKey: '3.04(1)(e)', citation: '555 CMR 3.04(1)(e)' },
      { anchorKey: '3.04(1)(g)', citation: '555 CMR 3.04(1)(g)' },
      { anchorKey: '3.04(1)(h)', citation: '555 CMR 3.04(1)(h)' },
      { anchorKey: '3.04(4)(b)', citation: '555 CMR 3.04(4)(b)' },
    ],
    assumptions: [
      'Full-time municipal officers, seasonal reserve officers with arrest powers, and statutory special police officers exercise arrest authority.',
      'A town constable serving purely civil process without authority to execute criminal warrants or arrests falls under 555 CMR 3.04(4)(b).',
    ],
    expectedOutcome: 'Differentiated by Arrest Authority — Sworn/Special Covered; Civil-Only Constable Excluded',
    isSynthetic: true,
  },
  {
    category: 'dual_role',
    title: 'Dual-Role Employee — 80% Pier Operations Coordinator / 20% Sworn Special Harbor Officer',
    facts: {
      syntheticActor: 'Dual-Role Municipal Harbor Employee',
      role: '80% Waterfront Pier Operations Coordinator / 20% Sworn Special/Harbor Officer',
      scheduleSplit: {
        nonSwornOperationsPct: 80,
        swornEnforcementPct: 20,
      },
      supervisoryDuties: 'Exercises supervisory oversight of seasonal pier staff during enforcement shifts.',
      postCertificationStatus: 'dual_role_review_required',
    },
    citedProvisions: [
      { anchorKey: '3.04(2)', citation: '555 CMR 3.04(2)' },
      { anchorKey: '3.05(1)', citation: '555 CMR 3.05(1)' },
      { anchorKey: '3.06(1)(b)', citation: '555 CMR 3.06(1)(b)' },
      { anchorKey: '3.10(1)', citation: '555 CMR 3.10(1)' },
    ],
    assumptions: [
      'Employee divides scheduled hours between non-sworn pier operations and sworn special enforcement shifts.',
      'Appointing authority reports changes in dual-role assignments or supervisory rosters within 14 days under 555 CMR 3.10(1).',
    ],
    expectedOutcome: 'Covered for Sworn/Supervisory Shifts — Requires Roster Reporting',
    isSynthetic: true,
  },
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

function normalizeTextForDigest(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function computeWordingDigest(text) {
  return sha256(normalizeTextForDigest(text));
}

function normalizeCitedProvisions(citedProvisions) {
  if (!Array.isArray(citedProvisions) || citedProvisions.length === 0) {
    throw httpError(400, 'citedProvisions must be a non-empty array');
  }
  const seen = new Set();
  const out = [];
  for (const item of citedProvisions) {
    let anchorKey = '';
    let citation = '';
    if (typeof item === 'string') {
      anchorKey = item.trim();
      citation = anchorKey ? `555 CMR ${anchorKey}` : '';
    } else if (item && typeof item === 'object') {
      anchorKey = typeof item.anchorKey === 'string' ? item.anchorKey.trim() : '';
      citation =
        typeof item.citation === 'string' && item.citation.trim()
          ? item.citation.trim()
          : anchorKey
            ? `555 CMR ${anchorKey}`
            : '';
    }
    if (!anchorKey || anchorKey.length > 120) {
      throw httpError(400, 'Each cited provision must include a non-empty anchorKey');
    }
    if (!seen.has(anchorKey)) {
      seen.add(anchorKey);
      out.push({ anchorKey, citation });
    }
  }
  return out;
}

function normalizeAssumptions(assumptions) {
  if (assumptions === undefined || assumptions === null) return [];
  if (!Array.isArray(assumptions)) {
    throw httpError(400, 'assumptions must be an array');
  }
  return assumptions.map((a) => {
    if (typeof a !== 'string') {
      throw httpError(400, 'Each assumption must be a string');
    }
    return a.trim();
  }).filter(Boolean);
}

function normalizeFacts(facts) {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) {
    throw httpError(400, 'facts must be a JSON object');
  }
  return facts;
}

function formatScenario(row, knownBaselineAnchors = null) {
  if (!row) return null;
  const citedProvisions = Array.isArray(row.cited_provisions_json) ? row.cited_provisions_json : [];
  const formatted = {
    id: row.id,
    workspaceId: row.workspace_id,
    baselineEditionId: row.baseline_edition_id,
    title: row.title,
    category: row.category,
    facts: row.facts_json && typeof row.facts_json === 'object' ? row.facts_json : {},
    citedProvisions,
    assumptions: Array.isArray(row.assumptions_json) ? row.assumptions_json : [],
    expectedOutcome: row.expected_outcome || '',
    isSynthetic: Boolean(row.is_synthetic),
    createdBy: row.created_by ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
  if (knownBaselineAnchors instanceof Set) {
    const unknown = citedProvisions
      .map((c) => c && c.anchorKey)
      .filter((k) => k && !knownBaselineAnchors.has(k));
    formatted.unknownCitedAnchors = unknown;
    formatted.hasUnknownCitedAnchors = unknown.length > 0;
  }
  return formatted;
}

function formatAssessment(row) {
  if (!row) return null;
  return {
    id: row.id,
    scenarioId: row.scenario_id,
    workspaceId: row.workspace_id,
    targetType: row.target_type,
    baselineEditionId: row.baseline_edition_id,
    draftId: row.draft_id ?? null,
    revisionId: row.revision_id ?? null,
    assessmentState: row.assessment_state,
    outcomeLabel: row.outcome_label || '',
    reviewerNotes: row.reviewer_notes || '',
    citedWordingDigests:
      row.cited_wording_digests_json && typeof row.cited_wording_digests_json === 'object'
        ? row.cited_wording_digests_json
        : {},
    isStale: Boolean(row.is_stale),
    staleReason: row.stale_reason || '',
    assessedBy: row.assessed_by ?? null,
    assessedByLabel: row.assessed_by_label,
    assessedAt: row.assessed_at instanceof Date ? row.assessed_at.toISOString() : row.assessed_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    judgmentAttribution: 'Manual Reviewer Judgment',
  };
}

function buildBaselineWordingMap(effectiveProvisions) {
  const map = new Map();
  for (const p of effectiveProvisions || []) {
    if (p && p.anchorKey) {
      map.set(p.anchorKey, {
        anchorKey: p.anchorKey,
        text: p.textContent || '',
        status: 'active',
      });
    }
  }
  return map;
}

function buildDraftRevisionWordingMap(provisionsSnapshot) {
  const map = new Map();
  for (const p of provisionsSnapshot || []) {
    if (!p) continue;
    if (p.baselineAnchorKey) {
      map.set(p.baselineAnchorKey, {
        anchorKey: p.baselineAnchorKey,
        text: p.text || '',
        status: p.status || 'unchanged',
      });
    } else if (p.sectionNum && p.label) {
      const candidateKey = `${p.sectionNum}${p.label}`;
      if (!map.has(candidateKey)) {
        map.set(candidateKey, {
          anchorKey: candidateKey,
          text: p.text || '',
          status: p.status || 'inserted',
        });
      }
    }
  }
  return map;
}

function computeCitedWordingDigests(citedProvisions, wordingMap) {
  const digests = {};
  for (const item of citedProvisions || []) {
    const anchorKey = item && item.anchorKey;
    if (!anchorKey) continue;
    const entry = wordingMap.get(anchorKey);
    if (!entry) {
      digests[anchorKey] = MISSING_DIGEST_SENTINEL;
    } else if (entry.status === 'deleted') {
      digests[anchorKey] = DELETED_DIGEST_SENTINEL;
    } else {
      digests[anchorKey] = computeWordingDigest(entry.text);
    }
  }
  return digests;
}

function findChangedCitedAnchors(citedProvisions, storedDigests, currentDigests) {
  const stored = storedDigests && typeof storedDigests === 'object' ? storedDigests : {};
  const changed = [];
  for (const item of citedProvisions || []) {
    const anchorKey = item && item.anchorKey;
    if (!anchorKey) continue;
    const prev = Object.prototype.hasOwnProperty.call(stored, anchorKey)
      ? stored[anchorKey]
      : MISSING_DIGEST_SENTINEL;
    const cur = Object.prototype.hasOwnProperty.call(currentDigests, anchorKey)
      ? currentDigests[anchorKey]
      : MISSING_DIGEST_SENTINEL;
    if (prev !== cur) {
      changed.push(anchorKey);
    }
  }
  return changed;
}

async function resolveActor(db, { user, userId }) {
  if (user && user.id) {
    return {
      id: user.id,
      label: user.displayName || user.display_name || user.email || 'user',
    };
  }
  assertUuid(userId, 'userId');
  const res = await db.query(
    'SELECT id, email, display_name FROM users WHERE id = $1 LIMIT 1',
    [userId]
  );
  if (res.rowCount === 0) {
    throw httpError(401, 'User not found');
  }
  const row = res.rows[0];
  return {
    id: row.id,
    label: row.display_name || row.email || 'user',
  };
}

async function assertWorkspaceMember(db, workspaceService, workspaceId, userId, requiredCapabilities = null) {
  assertUuid(workspaceId, 'workspaceId');
  const membership = await workspaceService.getMembership(workspaceId, userId, {
    client: db,
    pool: db,
  });
  if (!membership) {
    throw httpError(403, 'Access denied');
  }
  if (requiredCapabilities) {
    const caps = Array.isArray(requiredCapabilities) ? requiredCapabilities : [requiredCapabilities];
    const allowed = caps.some((cap) => workspaceService.hasCapability(membership, cap));
    if (!allowed) {
      throw httpError(403, 'Access denied');
    }
  }
  return membership;
}

async function assertBaselineInWorkspace(db, workspaceId, baselineEditionId) {
  assertUuid(baselineEditionId, 'baselineEditionId');
  const res = await db.query('SELECT * FROM baseline_editions WHERE id = $1 LIMIT 1', [baselineEditionId]);
  if (res.rowCount === 0) {
    throw httpError(404, 'Baseline edition not found');
  }
  const row = res.rows[0];
  if (row.workspace_id !== workspaceId) {
    throw httpError(403, 'Baseline edition belongs to a different workspace');
  }
  return row;
}

async function listScenarios(pool, opts = {}) {
  const {
    workspaceService = defaultWorkspaceService,
    userId,
    workspaceId,
    baselineEditionId = null,
  } = opts;

  await assertWorkspaceMember(pool, workspaceService, workspaceId, userId);

  const params = [workspaceId];
  const conditions = ['workspace_id = $1'];
  if (baselineEditionId) {
    await assertBaselineInWorkspace(pool, workspaceId, baselineEditionId);
    params.push(baselineEditionId);
    conditions.push(`baseline_edition_id = $${params.length}`);
  }

  const res = await pool.query(
    `SELECT *
     FROM rule_lab_scenarios
     WHERE ${conditions.join(' AND ')}
     ORDER BY created_at ASC, id ASC`,
    params
  );

  const anchorSetByEdition = new Map();
  if (baselineEditionId) {
    const provs = await baselineService.getEffectiveBaselineProvisions(pool, baselineEditionId);
    anchorSetByEdition.set(baselineEditionId, new Set(provs.map((p) => p.anchorKey)));
  }

  return {
    notice: MANUAL_JUDGMENT_NOTICE,
    scenarios: res.rows.map((r) => formatScenario(r, anchorSetByEdition.get(r.baseline_edition_id) || null)),
  };
}

async function createScenario(pool, opts = {}) {
  const {
    workspaceService = defaultWorkspaceService,
    user,
    userId,
    workspaceId,
    baselineEditionId,
    title,
    category = 'custom',
    facts,
    citedProvisions,
    assumptions = [],
    expectedOutcome = '',
    isSynthetic = true,
  } = opts;

  const actor = await resolveActor(pool, { user, userId });
  await assertWorkspaceMember(pool, workspaceService, workspaceId, actor.id, [
    'review',
    'amendment_drafting',
  ]);

  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  if (!cleanTitle || cleanTitle.length > 250) {
    throw httpError(400, 'title must be 1 to 250 characters');
  }
  if (typeof category !== 'string' || !VALID_CATEGORIES.has(category)) {
    throw httpError(400, `category must be one of: ${[...VALID_CATEGORIES].join(', ')}`);
  }
  const cleanFacts = normalizeFacts(facts);
  const cleanCited = normalizeCitedProvisions(citedProvisions);
  const cleanAssumptions = normalizeAssumptions(assumptions);
  const cleanExpectedOutcome = typeof expectedOutcome === 'string' ? expectedOutcome.trim() : '';
  const cleanSynthetic = typeof isSynthetic === 'boolean' ? isSynthetic : Boolean(isSynthetic);

  return withTransaction(pool, async (client) => {
    await assertBaselineInWorkspace(client, workspaceId, baselineEditionId);

    const effective = await baselineService.getEffectiveBaselineProvisions(client, baselineEditionId);
    const knownAnchors = new Set(effective.map((p) => p.anchorKey));
    const unknownCitedAnchors = cleanCited
      .map((c) => c.anchorKey)
      .filter((k) => !knownAnchors.has(k));

    const ins = await client.query(
      `INSERT INTO rule_lab_scenarios (
         workspace_id, baseline_edition_id, title, category,
         facts_json, cited_provisions_json, assumptions_json,
         expected_outcome, is_synthetic, created_by
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10)
       RETURNING *`,
      [
        workspaceId,
        baselineEditionId,
        cleanTitle,
        category,
        JSON.stringify(cleanFacts),
        JSON.stringify(cleanCited),
        JSON.stringify(cleanAssumptions),
        cleanExpectedOutcome,
        cleanSynthetic,
        actor.id,
      ]
    );
    const row = ins.rows[0];

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('rule_lab', $1, $2, $3, 'rule_lab_scenario_created', 'rule_lab_scenario', $4, $5::jsonb)`,
      [
        workspaceId,
        actor.id,
        actor.label,
        row.id,
        JSON.stringify({
          baselineEditionId,
          category,
          isSynthetic: cleanSynthetic,
          citedAnchorKeys: cleanCited.map((c) => c.anchorKey),
          unknownCitedAnchors,
        }),
      ]
    );

    return {
      status: 201,
      body: {
        notice: MANUAL_JUDGMENT_NOTICE,
        scenario: formatScenario(row, knownAnchors),
        unknownCitedAnchors,
      },
    };
  });
}

async function seedDefaultScenarios(pool, opts = {}) {
  const {
    workspaceService = defaultWorkspaceService,
    user,
    userId,
    workspaceId,
    baselineEditionId,
  } = opts;

  const actor = await resolveActor(pool, { user, userId });
  await assertWorkspaceMember(pool, workspaceService, workspaceId, actor.id, [
    'review',
    'amendment_drafting',
  ]);

  return withTransaction(pool, async (client) => {
    await assertBaselineInWorkspace(client, workspaceId, baselineEditionId);

    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `rule-lab-seed:${workspaceId}:${baselineEditionId}`,
    ]);

    const effective = await baselineService.getEffectiveBaselineProvisions(client, baselineEditionId);
    const knownAnchors = new Set(effective.map((p) => p.anchorKey));

    const existingRes = await client.query(
      `SELECT *
       FROM rule_lab_scenarios
       WHERE workspace_id = $1
         AND baseline_edition_id = $2
         AND is_synthetic = true
         AND category IN ('maritime_duties', 'appointment_type', 'dual_role')
       ORDER BY created_at ASC, id ASC`,
      [workspaceId, baselineEditionId]
    );

    const byCategory = new Map();
    for (const r of existingRes.rows) {
      if (!byCategory.has(r.category)) {
        byCategory.set(r.category, r);
      }
    }

    const seededRows = [];
    let newlySeededCount = 0;

    for (const def of DEFAULT_SYNTHETIC_SCENARIOS) {
      if (byCategory.has(def.category)) {
        seededRows.push(byCategory.get(def.category));
        continue;
      }

      const ins = await client.query(
        `INSERT INTO rule_lab_scenarios (
           workspace_id, baseline_edition_id, title, category,
           facts_json, cited_provisions_json, assumptions_json,
           expected_outcome, is_synthetic, created_by
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, true, $9)
         RETURNING *`,
        [
          workspaceId,
          baselineEditionId,
          def.title,
          def.category,
          JSON.stringify(def.facts),
          JSON.stringify(def.citedProvisions),
          JSON.stringify(def.assumptions),
          def.expectedOutcome,
          actor.id,
        ]
      );
      seededRows.push(ins.rows[0]);
      newlySeededCount += 1;
    }

    if (newlySeededCount > 0) {
      await client.query(
        `INSERT INTO editorial_events (
           event_category, workspace_id, actor_user_id, actor_label, action,
           target_type, target_id, metadata
         ) VALUES ('rule_lab', $1, $2, $3, 'rule_lab_defaults_seeded', 'baseline_edition', $4, $5::jsonb)`,
        [
          workspaceId,
          actor.id,
          actor.label,
          baselineEditionId,
          JSON.stringify({
            newlySeededCount,
            totalDefaultScenarios: seededRows.length,
            categories: seededRows.map((r) => r.category),
          }),
        ]
      );
    }

    return {
      status: newlySeededCount > 0 ? 201 : 200,
      body: {
        notice: MANUAL_JUDGMENT_NOTICE,
        newlySeededCount,
        scenarios: seededRows.map((r) => formatScenario(r, knownAnchors)),
      },
    };
  });
}

async function upsertAssessment(pool, opts = {}) {
  const {
    workspaceService = defaultWorkspaceService,
    user,
    userId,
    scenarioId,
    targetType,
    baselineEditionId = null,
    draftId = null,
    revisionId = null,
    assessmentState,
    outcomeLabel = '',
    reviewerNotes = '',
  } = opts;

  assertUuid(scenarioId, 'scenarioId');
  if (typeof targetType !== 'string' || !VALID_TARGET_TYPES.has(targetType)) {
    throw httpError(400, "targetType must be 'baseline' or 'draft_revision'");
  }
  if (typeof assessmentState !== 'string' || !VALID_ASSESSMENT_STATES.has(assessmentState)) {
    throw httpError(400, "assessmentState must be 'assessed', 'unresolved', or 'unassessed'");
  }
  const cleanOutcome = typeof outcomeLabel === 'string' ? outcomeLabel.trim() : '';
  const cleanNotes = typeof reviewerNotes === 'string' ? reviewerNotes.trim() : '';
  if (assessmentState === 'assessed' && !cleanOutcome) {
    throw httpError(400, 'outcomeLabel is required when assessmentState is assessed');
  }

  const actor = await resolveActor(pool, { user, userId });

  return withTransaction(pool, async (client) => {
    const scRes = await client.query('SELECT * FROM rule_lab_scenarios WHERE id = $1 LIMIT 1', [
      scenarioId,
    ]);
    if (scRes.rowCount === 0) {
      throw httpError(404, 'Rule Lab scenario not found');
    }
    const scenario = scRes.rows[0];

    await assertWorkspaceMember(client, workspaceService, scenario.workspace_id, actor.id, 'review');

    let effectiveBaselineEditionId = scenario.baseline_edition_id;
    if (baselineEditionId !== null && baselineEditionId !== undefined) {
      const edRow = await assertBaselineInWorkspace(client, scenario.workspace_id, baselineEditionId);
      if (edRow.id !== scenario.baseline_edition_id) {
        throw httpError(422, 'baselineEditionId does not match the scenario baselineEditionId');
      }
      effectiveBaselineEditionId = edRow.id;
    }

    const citedProvisions = Array.isArray(scenario.cited_provisions_json)
      ? scenario.cited_provisions_json
      : [];

    let resolvedDraftId = null;
    let resolvedRevisionId = null;
    let wordingMap;

    if (targetType === 'baseline') {
      if (draftId !== null && draftId !== undefined) {
        throw httpError(400, 'draftId must be null for baseline assessments');
      }
      if (revisionId !== null && revisionId !== undefined) {
        throw httpError(400, 'revisionId must be null for baseline assessments');
      }
      const effective = await baselineService.getEffectiveBaselineProvisions(
        client,
        effectiveBaselineEditionId
      );
      wordingMap = buildBaselineWordingMap(effective);
    } else {
      assertUuid(draftId, 'draftId');
      const dRes = await client.query('SELECT * FROM amendment_drafts WHERE id = $1 LIMIT 1', [
        draftId,
      ]);
      if (dRes.rowCount === 0) {
        throw httpError(404, 'Amendment draft not found');
      }
      const draft = dRes.rows[0];
      if (draft.workspace_id !== scenario.workspace_id) {
        throw httpError(403, 'Amendment draft belongs to a different workspace');
      }
      if (draft.baseline_edition_id !== effectiveBaselineEditionId) {
        throw httpError(422, 'Amendment draft belongs to a different baseline edition than the scenario');
      }
      resolvedDraftId = draft.id;

      const targetRevId = revisionId ? assertUuid(revisionId, 'revisionId') : draft.current_revision_id;
      if (!targetRevId) {
        throw httpError(422, 'Amendment draft has no revisions yet');
      }
      const rRes = await client.query(
        'SELECT * FROM amendment_revisions WHERE id = $1 AND draft_id = $2 LIMIT 1',
        [targetRevId, draft.id]
      );
      if (rRes.rowCount === 0) {
        throw httpError(404, 'Amendment revision not found for draft');
      }
      const rev = rRes.rows[0];
      resolvedRevisionId = rev.id;
      wordingMap = buildDraftRevisionWordingMap(rev.provisions_snapshot_json);
    }

    const digests = computeCitedWordingDigests(citedProvisions, wordingMap);

    let savedRow;
    if (targetType === 'baseline') {
      const upRes = await client.query(
        `INSERT INTO rule_lab_assessments (
           scenario_id, workspace_id, target_type, baseline_edition_id,
           draft_id, revision_id, assessment_state, outcome_label,
           reviewer_notes, cited_wording_digests_json, is_stale, stale_reason,
           assessed_by, assessed_by_label, assessed_at, updated_at
         ) VALUES (
           $1, $2, 'baseline', $3,
           NULL, NULL, $4, $5,
           $6, $7::jsonb, false, '',
           $8, $9, now(), now()
         )
         ON CONFLICT (scenario_id, baseline_edition_id) WHERE target_type = 'baseline'
         DO UPDATE SET
           assessment_state = EXCLUDED.assessment_state,
           outcome_label = EXCLUDED.outcome_label,
           reviewer_notes = EXCLUDED.reviewer_notes,
           cited_wording_digests_json = EXCLUDED.cited_wording_digests_json,
           is_stale = false,
           stale_reason = '',
           assessed_by = EXCLUDED.assessed_by,
           assessed_by_label = EXCLUDED.assessed_by_label,
           assessed_at = now(),
           updated_at = now()
         RETURNING *`,
        [
          scenario.id,
          scenario.workspace_id,
          effectiveBaselineEditionId,
          assessmentState,
          cleanOutcome,
          cleanNotes,
          JSON.stringify(digests),
          actor.id,
          actor.label,
        ]
      );
      savedRow = upRes.rows[0];
    } else {
      const upRes = await client.query(
        `INSERT INTO rule_lab_assessments (
           scenario_id, workspace_id, target_type, baseline_edition_id,
           draft_id, revision_id, assessment_state, outcome_label,
           reviewer_notes, cited_wording_digests_json, is_stale, stale_reason,
           assessed_by, assessed_by_label, assessed_at, updated_at
         ) VALUES (
           $1, $2, 'draft_revision', $3,
           $4, $5, $6, $7,
           $8, $9::jsonb, false, '',
           $10, $11, now(), now()
         )
         ON CONFLICT (scenario_id, revision_id) WHERE target_type = 'draft_revision'
         DO UPDATE SET
           draft_id = EXCLUDED.draft_id,
           assessment_state = EXCLUDED.assessment_state,
           outcome_label = EXCLUDED.outcome_label,
           reviewer_notes = EXCLUDED.reviewer_notes,
           cited_wording_digests_json = EXCLUDED.cited_wording_digests_json,
           is_stale = false,
           stale_reason = '',
           assessed_by = EXCLUDED.assessed_by,
           assessed_by_label = EXCLUDED.assessed_by_label,
           assessed_at = now(),
           updated_at = now()
         RETURNING *`,
        [
          scenario.id,
          scenario.workspace_id,
          effectiveBaselineEditionId,
          resolvedDraftId,
          resolvedRevisionId,
          assessmentState,
          cleanOutcome,
          cleanNotes,
          JSON.stringify(digests),
          actor.id,
          actor.label,
        ]
      );
      savedRow = upRes.rows[0];
    }

    await client.query(
      `INSERT INTO editorial_events (
         event_category, workspace_id, actor_user_id, actor_label, action,
         target_type, target_id, metadata
       ) VALUES ('rule_lab', $1, $2, $3, 'rule_lab_assessment_saved', 'rule_lab_assessment', $4, $5::jsonb)`,
      [
        scenario.workspace_id,
        actor.id,
        actor.label,
        savedRow.id,
        JSON.stringify({
          scenarioId: scenario.id,
          targetType,
          baselineEditionId: effectiveBaselineEditionId,
          draftId: resolvedDraftId,
          revisionId: resolvedRevisionId,
          assessmentState,
        }),
      ]
    );

    return {
      status: 200,
      body: {
        notice: MANUAL_JUDGMENT_NOTICE,
        assessment: formatAssessment(savedRow),
      },
    };
  });
}

async function evaluateStalenessForTarget(db, {
  scenario,
  targetType,
  baselineEditionId,
  draftId = null,
  revisionId = null,
  revisionNumber = null,
  wordingMap = null,
  persist = true,
}) {
  const citedProvisions = Array.isArray(scenario.cited_provisions_json)
    ? scenario.cited_provisions_json
    : Array.isArray(scenario.citedProvisions)
      ? scenario.citedProvisions
      : [];

  let resolvedWordingMap = wordingMap;
  if (!resolvedWordingMap) {
    if (targetType === 'baseline') {
      const effective = await baselineService.getEffectiveBaselineProvisions(db, baselineEditionId);
      resolvedWordingMap = buildBaselineWordingMap(effective);
    } else {
      const revRes = await db.query(
        'SELECT revision_number, provisions_snapshot_json FROM amendment_revisions WHERE id = $1 LIMIT 1',
        [revisionId]
      );
      const rev = revRes.rows[0];
      if (!rev) {
        throw httpError(404, 'Amendment revision not found');
      }
      if (revisionNumber === null || revisionNumber === undefined) {
        revisionNumber = rev.revision_number;
      }
      resolvedWordingMap = buildDraftRevisionWordingMap(rev.provisions_snapshot_json);
    }
  }

  const currentDigests = computeCitedWordingDigests(citedProvisions, resolvedWordingMap);

  if (targetType === 'baseline') {
    const aRes = await db.query(
      `SELECT * FROM rule_lab_assessments
       WHERE scenario_id = $1 AND baseline_edition_id = $2 AND target_type = 'baseline'
       LIMIT 1`,
      [scenario.id, baselineEditionId]
    );
    if (aRes.rowCount === 0) {
      return {
        state: 'unassessed',
        isStale: false,
        staleReason: '',
        changedAnchors: [],
        assessment: null,
        carriedFromPriorRevision: false,
        assessedRevisionId: null,
        assessedRevisionNumber: null,
        judgmentAttribution: 'Manual Reviewer Judgment',
      };
    }

    let row = aRes.rows[0];
    if (row.assessment_state === 'unassessed') {
      return {
        state: 'unassessed',
        isStale: Boolean(row.is_stale),
        staleReason: row.stale_reason || '',
        changedAnchors: [],
        assessment: formatAssessment(row),
        carriedFromPriorRevision: false,
        assessedRevisionId: null,
        assessedRevisionNumber: null,
        judgmentAttribution: 'Manual Reviewer Judgment',
      };
    }

    const changedAnchors = findChangedCitedAnchors(
      citedProvisions,
      row.cited_wording_digests_json,
      currentDigests
    );

    if (changedAnchors.length > 0) {
      const staleReason = `Cited baseline provision(s) changed since assessment: ${changedAnchors.join(', ')}`;
      if (persist && (!row.is_stale || row.stale_reason !== staleReason)) {
        const upd = await db.query(
          `UPDATE rule_lab_assessments
           SET is_stale = true, stale_reason = $2, updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [row.id, staleReason]
        );
        if (upd.rowCount > 0) row = upd.rows[0];
      } else {
        row = { ...row, is_stale: true, stale_reason: staleReason };
      }
      return {
        state: 'stale',
        isStale: true,
        staleReason,
        changedAnchors,
        assessment: formatAssessment(row),
        carriedFromPriorRevision: false,
        assessedRevisionId: null,
        assessedRevisionNumber: null,
        judgmentAttribution: 'Manual Reviewer Judgment',
      };
    }

    if (row.is_stale) {
      return {
        state: 'stale',
        isStale: true,
        staleReason: row.stale_reason || 'Marked stale',
        changedAnchors: [],
        assessment: formatAssessment(row),
        carriedFromPriorRevision: false,
        assessedRevisionId: null,
        assessedRevisionNumber: null,
        judgmentAttribution: 'Manual Reviewer Judgment',
      };
    }

    return {
      state: row.assessment_state,
      isStale: false,
      staleReason: '',
      changedAnchors: [],
      assessment: formatAssessment(row),
      carriedFromPriorRevision: false,
      assessedRevisionId: null,
      assessedRevisionNumber: null,
      judgmentAttribution: 'Manual Reviewer Judgment',
    };
  }

  // targetType === 'draft_revision'
  if (revisionNumber === null || revisionNumber === undefined) {
    const rMeta = await db.query(
      'SELECT revision_number FROM amendment_revisions WHERE id = $1 LIMIT 1',
      [revisionId]
    );
    revisionNumber = rMeta.rows[0] ? rMeta.rows[0].revision_number : 0;
  }

  const directRes = await db.query(
    `SELECT * FROM rule_lab_assessments
     WHERE scenario_id = $1 AND revision_id = $2 AND target_type = 'draft_revision'
     LIMIT 1`,
    [scenario.id, revisionId]
  );

  if (directRes.rowCount > 0) {
    let row = directRes.rows[0];
    if (row.assessment_state === 'unassessed') {
      return {
        state: 'unassessed',
        isStale: Boolean(row.is_stale),
        staleReason: row.stale_reason || '',
        changedAnchors: [],
        assessment: formatAssessment(row),
        carriedFromPriorRevision: false,
        assessedRevisionId: revisionId,
        assessedRevisionNumber: revisionNumber,
        judgmentAttribution: 'Manual Reviewer Judgment',
      };
    }

    const changedAnchors = findChangedCitedAnchors(
      citedProvisions,
      row.cited_wording_digests_json,
      currentDigests
    );

    if (changedAnchors.length > 0) {
      const staleReason = `Cited provision(s) changed since R${revisionNumber}: ${changedAnchors.join(', ')}`;
      if (persist && (!row.is_stale || row.stale_reason !== staleReason)) {
        const upd = await db.query(
          `UPDATE rule_lab_assessments
           SET is_stale = true, stale_reason = $2, updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [row.id, staleReason]
        );
        if (upd.rowCount > 0) row = upd.rows[0];
      } else {
        row = { ...row, is_stale: true, stale_reason: staleReason };
      }
      return {
        state: 'stale',
        isStale: true,
        staleReason,
        changedAnchors,
        assessment: formatAssessment(row),
        carriedFromPriorRevision: false,
        assessedRevisionId: revisionId,
        assessedRevisionNumber: revisionNumber,
        judgmentAttribution: 'Manual Reviewer Judgment',
      };
    }

    if (row.is_stale) {
      return {
        state: 'stale',
        isStale: true,
        staleReason: row.stale_reason || 'Marked stale',
        changedAnchors: [],
        assessment: formatAssessment(row),
        carriedFromPriorRevision: false,
        assessedRevisionId: revisionId,
        assessedRevisionNumber: revisionNumber,
        judgmentAttribution: 'Manual Reviewer Judgment',
      };
    }

    return {
      state: row.assessment_state,
      isStale: false,
      staleReason: '',
      changedAnchors: [],
      assessment: formatAssessment(row),
      carriedFromPriorRevision: false,
      assessedRevisionId: revisionId,
      assessedRevisionNumber: revisionNumber,
      judgmentAttribution: 'Manual Reviewer Judgment',
    };
  }

  // No direct assessment on this revision: look up most recent prior revision assessment on this draft
  const priorRes = await db.query(
    `SELECT a.*, r.revision_number AS assessed_revision_number
     FROM rule_lab_assessments a
     JOIN amendment_revisions r ON r.id = a.revision_id
     WHERE a.scenario_id = $1
       AND a.draft_id = $2
       AND a.target_type = 'draft_revision'
       AND r.revision_number < $3
     ORDER BY r.revision_number DESC, a.updated_at DESC
     LIMIT 1`,
    [scenario.id, draftId, revisionNumber]
  );

  if (priorRes.rowCount === 0) {
    return {
      state: 'unassessed',
      isStale: false,
      staleReason: '',
      changedAnchors: [],
      assessment: null,
      carriedFromPriorRevision: false,
      assessedRevisionId: null,
      assessedRevisionNumber: null,
      judgmentAttribution: 'Manual Reviewer Judgment',
    };
  }

  let priorRow = priorRes.rows[0];
  const priorRevNum = priorRow.assessed_revision_number;

  if (priorRow.assessment_state === 'unassessed') {
    return {
      state: 'unassessed',
      isStale: false,
      staleReason: '',
      changedAnchors: [],
      assessment: formatAssessment(priorRow),
      carriedFromPriorRevision: true,
      assessedRevisionId: priorRow.revision_id,
      assessedRevisionNumber: priorRevNum,
      judgmentAttribution: 'Manual Reviewer Judgment',
    };
  }

  const changedAnchors = findChangedCitedAnchors(
    citedProvisions,
    priorRow.cited_wording_digests_json,
    currentDigests
  );

  if (changedAnchors.length > 0) {
    const staleReason = `Cited provision(s) changed since R${priorRevNum}: ${changedAnchors.join(', ')}`;
    if (persist && (!priorRow.is_stale || priorRow.stale_reason !== staleReason)) {
      const upd = await db.query(
        `UPDATE rule_lab_assessments
         SET is_stale = true, stale_reason = $2, updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [priorRow.id, staleReason]
      );
      if (upd.rowCount > 0) priorRow = upd.rows[0];
    } else {
      priorRow = { ...priorRow, is_stale: true, stale_reason: staleReason };
    }
    return {
      state: 'stale',
      isStale: true,
      staleReason,
      changedAnchors,
      assessment: formatAssessment(priorRow),
      carriedFromPriorRevision: true,
      assessedRevisionId: priorRow.revision_id,
      assessedRevisionNumber: priorRevNum,
      judgmentAttribution: 'Manual Reviewer Judgment',
    };
  }

  // All cited provisions match between prior assessed revision and target revision
  return {
    state: priorRow.assessment_state,
    isStale: false,
    staleReason: '',
    changedAnchors: [],
    assessment: formatAssessment(priorRow),
    carriedFromPriorRevision: true,
    assessedRevisionId: priorRow.revision_id,
    assessedRevisionNumber: priorRevNum,
    judgmentAttribution: 'Manual Reviewer Judgment',
  };
}

function normalizeOutcome(outcome) {
  return String(outcome || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function classifyComparisonPair(scenario, baseEval, altEval, draftMeta) {
  const baseEntry = {
    scenarioId: scenario.id,
    scenarioTitle: scenario.title,
    category: scenario.category,
    expectedOutcome: scenario.expected_outcome || '',
    draftId: draftMeta.draftId,
    draftName: draftMeta.draftName,
    revisionId: draftMeta.revisionId,
    revisionNumber: draftMeta.revisionNumber,
    baseline: baseEval,
    alternative: altEval,
    judgmentAttribution: 'Manual Reviewer Judgment',
  };

  if (
    baseEval.isStale ||
    altEval.isStale ||
    baseEval.state === 'stale' ||
    altEval.state === 'stale' ||
    baseEval.state === 'unassessed' ||
    altEval.state === 'unassessed'
  ) {
    const subState =
      baseEval.isStale || altEval.isStale || baseEval.state === 'stale' || altEval.state === 'stale'
        ? 'stale'
        : 'unassessed';
    return {
      bucket: 'untestedOrStale',
      entry: {
        ...baseEntry,
        classification: 'untestedOrStale',
        subState,
      },
    };
  }

  if (baseEval.state === 'unresolved' || altEval.state === 'unresolved') {
    return {
      bucket: 'unresolved',
      entry: {
        ...baseEntry,
        classification: 'unresolved',
        subState: null,
      },
    };
  }

  const baseOutcome = normalizeOutcome(baseEval.assessment && baseEval.assessment.outcomeLabel);
  const altOutcome = normalizeOutcome(altEval.assessment && altEval.assessment.outcomeLabel);

  if (baseOutcome !== altOutcome) {
    return {
      bucket: 'changed',
      entry: {
        ...baseEntry,
        classification: 'changed',
        subState: null,
      },
    };
  }

  return {
    bucket: 'unchanged',
    entry: {
      ...baseEntry,
      classification: 'unchanged',
      subState: null,
    },
  };
}

function parseDraftIds(rawDraftIds) {
  if (rawDraftIds === undefined || rawDraftIds === null || rawDraftIds === '') {
    return [];
  }
  const items = Array.isArray(rawDraftIds) ? rawDraftIds : String(rawDraftIds).split(',');
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    assertUuid(trimmed, 'draftId');
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function parseRevisionIdsMap(rawRevisionIds) {
  if (!rawRevisionIds) return {};
  if (typeof rawRevisionIds === 'string') {
    try {
      const parsed = JSON.parse(rawRevisionIds);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      throw httpError(400, 'Invalid revisionIds JSON parameter');
    }
  }
  if (typeof rawRevisionIds === 'object' && !Array.isArray(rawRevisionIds)) {
    return rawRevisionIds;
  }
  throw httpError(400, 'Invalid revisionIds parameter');
}

async function compareScenarios(pool, opts = {}) {
  const {
    workspaceService = defaultWorkspaceService,
    userId,
    workspaceId,
    baselineEditionId,
    draftIds: rawDraftIds = [],
    revisionIds: rawRevisionIds = {},
  } = opts;

  await assertWorkspaceMember(pool, workspaceService, workspaceId, userId);
  const editionRow = await assertBaselineInWorkspace(pool, workspaceId, baselineEditionId);

  const draftIds = parseDraftIds(rawDraftIds);
  const revisionIdOverrides = parseRevisionIdsMap(rawRevisionIds);

  const effectiveBaseline = await baselineService.getEffectiveBaselineProvisions(
    pool,
    baselineEditionId
  );
  const knownAnchors = new Set(effectiveBaseline.map((p) => p.anchorKey));
  const baselineWordingMap = buildBaselineWordingMap(effectiveBaseline);

  const draftTargets = [];
  for (const dId of draftIds) {
    const dRes = await pool.query('SELECT * FROM amendment_drafts WHERE id = $1 LIMIT 1', [dId]);
    if (dRes.rowCount === 0) {
      throw httpError(404, `Amendment draft ${dId} not found`);
    }
    const draft = dRes.rows[0];
    if (draft.workspace_id !== workspaceId) {
      throw httpError(403, 'Cannot compare amendment drafts from another workspace');
    }
    if (draft.baseline_edition_id !== baselineEditionId) {
      throw httpError(422, `Amendment draft ${dId} does not belong to baselineEditionId ${baselineEditionId}`);
    }
    const requestedRevId = revisionIdOverrides[dId]
      ? assertUuid(revisionIdOverrides[dId], 'revisionId')
      : draft.current_revision_id;
    if (!requestedRevId) {
      throw httpError(422, `Amendment draft ${dId} has no revisions`);
    }
    const rRes = await pool.query(
      'SELECT * FROM amendment_revisions WHERE id = $1 AND draft_id = $2 LIMIT 1',
      [requestedRevId, dId]
    );
    if (rRes.rowCount === 0) {
      throw httpError(404, `Revision ${requestedRevId} not found for draft ${dId}`);
    }
    const rev = rRes.rows[0];
    draftTargets.push({
      draftId: draft.id,
      draftName: draft.name,
      revisionId: rev.id,
      revisionNumber: rev.revision_number,
      wordingMap: buildDraftRevisionWordingMap(rev.provisions_snapshot_json),
    });
  }

  const scRes = await pool.query(
    `SELECT *
     FROM rule_lab_scenarios
     WHERE workspace_id = $1 AND baseline_edition_id = $2
     ORDER BY created_at ASC, id ASC`,
    [workspaceId, baselineEditionId]
  );

  const aggregateBuckets = {
    changed: [],
    unchanged: [],
    unresolved: [],
    untestedOrStale: [],
  };

  const altResultsMap = new Map(
    draftTargets.map((dt) => [
      dt.draftId,
      {
        draftId: dt.draftId,
        draftName: dt.draftName,
        revisionId: dt.revisionId,
        revisionNumber: dt.revisionNumber,
        buckets: {
          changed: [],
          unchanged: [],
          unresolved: [],
          untestedOrStale: [],
        },
      },
    ])
  );

  const matrix = [];

  for (const scRow of scRes.rows) {
    const baseEval = await evaluateStalenessForTarget(pool, {
      scenario: scRow,
      targetType: 'baseline',
      baselineEditionId,
      wordingMap: baselineWordingMap,
      persist: true,
    });

    const altEvals = {};
    for (const dt of draftTargets) {
      const altEval = await evaluateStalenessForTarget(pool, {
        scenario: scRow,
        targetType: 'draft_revision',
        baselineEditionId,
        draftId: dt.draftId,
        revisionId: dt.revisionId,
        revisionNumber: dt.revisionNumber,
        wordingMap: dt.wordingMap,
        persist: true,
      });
      altEvals[dt.draftId] = altEval;

      const { bucket, entry } = classifyComparisonPair(scRow, baseEval, altEval, dt);
      altResultsMap.get(dt.draftId).buckets[bucket].push(entry);
      aggregateBuckets[bucket].push(entry);
    }

    if (draftTargets.length === 0) {
      // Baseline-only summary classification
      const baseSummaryEntry = {
        scenarioId: scRow.id,
        scenarioTitle: scRow.title,
        category: scRow.category,
        expectedOutcome: scRow.expected_outcome || '',
        baseline: baseEval,
        judgmentAttribution: 'Manual Reviewer Judgment',
      };
      if (baseEval.isStale || baseEval.state === 'stale' || baseEval.state === 'unassessed') {
        aggregateBuckets.untestedOrStale.push({
          ...baseSummaryEntry,
          classification: 'untestedOrStale',
          subState: baseEval.isStale || baseEval.state === 'stale' ? 'stale' : 'unassessed',
        });
      } else if (baseEval.state === 'unresolved') {
        aggregateBuckets.unresolved.push({
          ...baseSummaryEntry,
          classification: 'unresolved',
          subState: null,
        });
      }
    }

    matrix.push({
      scenario: formatScenario(scRow, knownAnchors),
      baseline: baseEval,
      alternatives: altEvals,
    });
  }

  const alternatives = draftTargets.map((dt) => {
    const res = altResultsMap.get(dt.draftId);
    const staleCount = res.buckets.untestedOrStale.filter((e) => e.subState === 'stale').length;
    const unassessedCount = res.buckets.untestedOrStale.filter((e) => e.subState === 'unassessed').length;
    return {
      ...res,
      counts: {
        totalScenarios: scRes.rows.length,
        changed: res.buckets.changed.length,
        unchanged: res.buckets.unchanged.length,
        unresolved: res.buckets.unresolved.length,
        untestedOrStale: res.buckets.untestedOrStale.length,
        stale: staleCount,
        unassessed: unassessedCount,
      },
    };
  });

  const totalStale = aggregateBuckets.untestedOrStale.filter((e) => e.subState === 'stale').length;
  const totalUnassessed = aggregateBuckets.untestedOrStale.filter(
    (e) => e.subState === 'unassessed'
  ).length;

  return {
    notice: MANUAL_JUDGMENT_NOTICE,
    workspaceId,
    baselineEdition: {
      id: editionRow.id,
      regulationCode: editionRow.regulation_code,
      title: editionRow.title,
      editionDate:
        editionRow.edition_date instanceof Date
          ? editionRow.edition_date.toISOString().slice(0, 10)
          : String(editionRow.edition_date).slice(0, 10),
      verificationStatus: editionRow.verification_status,
    },
    alternatives,
    buckets: aggregateBuckets,
    counts: {
      totalScenarios: scRes.rows.length,
      totalPairs:
        draftTargets.length > 0 ? scRes.rows.length * draftTargets.length : scRes.rows.length,
      changed: aggregateBuckets.changed.length,
      unchanged: aggregateBuckets.unchanged.length,
      unresolved: aggregateBuckets.unresolved.length,
      untestedOrStale: aggregateBuckets.untestedOrStale.length,
      stale: totalStale,
      unassessed: totalUnassessed,
    },
    matrix,
  };
}

async function evaluateDraftReadiness(db, {
  workspaceId,
  baselineEditionId,
  draftId,
  revisionId,
  revisionNumber,
  provisionsSnapshot,
  persist = true,
}) {
  const scRes = await db.query(
    `SELECT *
     FROM rule_lab_scenarios
     WHERE workspace_id = $1 AND baseline_edition_id = $2
     ORDER BY created_at ASC, id ASC`,
    [workspaceId, baselineEditionId]
  );

  const wordingMap = buildDraftRevisionWordingMap(provisionsSnapshot);
  const staleAssessments = [];
  const unresolvedScenarios = [];
  const unassessedScenarios = [];

  for (const scRow of scRes.rows) {
    const evalRes = await evaluateStalenessForTarget(db, {
      scenario: scRow,
      targetType: 'draft_revision',
      baselineEditionId,
      draftId,
      revisionId,
      revisionNumber,
      wordingMap,
      persist,
    });

    if (evalRes.isStale || evalRes.state === 'stale') {
      staleAssessments.push({
        scenarioId: scRow.id,
        scenarioTitle: scRow.title,
        category: scRow.category,
        assessmentId: evalRes.assessment ? evalRes.assessment.id : null,
        assessedRevisionId: evalRes.assessedRevisionId,
        assessedRevisionNumber: evalRes.assessedRevisionNumber,
        staleReason: evalRes.staleReason,
        changedAnchors: evalRes.changedAnchors,
      });
    } else if (evalRes.state === 'unassessed') {
      unassessedScenarios.push({
        scenarioId: scRow.id,
        scenarioTitle: scRow.title,
        category: scRow.category,
      });
    } else if (evalRes.state === 'unresolved') {
      unresolvedScenarios.push({
        scenarioId: scRow.id,
        scenarioTitle: scRow.title,
        category: scRow.category,
        assessmentId: evalRes.assessment ? evalRes.assessment.id : null,
        outcomeLabel: evalRes.assessment ? evalRes.assessment.outcomeLabel : '',
        reviewerNotes: evalRes.assessment ? evalRes.assessment.reviewerNotes : '',
      });
    }
  }

  return {
    notice: MANUAL_JUDGMENT_NOTICE,
    totalScenarios: scRes.rows.length,
    staleAssessments,
    unresolvedScenarios,
    unassessedScenarios,
  };
}

module.exports = {
  MANUAL_JUDGMENT_NOTICE,
  DEFAULT_SYNTHETIC_SCENARIOS,
  normalizeTextForDigest,
  computeWordingDigest,
  computeCitedWordingDigests,
  buildBaselineWordingMap,
  buildDraftRevisionWordingMap,
  listScenarios,
  createScenario,
  seedDefaultScenarios,
  upsertAssessment,
  evaluateStalenessForTarget,
  evaluateDraftReadiness,
  compareScenarios,
};
