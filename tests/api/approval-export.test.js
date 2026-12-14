'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const JSZip = require('jszip');
const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword, sha256 } = require('../../server/lib/crypto');
const {
  DOCX_CONTENT_TYPE,
  generateRedlineDocx,
  generateCleanDocx,
  extractPlainParagraphsFromDocx,
  simulateAcceptAllAndRejectAll,
} = require('../../server/lib/docx-exporter');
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
    async download(reqPath) {
      const res = await fetch(`${baseUrl}${reqPath}`, {
        method: 'GET',
        headers: { cookie },
      });
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, headers: res.headers, buffer: buf };
    },
  };
}

function collectFilesMtimeSnapshot(dirPath) {
  const out = [];
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesMtimeSnapshot(full));
    } else if (entry.isFile()) {
      const st = fs.statSync(full);
      out.push(`${full}:${st.size}:${st.mtimeMs}`);
    }
  }
  return out.sort();
}

test('docx-exporter OOXML round-trip handles simultaneous insert, delete, modify, and reorder with non-PII metadata', async () => {
  const baseline = [
    { anchorKey: '3.01', textContent: '3.01: Scope of regulation.' },
    { anchorKey: '3.02', textContent: '3.02: Definitions of officers.' },
    { anchorKey: '3.03', textContent: '3.03: Obsolete transitional clause.' },
    { anchorKey: '3.04', textContent: '3.04: Jurisdiction over municipal agencies.' },
    { anchorKey: '3.05', textContent: '3.05: Reporting duties.' },
  ];

  // Draft:
  // - 3.05 moved before 3.02 AND modified (reordered + modified)
  // - 3.01 unchanged
  // - 3.02 modified in place
  // - 3.03 deleted
  // - New provision inserted after 3.02
  // - 3.04 unchanged
  const draft = [
    {
      provisionUid: 'u1',
      baselineAnchorKey: '3.01',
      status: 'unchanged',
      text: '3.01: Scope of regulation.',
      flags: { reordered: false },
    },
    {
      provisionUid: 'u5',
      baselineAnchorKey: '3.05',
      status: 'modified',
      text: '3.05: Quarterly reporting duties to the Commission.',
      flags: { reordered: true },
    },
    {
      provisionUid: 'u2',
      baselineAnchorKey: '3.02',
      status: 'modified',
      text: '3.02: Definitions of law enforcement officers and supervisors.',
      flags: { reordered: false },
    },
    {
      provisionUid: 'u-new',
      baselineAnchorKey: null,
      status: 'inserted',
      text: '3.02A: Exemption for strictly civilian harbor personnel.',
      flags: { reordered: false },
    },
    {
      provisionUid: 'u3',
      baselineAnchorKey: '3.03',
      status: 'deleted',
      text: '3.03: Obsolete transitional clause.',
      flags: { reordered: false },
    },
    {
      provisionUid: 'u4',
      baselineAnchorKey: '3.04',
      status: 'unchanged',
      text: '3.04: Jurisdiction over municipal agencies.',
      flags: { reordered: false },
    },
  ];

  // Pass an email as authorLabel to verify PII sanitization falls back to non-PII
  const redlineBuf = await generateRedlineDocx({
    baselineProvisions: baseline,
    draftProvisions: draft,
    authorLabel: 'secret.author@provincetown.gov',
    revisionDate: '2026-10-01T12:00:00Z',
  });
  const cleanBuf = await generateCleanDocx({
    draftProvisions: draft,
    authorLabel: 'secret.author@provincetown.gov',
    revisionDate: '2026-10-01T12:00:00Z',
  });

  const zip = await JSZip.loadAsync(redlineBuf);
  assert.ok(zip.file('[Content_Types].xml'));
  assert.ok(zip.file('_rels/.rels'));
  assert.ok(zip.file('word/_rels/document.xml.rels'));
  assert.ok(zip.file('word/settings.xml'));
  assert.ok(zip.file('word/styles.xml'));
  assert.ok(zip.file('docProps/core.xml'));
  assert.ok(zip.file('word/document.xml'));

  const coreXml = await zip.file('docProps/core.xml').async('string');
  assert.doesNotMatch(coreXml, /secret\.author@provincetown\.gov/);
  assert.match(coreXml, /Lex Editorial Team/);

  const sim = await simulateAcceptAllAndRejectAll(redlineBuf);
  assert.equal(sim.hasTrackRevisions, true);
  assert.match(sim.documentXml, /<w:ins\b/);
  assert.match(sim.documentXml, /<w:del\b/);
  assert.match(sim.documentXml, /<w:delText\b/);
  assert.match(sim.documentXml, /<w:pPr><w:rPr><w:ins\b/);
  assert.match(sim.documentXml, /<w:pPr><w:rPr><w:del\b/);
  assert.doesNotMatch(sim.documentXml, /secret\.author@provincetown\.gov/);

  const cleanParagraphs = await extractPlainParagraphsFromDocx(cleanBuf);
  assert.deepEqual(sim.acceptAllParagraphs, cleanParagraphs);
  assert.deepEqual(
    sim.rejectAllParagraphs,
    baseline.map((b) => b.textContent)
  );
});

