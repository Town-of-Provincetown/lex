'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword } = require('../../server/lib/crypto');
const { evaluateDraftReadiness } = require('../../server/services/rule-lab-service');
const { runMigrations } = require('../../server/db/migrate');
const { createEphemeralDb } = require('../db/test-helper');
const { getFixtureV1PdfBuffer } = require('../fixtures/post-555-cmr-3-fixture');

function listenApp(app) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve({
        server,
        baseUrl,
        close: () => {
          if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

async function createUserAndSignIn({ pool, baseUrl, email, displayName }) {
  const password = 'CorrectHorseBatteryStaple123!';
  const passwordHash = await hashPassword(password);
  const userRes = await pool.query(
    `INSERT INTO users (email, display_name, password_hash, status)
     VALUES ($1, $2, $3, 'active')
     RETURNING id, email, display_name`,
    [email, displayName, passwordHash]
  );
  const user = userRes.rows[0];
  await pool.query(
    `INSERT INTO auth_identities (user_id, provider, provider_subject, verified_email)
     VALUES ($1, 'local', $2, $3)`,
    [user.id, user.id, user.email]
  );

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const body = await loginRes.json();

  return {
    user: body.user,
    cookie,
    csrfToken: body.csrfToken,
    async api(reqPath, { method = 'GET', json, includeCsrf = true } = {}) {
      const headers = { cookie };
      if (json !== undefined) headers['content-type'] = 'application/json';
      if (includeCsrf && method !== 'GET') {
        headers['x-csrf-token'] = body.csrfToken;
        headers.origin = baseUrl;
      }
      const res = await fetch(`${baseUrl}${reqPath}`, {
        method,
        headers,
        body: json !== undefined ? JSON.stringify(json) : undefined,
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      return { status: res.status, headers: res.headers, data };
    },
  };
}

test('rule-lab API supports synthetic seeding, per-revision assessments, comparison buckets, RBAC, and staleness', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_rule_lab_api');
  let srv;
  try {
    await runMigrations({ pool });
    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);
    app.locals.config = loadConfig({ ...process.env, NODE_ENV: 'test', LEX_ORIGIN: srv.baseUrl });

    const owner = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'owner@rulelab.test',
      displayName: 'RuleLab Owner',
    });
    const reviewer = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reviewer@rulelab.test',
      displayName: 'Legal Reviewer',
    });
    const editor = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'editor@rulelab.test',
      displayName: 'Draft Editor',
    });
    const reader = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reader@rulelab.test',
      displayName: 'Read Only Reader',
    });
    const outsider = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'outsider@rulelab.test',
      displayName: 'Outsider Owner',
    });

    // Unauthenticated check
    const unauthRes = await fetch(`${srv.baseUrl}/api/rule-lab/scenarios?workspaceId=00000000-0000-0000-0000-000000000000`);
    assert.equal(unauthRes.status, 401);

    const ws1Res = await owner.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Provincetown Rule Lab Workspace' },
    });
    assert.equal(ws1Res.status, 201);
    const ws1Id = ws1Res.data.workspace.id;

    for (const [member, role] of [
      [reviewer, 'reviewer'],
      [editor, 'editor'],
      [reader, 'reader'],
    ]) {
      const inv = await owner.api(`/api/workspaces/${ws1Id}/invitations`, {
        method: 'POST',
        json: { email: member.user.email, role },
      });
      const token = inv.data.hashFragment.split('/')[1];
      const acc = await member.api('/api/invitations/accept', { method: 'POST', json: { token } });
      assert.equal(acc.status, 200);
    }

    const ws2Res = await outsider.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'Other Town Workspace' },
    });
    assert.equal(ws2Res.status, 201);
    const ws2Id = ws2Res.data.workspace.id;

    const v1Pdf = getFixtureV1PdfBuffer();
    const impRes = await owner.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        regulationCode: '555 CMR 3.00',
        ruleStatus: 'proposed',
        isLatestApplicable: true,
        officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        editionDate: '2026-09-20',
        pdfBase64: v1Pdf.toString('base64'),
      },
    });
    assert.equal(impRes.status, 201);
    const baselineId = impRes.data.edition.id;

    const confRes = await owner.api(`/api/baselines/${baselineId}/confirm`, {
      method: 'POST',
      json: { confirmationNote: 'Confirmed for Rule Lab testing' },
    });
    assert.equal(confRes.status, 200);

    // Import an unconfirmed second baseline (no dependent drafts) to test baseline_corrections staleness later
    const corrBaseRes = await owner.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        regulationCode: '555 CMR 3.00-CORR',
        ruleStatus: 'proposed',
        isLatestApplicable: false,
        officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00-corr.pdf',
        editionDate: '2026-09-21',
        pdfBase64: v1Pdf.toString('base64'),
      },
    });
    assert.equal(corrBaseRes.status, 201);
    const corrBaselineId = corrBaseRes.data.edition.id;

    // 1. RBAC: reader & outsider cannot seed or create scenarios; editor/reviewer can
    const readerSeed = await reader.api('/api/rule-lab/scenarios/seed-defaults', {
      method: 'POST',
      json: { workspaceId: ws1Id, baselineEditionId: baselineId },
    });
    assert.equal(readerSeed.status, 403);

    const outsiderList = await outsider.api(
      `/api/rule-lab/scenarios?workspaceId=${ws1Id}&baselineEditionId=${baselineId}`
    );
    assert.equal(outsiderList.status, 403);

    // CSRF protection check on Rule Lab mutations
    const missingCsrf = await reviewer.api('/api/rule-lab/scenarios/seed-defaults', {
      method: 'POST',
      json: { workspaceId: ws1Id, baselineEditionId: baselineId },
      includeCsrf: false,
    });
    assert.equal(missingCsrf.status, 403);

    // 2. Seed default 3 synthetic scenarios idempotently
    const seed1 = await reviewer.api('/api/rule-lab/scenarios/seed-defaults', {
      method: 'POST',
      json: { workspaceId: ws1Id, baselineEditionId: baselineId },
    });
    assert.equal(seed1.status, 201);
    assert.equal(seed1.data.newlySeededCount, 3);
    assert.equal(seed1.data.scenarios.length, 3);
    assert.match(seed1.data.notice, /Manual Reviewer Judgment/i);

    const byCategory = new Map(seed1.data.scenarios.map((s) => [s.category, s]));
    assert.ok(byCategory.has('maritime_duties'));
    assert.ok(byCategory.has('appointment_type'));
    assert.ok(byCategory.has('dual_role'));

    for (const sc of seed1.data.scenarios) {
      assert.equal(sc.isSynthetic, true);
      assert.deepEqual(sc.unknownCitedAnchors, [], `Expected all anchors valid for ${sc.category}`);
      assert.ok(sc.citedProvisions.length > 0);
      assert.ok(sc.assumptions.length > 0);
      assert.ok(sc.expectedOutcome.length > 0);
    }

    // Idempotent second seed
    const seed2 = await editor.api('/api/rule-lab/scenarios/seed-defaults', {
      method: 'POST',
      json: { workspaceId: ws1Id, baselineEditionId: baselineId },
    });
    assert.equal(seed2.status, 200);
    assert.equal(seed2.data.newlySeededCount, 0);
    assert.equal(seed2.data.scenarios.length, 3);

    // 3. Create custom scenario with both valid and unknown anchor keys
    const customRes = await editor.api('/api/rule-lab/scenarios', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        baselineEditionId: baselineId,
        title: 'Custom Seasonal Pier Security',
        category: 'custom',
        facts: {
          actor: 'Seasonal Pier Patrol Aide',
          duties: 'Locking pier gates after hours and calling municipal police',
        },
        citedProvisions: [
          { anchorKey: '3.08(1)(b)', citation: '555 CMR 3.08(1)(b)' },
          { anchorKey: '3.99(9)', citation: '555 CMR 3.99(9)' },
        ],
        assumptions: ['No arrest authority or weapon carried.'],
        expectedOutcome: 'Not Covered — Civilian Pier Support',
        isSynthetic: true,
      },
    });
    assert.equal(customRes.status, 201);
    assert.deepEqual(customRes.data.unknownCitedAnchors, ['3.99(9)']);
    assert.equal(customRes.data.scenario.hasUnknownCitedAnchors, true);
    assert.equal(customRes.data.scenario.category, 'custom');
    const customScenarioId = customRes.data.scenario.id;

    // Verify editorial_events logged rule_lab events
    const evRes = await pool.query(
      `SELECT action FROM editorial_events WHERE workspace_id = $1 AND event_category = 'rule_lab'`,
      [ws1Id]
    );
    const actions = evRes.rows.map((r) => r.action);
    assert.ok(actions.includes('rule_lab_defaults_seeded'));
    assert.ok(actions.includes('rule_lab_scenario_created'));

    // Reader can list scenarios
    const readerList = await reader.api(
      `/api/rule-lab/scenarios?workspaceId=${ws1Id}&baselineEditionId=${baselineId}`
    );
    assert.equal(readerList.status, 200);
    assert.equal(readerList.data.scenarios.length, 4);

    // 4. Create two alternative amendment drafts (Alt A and Alt B)
    const draftARes = await editor.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        baselineEditionId: baselineId,
        name: 'Alternative A — Narrow Maritime Exemption',
      },
    });
    assert.equal(draftARes.status, 201);
    const draftA = draftARes.data.draft;
    const draftARev1 = draftARes.data.currentRevision;

    const draftBRes = await editor.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId: ws1Id,
        baselineEditionId: baselineId,
        name: 'Alternative B — Explicit Harbor Exemption',
      },
    });
    assert.equal(draftBRes.status, 201);
    const draftB = draftBRes.data.draft;
    const draftBRev1 = draftBRes.data.currentRevision;

    // Edit Alt A Rev 2 (uncited provision 3.09(1)) and Rev 3 (cited provision 3.07) later;
    // first assess Alt A at Rev 1 and Alt B at Rev 1, plus Baseline!
    const maritimeScenario = byCategory.get('maritime_duties');
    const appointmentScenario = byCategory.get('appointment_type');
    const dualRoleScenario = byCategory.get('dual_role');

    // RBAC on assessments: reader -> 403, editor -> 403, reviewer -> 200
    const readerAssess = await reader.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: maritimeScenario.id,
        targetType: 'baseline',
        baselineEditionId: baselineId,
        assessmentState: 'assessed',
        outcomeLabel: 'Not Covered — Exempt Maritime Duty',
      },
    });
    assert.equal(readerAssess.status, 403);

    const editorAssess = await editor.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: maritimeScenario.id,
        targetType: 'baseline',
        baselineEditionId: baselineId,
        assessmentState: 'assessed',
        outcomeLabel: 'Not Covered — Exempt Maritime Duty',
      },
    });
    assert.equal(editorAssess.status, 403);

    // Baseline assessments:
    // - maritime_duties: assessed -> 'Not Covered — Exempt Maritime Duty'
    // - appointment_type: assessed -> 'Differentiated by Arrest Authority'
    // - dual_role: unresolved (legal ambiguity)
    // - custom: left unassessed
    for (const payload of [
      {
        scenarioId: maritimeScenario.id,
        targetType: 'baseline',
        baselineEditionId: baselineId,
        assessmentState: 'assessed',
        outcomeLabel: 'Not Covered — Exempt Maritime Duty',
        reviewerNotes: 'Baseline 3.07 points to 3.08(1)(a) exclusion.',
      },
      {
        scenarioId: appointmentScenario.id,
        targetType: 'baseline',
        baselineEditionId: baselineId,
        assessmentState: 'assessed',
        outcomeLabel: 'Differentiated by Arrest Authority',
        reviewerNotes: '3.04(1) vs 3.04(4)(b) clearly separates civil-only constables.',
      },
      {
        scenarioId: dualRoleScenario.id,
        targetType: 'baseline',
        baselineEditionId: baselineId,
        assessmentState: 'unresolved',
        outcomeLabel: 'Jurisdiction Unclear',
        reviewerNotes: '80/20 split needs Commission clarification on 3.06(1)(b).',
      },
    ]) {
      const r = await reviewer.api('/api/rule-lab/assessments', { method: 'PUT', json: payload });
      assert.equal(r.status, 200);
      assert.equal(r.data.assessment.judgmentAttribution, 'Manual Reviewer Judgment');
      assert.equal(r.data.assessment.assessedByLabel, 'Legal Reviewer');
      assert.equal(r.data.assessment.isStale, false);
    }

    // Alt A (Rev 1) assessments:
    // - maritime_duties: CHANGED ('Covered — Special Maritime Enforcement')
    // - appointment_type: UNCHANGED ('Differentiated by Arrest Authority')
    // - dual_role: UNRESOLVED (because baseline is unresolved)
    // - custom: UNASSESSED (untestedOrStale -> subState: 'unassessed')
    await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: maritimeScenario.id,
        targetType: 'draft_revision',
        draftId: draftA.id,
        revisionId: draftARev1.id,
        assessmentState: 'assessed',
        outcomeLabel: 'Covered — Special Maritime Enforcement',
        reviewerNotes: 'Alt A narrows harbor exemption.',
      },
    });
    await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: appointmentScenario.id,
        targetType: 'draft_revision',
        draftId: draftA.id,
        revisionId: draftARev1.id,
        assessmentState: 'assessed',
        outcomeLabel: 'Differentiated by Arrest Authority',
        reviewerNotes: 'Same outcome as baseline.',
      },
    });
    await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: dualRoleScenario.id,
        targetType: 'draft_revision',
        draftId: draftA.id,
        revisionId: draftARev1.id,
        assessmentState: 'assessed',
        outcomeLabel: 'Covered for Sworn Shifts',
        reviewerNotes: 'Alt A assessed, but baseline remains unresolved.',
      },
    });

    // Alt B (Rev 1) assessments:
    // - maritime_duties: UNCHANGED ('Not Covered — Exempt Maritime Duty')
    // - others left unassessed
    await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: maritimeScenario.id,
        targetType: 'draft_revision',
        draftId: draftB.id,
        revisionId: draftBRev1.id,
        assessmentState: 'assessed',
        outcomeLabel: 'Not Covered — Exempt Maritime Duty',
        reviewerNotes: 'Alt B preserves maritime exemption.',
      },
    });

    // 5. Side-by-side comparison reports 4 distinct non-conflated buckets
    const cmpRes = await reader.api(
      `/api/rule-lab/compare?workspaceId=${ws1Id}&baselineEditionId=${baselineId}&draftIds=${draftA.id},${draftB.id}`
    );
    assert.equal(cmpRes.status, 200);
    assert.match(cmpRes.data.notice, /Manual Reviewer Judgment/i);
    assert.equal(cmpRes.data.alternatives.length, 2);

    const altAResult = cmpRes.data.alternatives.find((a) => a.draftId === draftA.id);
    assert.equal(altAResult.counts.changed, 1);
    assert.equal(altAResult.counts.unchanged, 1);
    assert.equal(altAResult.counts.unresolved, 1);
    assert.equal(altAResult.counts.untestedOrStale, 1);
    assert.equal(altAResult.counts.unassessed, 1);
    assert.equal(altAResult.counts.stale, 0);

    assert.equal(altAResult.buckets.changed[0].scenarioId, maritimeScenario.id);
    assert.equal(altAResult.buckets.unchanged[0].scenarioId, appointmentScenario.id);
    assert.equal(altAResult.buckets.unresolved[0].scenarioId, dualRoleScenario.id);
    assert.equal(altAResult.buckets.untestedOrStale[0].scenarioId, customScenarioId);
    assert.equal(altAResult.buckets.untestedOrStale[0].subState, 'unassessed');

    const altBResult = cmpRes.data.alternatives.find((a) => a.draftId === draftB.id);
    assert.equal(altBResult.counts.unchanged, 1);
    assert.equal(altBResult.counts.changed, 0);
    assert.equal(altBResult.counts.unresolved, 0);
    assert.equal(altBResult.counts.untestedOrStale, 3);

    // Cross-workspace comparison guard
    const outsiderDraftRes = await outsider.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId: ws2Id,
        regulationCode: '555 CMR 3.00',
        ruleStatus: 'proposed',
        isLatestApplicable: true,
        officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        editionDate: '2026-09-20',
        pdfBase64: v1Pdf.toString('base64'),
      },
    });
    await outsider.api(`/api/baselines/${outsiderDraftRes.data.edition.id}/confirm`, {
      method: 'POST',
      json: {},
    });
    const outDraft = await outsider.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId: ws2Id,
        baselineEditionId: outsiderDraftRes.data.edition.id,
        name: 'Outsider Draft',
      },
    });
    const crossWsCmp = await owner.api(
      `/api/rule-lab/compare?workspaceId=${ws1Id}&baselineEditionId=${baselineId}&draftIds=${outDraft.data.draft.id}`
    );
    assert.equal(crossWsCmp.status, 403);

    // 6. Cross-revision staleness:
    //    6a) Modify UNCITED provision 3.09(1) in Draft A Rev 2 -> NOT stale
    const prov309 = draftARev1.provisions.find((p) => p.baselineAnchorKey === '3.09(1)');
    assert.ok(prov309);
    const rev2Res = await editor.api(`/api/amendments/${draftA.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'rule-lab-uncited-rev2',
        summaryNote: 'Update recordkeeping retention period from 6 to 7 years',
        operations: [
          {
            type: 'replace',
            provisionUid: prov309.provisionUid,
            text: '(1) Each agency shall retain appointment rosters, training logs, and duty classifications for inspection by the Commission for not less than seven years following separation.',
            rationale: 'Retention extension',
          },
        ],
      },
    });
    assert.equal(rev2Res.status, 201);

    const cmpAfterUncited = await reviewer.api(
      `/api/rule-lab/compare?workspaceId=${ws1Id}&baselineEditionId=${baselineId}&draftIds=${draftA.id}`
    );
    assert.equal(cmpAfterUncited.status, 200);
    const altAAfterRev2 = cmpAfterUncited.data.alternatives[0];
    assert.equal(altAAfterRev2.revisionNumber, 2);
    assert.equal(altAAfterRev2.counts.stale, 0, 'Uncited edit must NOT mark assessments stale');
    assert.equal(altAAfterRev2.counts.changed, 1);
    assert.equal(
      altAAfterRev2.buckets.changed[0].alternative.assessedRevisionNumber,
      1
    );
    assert.equal(altAAfterRev2.buckets.changed[0].alternative.carriedFromPriorRevision, true);

    //    6b) Modify CITED provision 3.07 in Draft A Rev 3 -> maritime_duties MUST become stale!
    const prov307 = draftARev1.provisions.find((p) => p.baselineAnchorKey === '3.07');
    assert.ok(prov307);
    const rev3Res = await editor.api(`/api/amendments/${draftA.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 2,
        idempotencyKey: 'rule-lab-cited-rev3',
        summaryNote: 'Expand 3.07 harbor coverage',
        operations: [
          {
            type: 'replace',
            provisionUid: prov307.provisionUid,
            text: '3.07: Harbor and Waterway Personnel Harbormasters and assistant harbormasters carrying defensive equipment are covered unless exempted in writing.',
            rationale: 'Clarify maritime wording',
          },
        ],
      },
    });
    assert.equal(rev3Res.status, 201);
    const draftARev3 = rev3Res.data.revision;

    const cmpAfterCited = await reviewer.api(
      `/api/rule-lab/compare?workspaceId=${ws1Id}&baselineEditionId=${baselineId}&draftIds=${draftA.id}`
    );
    assert.equal(cmpAfterCited.status, 200);
    const altAAfterRev3 = cmpAfterCited.data.alternatives[0];
    assert.equal(altAAfterRev3.revisionNumber, 3);
    assert.equal(altAAfterRev3.counts.stale, 1);
    assert.equal(altAAfterRev3.counts.changed, 0);
    assert.equal(altAAfterRev3.counts.unchanged, 1); // appointment_type was NOT affected by 3.07 edit!
    assert.equal(altAAfterRev3.counts.untestedOrStale, 2); // 1 stale (maritime_duties) + 1 unassessed (custom)

    const staleItem = altAAfterRev3.buckets.untestedOrStale.find(
      (i) => i.scenarioId === maritimeScenario.id
    );
    assert.ok(staleItem);
    assert.equal(staleItem.subState, 'stale');
    assert.equal(staleItem.alternative.isStale, true);
    assert.match(staleItem.alternative.staleReason, /3\.07/);

    // Verify DB persistence of is_stale = true on R1 assessment row
    const dbStaleCheck = await pool.query(
      `SELECT is_stale, stale_reason FROM rule_lab_assessments WHERE scenario_id = $1 AND revision_id = $2`,
      [maritimeScenario.id, draftARev1.id]
    );
    assert.equal(dbStaleCheck.rows[0].is_stale, true);
    assert.match(dbStaleCheck.rows[0].stale_reason, /3\.07/);

    //    6c) Re-assess maritime_duties directly on Rev 3 -> clears staleness
    const reassessRes = await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: maritimeScenario.id,
        targetType: 'draft_revision',
        draftId: draftA.id,
        revisionId: draftARev3.id,
        assessmentState: 'assessed',
        outcomeLabel: 'Not Covered — Exempt Maritime Duty',
        reviewerNotes: 'Re-evaluated on R3; assistant harbormaster remains exempt.',
      },
    });
    assert.equal(reassessRes.status, 200);
    assert.equal(reassessRes.data.assessment.isStale, false);

    const cmpAfterReassess = await reviewer.api(
      `/api/rule-lab/compare?workspaceId=${ws1Id}&baselineEditionId=${baselineId}&draftIds=${draftA.id}`
    );
    assert.equal(cmpAfterReassess.status, 200);
    assert.equal(cmpAfterReassess.data.alternatives[0].counts.stale, 0);
    assert.equal(cmpAfterReassess.data.alternatives[0].counts.unchanged, 2);

    //    6d) Deleting a cited provision in Draft B Rev 2 -> marks Alt B's maritime_duties assessment stale
    const draftBProv308a = draftBRev1.provisions.find((p) => p.baselineAnchorKey === '3.08(1)(a)');
    const draftBRev2Res = await editor.api(`/api/amendments/${draftB.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'rule-lab-delete-cited',
        summaryNote: 'Delete 3.08(1)(a)',
        operations: [
          {
            type: 'delete',
            provisionUid: draftBProv308a.provisionUid,
            rationale: 'Test deletion staleness',
          },
        ],
      },
    });
    assert.equal(draftBRev2Res.status, 201);

    const cmpAfterDelete = await reviewer.api(
      `/api/rule-lab/compare?workspaceId=${ws1Id}&baselineEditionId=${baselineId}&draftIds=${draftB.id}`
    );
    assert.equal(cmpAfterDelete.status, 200);
    assert.equal(cmpAfterDelete.data.alternatives[0].counts.stale, 1);
    const delStale = cmpAfterDelete.data.alternatives[0].buckets.untestedOrStale.find(
      (i) => i.scenarioId === maritimeScenario.id
    );
    assert.equal(delStale.subState, 'stale');
    assert.match(delStale.alternative.staleReason, /3\.08\(1\)\(a\)/);

    // 7. Baseline correction staleness on corrBaselineId
    const seedCorr = await reviewer.api('/api/rule-lab/scenarios/seed-defaults', {
      method: 'POST',
      json: { workspaceId: ws1Id, baselineEditionId: corrBaselineId },
    });
    assert.equal(seedCorr.status, 201);
    const corrMaritime = seedCorr.data.scenarios.find((s) => s.category === 'maritime_duties');

    const baseCorrAssess = await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: corrMaritime.id,
        targetType: 'baseline',
        baselineEditionId: corrBaselineId,
        assessmentState: 'assessed',
        outcomeLabel: 'Not Covered — Exempt Maritime Duty',
      },
    });
    assert.equal(baseCorrAssess.status, 200);

    // Apply baseline correction to 3.07
    const corrRes = await reviewer.api(`/api/baselines/${corrBaselineId}/corrections`, {
      method: 'POST',
      json: {
        anchorKey: '3.07',
        fieldName: 'text_content',
        correctedValue: '3.07: Harbor and Waterway Personnel Corrected statutory harbor text.',
        rationale: 'Fix OCR extraction error in 3.07',
      },
    });
    assert.equal(corrRes.status, 201);

    const cmpCorr = await reviewer.api(
      `/api/rule-lab/compare?workspaceId=${ws1Id}&baselineEditionId=${corrBaselineId}`
    );
    assert.equal(cmpCorr.status, 200);
    assert.equal(cmpCorr.data.counts.stale, 1);
    const corrStaleEntry = cmpCorr.data.buckets.untestedOrStale.find(
      (i) => i.scenarioId === corrMaritime.id
    );
    assert.equal(corrStaleEntry.subState, 'stale');
    assert.equal(corrStaleEntry.baseline.isStale, true);
    assert.match(corrStaleEntry.baseline.staleReason, /3\.07/);

    // 8. Verify evaluateDraftReadiness + explicit unassessed & unresolved states
    await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: dualRoleScenario.id,
        targetType: 'draft_revision',
        draftId: draftA.id,
        revisionId: draftARev3.id,
        assessmentState: 'unresolved',
        outcomeLabel: 'Jurisdiction Unclear',
        reviewerNotes: 'Flagged for counsel review.',
      },
    });
    await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: customScenarioId,
        targetType: 'draft_revision',
        draftId: draftA.id,
        revisionId: draftARev3.id,
        assessmentState: 'unassessed',
        outcomeLabel: '',
        reviewerNotes: 'Deferred until pier season schedule arrives.',
      },
    });

    const readiness = await evaluateDraftReadiness(pool, {
      workspaceId: ws1Id,
      baselineEditionId: baselineId,
      draftId: draftA.id,
      revisionId: draftARev3.id,
      revisionNumber: draftARev3.revisionNumber,
      provisionsSnapshot: draftARev3.provisions,
    });
    assert.equal(readiness.totalScenarios, 4);
    assert.equal(readiness.staleAssessments.length, 0);
    assert.equal(readiness.unresolvedScenarios.length, 1);
    assert.equal(readiness.unresolvedScenarios[0].scenarioId, dualRoleScenario.id);
    assert.equal(readiness.unassessedScenarios.length, 1);
    assert.equal(readiness.unassessedScenarios[0].scenarioId, customScenarioId);
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});