test('approval gate, exceptions, revision supersession, OOXML DOCX export, privacy defaults, and authz work end-to-end', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_approval_export_api');
  const jurisdictionsDir = path.resolve(__dirname, '../../jurisdictions');
  const beforeJurisdictions = collectFilesMtimeSnapshot(jurisdictionsDir);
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
      email: 'owner.private@provincetown.test',
      displayName: 'Town Owner',
    });
    const reviewer = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'counsel.private@provincetown.test',
      displayName: 'Town Counsel',
    });
    const editor = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'editor.private@provincetown.test',
      displayName: 'Harbor Editor',
    });
    const reader = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reader.private@provincetown.test',
      displayName: 'Select Board Reader',
    });
    const outsider = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'outsider.private@other.test',
      displayName: 'Outside User',
    });

    const allUserEmails = [
      owner.user.email,
      reviewer.user.email,
      editor.user.email,
      reader.user.email,
      outsider.user.email,
    ];
    const allUserIds = [
      owner.user.id,
      reviewer.user.id,
      editor.user.id,
      reader.user.id,
      outsider.user.id,
    ];

    // Create workspace with allowSelfApproval: false
    const wsRes = await owner.api('/api/workspaces', {
      method: 'POST',
      json: {
        name: 'Provincetown POST Review Workspace',
        releasePolicy: { allowSelfApproval: false },
      },
    });
    assert.equal(wsRes.status, 201);
    const workspaceId = wsRes.data.workspace.id;

    for (const [member, role] of [
      [reviewer, 'reviewer'],
      [editor, 'editor'],
      [reader, 'reader'],
    ]) {
      const inv = await owner.api(`/api/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        json: { email: member.user.email, role },
      });
      const token = inv.data.hashFragment.split('/')[1];
      const acc = await member.api('/api/invitations/accept', { method: 'POST', json: { token } });
      assert.equal(acc.status, 200);
    }

    // Import and confirm baseline
    const v1Pdf = getFixtureV1PdfBuffer();
    const impRes = await owner.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId,
        regulationCode: '555 CMR 3.00',
        ruleStatus: 'proposed',
        isLatestApplicable: true,
        officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        editionDate: '2026-09-20',
        retrievedAt: '2026-09-30T16:42:44Z',
        pdfBase64: v1Pdf.toString('base64'),
      },
    });
    assert.equal(impRes.status, 201);
    const baselineEdition = impRes.data.edition;
    const baselineProvisions = impRes.data.provisions;

    const confRes = await owner.api(`/api/baselines/${baselineEdition.id}/confirm`, {
      method: 'POST',
      json: { confirmationNote: 'Verified official POST draft' },
    });
    assert.equal(confRes.status, 200);

    // Seed Rule Lab default scenarios
    const seedRes = await reviewer.api('/api/rule-lab/scenarios/seed-defaults', {
      method: 'POST',
      json: { workspaceId, baselineEditionId: baselineEdition.id },
    });
    assert.equal(seedRes.status, 201);
    const maritimeScenario = seedRes.data.scenarios.find((s) => s.category === 'maritime_duties');
    const dualRoleScenario = seedRes.data.scenarios.find((s) => s.category === 'dual_role');
    assert.ok(maritimeScenario);
    assert.ok(dualRoleScenario);

    // Baseline assessments for maritime scenario and dual-role scenario
    const baseAssess = await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: maritimeScenario.id,
        targetType: 'baseline',
        baselineEditionId: baselineEdition.id,
        assessmentState: 'assessed',
        outcomeLabel: 'Not Covered — Exempt Maritime Duty',
        reviewerNotes: 'Baseline harbors exemption applies.',
      },
    });
    assert.equal(baseAssess.status, 200);

    const baseDualAssess = await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: dualRoleScenario.id,
        targetType: 'baseline',
        baselineEditionId: baselineEdition.id,
        assessmentState: 'unresolved',
        outcomeLabel: 'Jurisdiction Unclear',
        reviewerNotes: 'Baseline 80/20 split unclear.',
      },
    });
    assert.equal(baseDualAssess.status, 200);

    // Create draft by editor (Rev 1)
    const draftRes = await editor.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId,
        baselineEditionId: baselineEdition.id,
        name: 'Harbor & Constable Clarification Draft',
      },
    });
    assert.equal(draftRes.status, 201);
    const draft = draftRes.data.draft;
    const rev1 = draftRes.data.currentRevision;

    // Assess maritime scenario at Rev 1 (so editing cited 3.07 in Rev 2 will make it stale!)
    const rev1Assess = await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: maritimeScenario.id,
        targetType: 'draft_revision',
        draftId: draft.id,
        revisionId: rev1.id,
        assessmentState: 'assessed',
        outcomeLabel: 'Not Covered — Exempt Maritime Duty',
        reviewerNotes: 'Verified on Rev 1.',
      },
    });
    assert.equal(rev1Assess.status, 200);

    // Assess dualRoleScenario as 'unresolved' on Rev 1 (carries forward cleanly unless cited provisions change)
    const dualAssess = await reviewer.api('/api/rule-lab/assessments', {
      method: 'PUT',
      json: {
        scenarioId: dualRoleScenario.id,
        targetType: 'draft_revision',
        draftId: draft.id,
        revisionId: rev1.id,
        assessmentState: 'unresolved',
        outcomeLabel: 'Jurisdiction Unclear',
        reviewerNotes: 'Pending POST Commission FAQ on 80/20 harbor split.',
      },
    });
    assert.equal(dualAssess.status, 200);

    // Create an open thread on 3.08(1)(a) BEFORE Rev 2 deletes 3.08(1)(a) -> becomes detached!
    const prov308a = rev1.provisions.find((p) => p.baselineAnchorKey === '3.08(1)(a)');
    const prov307 = rev1.provisions.find((p) => p.baselineAnchorKey === '3.07');
    const prov309 = rev1.provisions.find((p) => p.baselineAnchorKey === '3.09(1)');
    const prov310 = rev1.provisions.find((p) => p.baselineAnchorKey === '3.10(1)');
    const prov302 = rev1.provisions.find((p) => p.baselineAnchorKey === '3.02');
    assert.ok(prov308a && prov307 && prov309 && prov310 && prov302);

    const internalSecretComment = 'CONFIDENTIAL INTERNAL COUNSEL NOTE: do not send to external counsel';
    const detachedThreadRes = await reviewer.api(`/api/amendments/${draft.id}/threads`, {
      method: 'POST',
      json: {
        provisionUid: prov308a.provisionUid,
        startOffset: 0,
        endOffset: Math.min(20, prov308a.text.length),
        body: internalSecretComment,
        isInternal: true,
      },
    });
    assert.equal(detachedThreadRes.status, 201);
    const detachedThreadId = detachedThreadRes.data.thread.id;

    // Create a second open thread on 3.02 (stays attached)
    const openThreadRes = await reviewer.api(`/api/amendments/${draft.id}/threads`, {
      method: 'POST',
      json: {
        provisionUid: prov302.provisionUid,
        startOffset: 0,
        endOffset: Math.min(16, prov302.text.length),
        body: 'INTERNAL: verify cross-reference style in 3.02.',
        isInternal: true,
      },
    });
    assert.equal(openThreadRes.status, 201);
    const openThreadId = openThreadRes.data.thread.id;

    // Commit Rev 2 by editor:
    // - modify 3.07 (cited by maritimeScenario -> makes rev1Assess STALE!)
    // - insert new provision after 3.07
    // - delete 3.08(1)(a) (detaches detachedThreadId!)
    // - reorder 3.10(1) before 3.09(1)
    const rev2Res = await editor.api(`/api/amendments/${draft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'approval-export-rev2',
        summaryNote: 'Modify 3.07, insert 3.07A, delete 3.08(1)(a), reorder 3.10(1)',
        operations: [
          {
            type: 'replace',
            provisionUid: prov307.provisionUid,
            text: '3.07: Harbor and Waterway Personnel Harbormasters and uncertified assistant harbormasters directing pier traffic are exempt unless sworn.',
            rationale: 'Protect municipal harbor operations from unintended POST certification mandates.',
            authorityRefs: [{ citation: 'M.G.L. c. 6E, § 1', note: 'Definition of law enforcement officer' }],
          },
          {
            type: 'insert',
            afterProvisionUid: prov307.provisionUid,
            sectionNum: '3.07A',
            label: '(1)',
            text: '3.07A: Municipal Pier Safety Aides performing gate and mooring checks are not law enforcement officers.',
            rationale: 'Explicit carve-out for seasonal pier aides.',
            authorityRefs: [{ citation: 'M.G.L. c. 102, § 19', note: 'Harbormaster statutory scope' }],
          },
          {
            type: 'delete',
            provisionUid: prov308a.provisionUid,
            rationale: 'Superseded by consolidated 3.07 language.',
            authorityRefs: [{ citation: '555 CMR 3.07' }],
          },
          {
            type: 'reorder',
            provisionUid: prov310.provisionUid,
            targetOrdinal: Math.max(0, prov309.ordinal - 1),
            rationale: 'Place 14-day reporting duties ahead of recordkeeping.',
          },
        ],
      },
    });
    assert.equal(rev2Res.status, 201);
    const rev2 = rev2Res.data.revision;

    // Create a pending suggestion on 3.09(1)
    const pendingSugRes = await reviewer.api(`/api/amendments/${draft.id}/suggestions`, {
      method: 'POST',
      json: {
        provisionUid: prov309.provisionUid,
        startOffset: 0,
        endOffset: Math.min(15, prov309.text.length),
        suggestedText: '(1) Agencies shall retain',
        rationale: 'Plain-language tightening',
      },
    });
    assert.equal(pendingSugRes.status, 201);
    const pendingSugId = pendingSugRes.data.suggestion.id;

    // 1. Check authz: unauthenticated & outsider rejected
    const unauthStatus = await fetch(`${srv.baseUrl}/api/amendments/${draft.id}/approval-status`);
    assert.equal(unauthStatus.status, 401);
    const outsiderStatus = await outsider.api(`/api/amendments/${draft.id}/approval-status`);
    assert.equal(outsiderStatus.status, 403);

    // 2. Check approval-status surfaces all blocking items + Rule Lab states
    const statusRes = await reviewer.api(`/api/amendments/${draft.id}/approval-status`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.data.readyForApproval, false);
    assert.equal(statusRes.data.isApproved, false);
    assert.equal(statusRes.data.counts.openThreads, 2);
    assert.equal(statusRes.data.counts.pendingSuggestions, 1);
    assert.equal(statusRes.data.counts.detachedAnchors, 1);
    assert.equal(statusRes.data.counts.staleAssessments, 1);
    assert.equal(statusRes.data.counts.unresolvedScenarios, 1);
    assert.equal(statusRes.data.counts.unassessedScenarios, 1); // appointment_type unassessed
    assert.match(statusRes.data.ruleLabNotice, /Manual Reviewer Judgment/i);

    // 3. Pre-approval export: requireApproved: true MUST fail (422); requireApproved: false succeeds with UNAPPROVED DRAFT
    const preApprovedBlocked = await editor.api(`/api/amendments/${draft.id}/export`, {
      method: 'POST',
      json: { requireApproved: true },
    });
    assert.equal(preApprovedBlocked.status, 422);

    const preApprovedDraftExport = await editor.api(`/api/amendments/${draft.id}/export`, {
      method: 'POST',
      json: { requireApproved: false },
    });
    assert.equal(preApprovedDraftExport.status, 201);
    const unapprovedPkg = preApprovedDraftExport.data.exportPackage;
    assert.equal(unapprovedPkg.approvalId, null);
    assert.equal(unapprovedPkg.manifest.approvalStatus, 'unapproved_draft');

    // Download unapproved change-memo.docx and verify "UNAPPROVED DRAFT" and privacy default
    const unapprovedMemoDl = await reader.download(
      `/api/amendments/${draft.id}/exports/${unapprovedPkg.id}/download/change-memo.docx`
    );
    assert.equal(unapprovedMemoDl.status, 200);
    assert.equal(unapprovedMemoDl.headers.get('cache-control'), 'no-store, private');
    assert.match(unapprovedMemoDl.headers.get('content-disposition'), /^attachment; filename="/);
    assert.equal(unapprovedMemoDl.headers.get('content-type'), DOCX_CONTENT_TYPE);
    const unapprovedMemoParagraphs = await extractPlainParagraphsFromDocx(unapprovedMemoDl.buffer);
    const unapprovedMemoText = unapprovedMemoParagraphs.join('\n');
    assert.match(unapprovedMemoText, /UNAPPROVED DRAFT/);
    assert.ok(!unapprovedMemoText.includes(internalSecretComment), 'Internal comments must be excluded by default');

    // 4. Approval RBAC & self-approval policy checks
    const readerApprove = await reader.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: { revisionId: rev2.id, approvalNote: 'Reader cannot approve' },
    });
    assert.equal(readerApprove.status, 403);

    const editorApprove = await editor.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: { revisionId: rev2.id, approvalNote: 'Editor cannot approve' },
    });
    assert.equal(editorApprove.status, 403);

    // Give editor temporary approval capability override to verify allowSelfApproval: false -> 403!
    const overrideRes = await owner.api(`/api/workspaces/${workspaceId}/members/${editor.user.id}`, {
      method: 'PATCH',
      json: { role: 'editor', capabilities: { approval: true } },
    });
    assert.equal(overrideRes.status, 200);
    const selfApproveRes = await editor.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: { revisionId: rev2.id, approvalNote: 'Self-approval must fail' },
    });
    assert.equal(selfApproveRes.status, 403);

    // 5. Stale revisionId rejected (409)
    const staleRevApprove = await reviewer.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: { revisionId: rev1.id, approvalNote: 'Old rev' },
    });
    assert.equal(staleRevApprove.status, 409);

    // 6. Blocking items reject approval (422) without exceptions or with blank rationale
    const blockedApprove = await reviewer.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: { revisionId: rev2.id, approvalNote: 'Try without exceptions' },
    });
    assert.equal(blockedApprove.status, 422);
    assert.ok(blockedApprove.data.uncoveredItems.length >= 4);

    const blankRationaleApprove = await reviewer.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: {
        revisionId: rev2.id,
        approvalNote: 'Blank exception rationale',
        exceptions: [{ itemType: 'open_thread', itemId: openThreadId, rationale: '   ' }],
      },
    });
    assert.equal(blankRationaleApprove.status, 422);

    // 7. Disposition some items and pass explicit exceptions for remaining blocking items
    // Resolve openThreadId; reject pendingSugId; record explicit exceptions for detachedThreadId & stale maritime assessment
    const resolveOpen = await reviewer.api(
      `/api/amendments/${draft.id}/threads/${openThreadId}/resolve`,
      { method: 'POST', json: { body: 'Cross-reference style confirmed.' } }
    );
    assert.equal(resolveOpen.status, 200);

    const rejectSug = await editor.api(
      `/api/amendments/${draft.id}/suggestions/${pendingSugId}/decision`,
      {
        method: 'POST',
        json: {
          decision: 'reject',
          expectedRevision: 2,
          decisionRationale: 'Keep existing statutory phrasing in 3.09(1).',
          idempotencyKey: 'reject-sug-rev2',
        },
      }
    );
    assert.equal(rejectSug.status, 200);

    const staleAssessmentId = statusRes.data.staleAssessments[0].assessmentId;
    assert.ok(staleAssessmentId);

    const approveWithExceptions = await reviewer.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: {
        revisionId: rev2.id,
        approvalNote: 'Approved for Select Board & counsel packet with documented exceptions.',
        exceptions: [
          {
            itemType: 'detached_thread',
            itemId: detachedThreadId,
            rationale: '3.08(1)(a) was intentionally consolidated into 3.07; thread preserved for audit trail.',
          },
          {
            itemType: 'stale_assessment',
            itemId: staleAssessmentId,
            rationale: 'Counsel will review revised 3.07 maritime scope directly in handoff memo.',
          },
        ],
      },
    });
    assert.equal(approveWithExceptions.status, 201);
    const approval = approveWithExceptions.data.approval;
    assert.equal(approval.status, 'active');
    assert.equal(approval.revisionId, rev2.id);
    assert.equal(approval.revisionDigest, rev2.contentDigest);
    assert.equal(approval.exceptions.length, 2);

    // 8. Duplicate approval on same revisionId -> 409 Conflict
    const dupApprove = await owner.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: {
        revisionId: rev2.id,
        approvalNote: 'Duplicate approval',
        exceptions: approveWithExceptions.data.approval.exceptions,
      },
    });
    assert.equal(dupApprove.status, 409);

    // 9. Approved Handoff Export (requireApproved: true, default includeInternalComments: false)
    const approvedExportRes = await reviewer.api(`/api/amendments/${draft.id}/export`, {
      method: 'POST',
      json: { requireApproved: true },
    });
    assert.equal(approvedExportRes.status, 201);
    const approvedPkg = approvedExportRes.data.exportPackage;
    assert.equal(approvedPkg.approvalId, approval.id);
    assert.equal(approvedPkg.includeInternalComments, false);
    assert.equal(approvedPkg.manifest.approvalStatus, 'approved');
    assert.equal(approvedPkg.manifest.baselineEditionId, baselineEdition.id);
    assert.equal(approvedPkg.manifest.pdfSha256, baselineEdition.pdfSha256);
    assert.equal(approvedPkg.manifest.draftId, draft.id);
    assert.equal(approvedPkg.manifest.revisionId, rev2.id);
    assert.equal(approvedPkg.manifest.revisionNumber, 2);
    assert.equal(approvedPkg.manifest.contentDigest, rev2.contentDigest);

    // List exports via both /api/amendments/:draftId/exports and /api/exports/:draftId/exports
    const list1 = await reader.api(`/api/amendments/${draft.id}/exports`);
    assert.equal(list1.status, 200);
    assert.equal(list1.data.exports.length, 2);

    const list2 = await reader.api(`/api/exports/${draft.id}/exports`);
    assert.equal(list2.status, 200);
    assert.equal(list2.data.exports.length, 2);

    // Download all 4 artifacts and verify authz, headers, hashes, OOXML round-trip, and privacy
    const unauthDl = await fetch(
      `${srv.baseUrl}/api/amendments/${draft.id}/exports/${approvedPkg.id}/download/redline.docx`
    );
    assert.equal(unauthDl.status, 401);

    const outsiderDl = await outsider.download(
      `/api/amendments/${draft.id}/exports/${approvedPkg.id}/download/redline.docx`
    );
    assert.equal(outsiderDl.status, 403);

    const redlineDl = await reader.download(
      `/api/amendments/${draft.id}/exports/${approvedPkg.id}/download/redline.docx`
    );
    const cleanDl = await reader.download(
      `/api/amendments/${draft.id}/exports/${approvedPkg.id}/download/clean.docx`
    );
    const memoDl = await reader.download(
      `/api/amendments/${draft.id}/exports/${approvedPkg.id}/download/change-memo.docx`
    );
    const manifestDl = await reader.download(
      `/api/exports/${draft.id}/exports/${approvedPkg.id}/download/manifest.json`
    );

    for (const dl of [redlineDl, cleanDl, memoDl]) {
      assert.equal(dl.status, 200);
      assert.equal(dl.headers.get('cache-control'), 'no-store, private');
      assert.match(dl.headers.get('content-disposition'), /^attachment; filename="/);
      assert.equal(dl.headers.get('content-type'), DOCX_CONTENT_TYPE);
    }
    assert.equal(manifestDl.status, 200);
    assert.equal(manifestDl.headers.get('cache-control'), 'no-store, private');
    assert.match(manifestDl.headers.get('content-disposition'), /^attachment; filename=".*\.json"$/);
    assert.match(manifestDl.headers.get('content-type'), /application\/json/);

    assert.equal(sha256(redlineDl.buffer), approvedPkg.manifest.artifacts['redline.docx'].sha256);
    assert.equal(sha256(cleanDl.buffer), approvedPkg.manifest.artifacts['clean.docx'].sha256);
    assert.equal(sha256(memoDl.buffer), approvedPkg.manifest.artifacts['change-memo.docx'].sha256);

    // OOXML mathematical round-trip on live Rev 2 export
    const redlineSim = await simulateAcceptAllAndRejectAll(redlineDl.buffer);
    assert.equal(redlineSim.hasTrackRevisions, true);
    const cleanParagraphs = await extractPlainParagraphsFromDocx(cleanDl.buffer);
    assert.deepEqual(redlineSim.acceptAllParagraphs, cleanParagraphs);
    assert.deepEqual(
      redlineSim.rejectAllParagraphs,
      baselineProvisions.map((p) => p.textContent)
    );

    // Verify change-memo.docx provenance, changes, Rule Lab summary, and privacy default
    const memoText = (await extractPlainParagraphsFromDocx(memoDl.buffer)).join('\n');
    assert.match(memoText, /555 CMR 3\.00/);
    assert.match(memoText, /https:\/\/mapostcommission\.gov\/wp-content\/uploads\/2026\/09\/555-CMR-3\.00\.pdf/);
    assert.match(memoText, new RegExp(baselineEdition.pdfSha256));
    assert.match(memoText, new RegExp(approval.id));
    assert.match(memoText, /Town Counsel/);
    assert.match(memoText, /M\.G\.L\. c\. 6E, § 1/);
    assert.match(memoText, /Manual Reviewer Judgment/);
    assert.match(memoText, /changed: 0, unchanged: 0, unresolved: 1, untestedOrStale: 2/);
    assert.ok(!memoText.includes(internalSecretComment), 'Internal comments must be excluded by default');

    // Privacy check: NO user emails or user UUIDs inside any XML file of redline, clean, memo, or manifest.json!
    const manifestText = manifestDl.buffer.toString('utf8');
    for (const email of allUserEmails) {
      assert.ok(!manifestText.includes(email), `manifest.json must not contain email ${email}`);
      assert.ok(!memoText.includes(email), `change-memo must not contain email ${email}`);
      assert.ok(!redlineSim.documentXml.includes(email), `redline must not contain email ${email}`);
    }
    for (const uid of allUserIds) {
      assert.ok(!manifestText.includes(uid), `manifest.json must not contain user UUID ${uid}`);
      assert.ok(!memoText.includes(uid), `change-memo must not contain user UUID ${uid}`);
      assert.ok(!redlineSim.documentXml.includes(uid), `redline must not contain user UUID ${uid}`);
    }
    for (const buf of [redlineDl.buffer, cleanDl.buffer, memoDl.buffer]) {
      const z = await JSZip.loadAsync(buf);
      for (const fileName of Object.keys(z.files)) {
        if (z.files[fileName].dir) continue;
        const xmlStr = await z.file(fileName).async('string');
        for (const email of allUserEmails) {
          assert.ok(!xmlStr.includes(email), `${fileName} must not contain email ${email}`);
        }
        for (const uid of allUserIds) {
          assert.ok(!xmlStr.includes(uid), `${fileName} must not contain user UUID ${uid}`);
        }
      }
    }

    // Explicit includeInternalComments: true includes internal comment in change-memo.docx
    const internalExportRes = await reviewer.api(`/api/amendments/${draft.id}/export`, {
      method: 'POST',
      json: { requireApproved: true, includeInternalComments: true },
    });
    assert.equal(internalExportRes.status, 201);
    const internalMemoDl = await reviewer.download(
      `/api/amendments/${draft.id}/exports/${internalExportRes.data.exportPackage.id}/download/change-memo.docx`
    );
    const internalMemoText = (await extractPlainParagraphsFromDocx(internalMemoDl.buffer)).join('\n');
    assert.ok(internalMemoText.includes(internalSecretComment));

    // 10. Subsequent edit supersedes active approval and blocks requireApproved export until re-approved
    const rev3Res = await editor.api(`/api/amendments/${draft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 2,
        idempotencyKey: 'approval-supersede-rev3',
        summaryNote: 'Post-approval tweak to 3.02',
        operations: [
          {
            type: 'replace',
            provisionUid: prov302.provisionUid,
            text: `${prov302.text} (Clarified post-approval)`,
            rationale: 'Minor post-approval edit triggers re-review',
          },
        ],
      },
    });
    assert.equal(rev3Res.status, 201);
    const rev3 = rev3Res.data.revision;

    const postEditStatus = await reviewer.api(`/api/amendments/${draft.id}/approval-status`);
    assert.equal(postEditStatus.status, 200);
    assert.equal(postEditStatus.data.isApproved, false);
    assert.equal(postEditStatus.data.approval, null);
    assert.equal(postEditStatus.data.latestApproval.status, 'superseded');
    assert.equal(postEditStatus.data.latestApproval.supersededByRevisionId, rev3.id);

    const exportAfterEditBlocked = await reviewer.api(`/api/amendments/${draft.id}/export`, {
      method: 'POST',
      json: { requireApproved: true },
    });
    assert.equal(exportAfterEditBlocked.status, 422);

    // Zero writes to jurisdictions/
    const afterJurisdictions = collectFilesMtimeSnapshot(jurisdictionsDir);
    assert.deepEqual(afterJurisdictions, beforeJurisdictions);
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});
