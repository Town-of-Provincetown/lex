'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword, sha256 } = require('../../server/lib/crypto');
const { extractPdfPages, parseCmrPages } = require('../../server/lib/cmr-parser');
const {
  isDisallowedIp,
  validateAndFetchOfficialPdf,
  getEffectiveBaselineProvisions,
} = require('../../server/services/baseline-service');
const { runMigrations } = require('../../server/db/migrate');
const { createEphemeralDb } = require('../db/test-helper');
const {
  getFixtureV1PdfBuffer,
  getFixtureV2PdfBuffer,
} = require('../fixtures/post-555-cmr-3-fixture');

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
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const body = await loginRes.json();

  return {
    user: body.user,
    cookie,
    csrfToken: body.csrfToken,
    async api(reqPath, { method = 'GET', json, rawBody, includeCsrf = true } = {}) {
      const headers = { cookie };
      if (json !== undefined || rawBody !== undefined) {
        headers['content-type'] = 'application/json';
      }
      if (includeCsrf && method !== 'GET') {
        headers['x-csrf-token'] = body.csrfToken;
        headers.origin = baseUrl;
      }
      const res = await fetch(`${baseUrl}${reqPath}`, {
        method,
        headers,
        body: rawBody !== undefined ? rawBody : json !== undefined ? JSON.stringify(json) : undefined,
      });
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/pdf')) {
        const buf = Buffer.from(await res.arrayBuffer());
        return { status: res.status, headers: res.headers, data: buf };
      }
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

test('cmr-parser extracts multi-page synthetic 555 CMR 3.00 PDF via pdftotext -layout', async () => {
  const pdfBuf = getFixtureV1PdfBuffer();
  const pages = await extractPdfPages(pdfBuf);
  assert.equal(pages.length, 4);

  const parsed = parseCmrPages(pages);
  assert.equal(parsed.regulationCode, '555 CMR 3.00');
  assert.equal(parsed.editionLabel, '09-20-26, 5:00 PM');
  assert.deepEqual(parsed.missingTocSections, []);
  assert.equal(parsed.tocSections.length, 11);

  const byAnchor = new Map(parsed.provisions.map((p) => [p.anchorKey, p]));

  // Verify sections 3.01 through 3.11 and all Rule Lab cited anchors
  for (const requiredAnchor of [
    '3.01',
    '3.02',
    '3.02(2):Arrest',
    '3.03',
    '3.04',
    '3.04(1)(a)',
    '3.04(1)(b)',
    '3.04(1)(c)',
    '3.04(1)(d)',
    '3.04(1)(e)',
    '3.04(1)(f)',
    '3.04(1)(f)1.',
    '3.04(1)(f)1.a',
    '3.04(1)(g)',
    '3.04(1)(h)',
    '3.04(2)',
    '3.04(4)(b)',
    '3.05(1)',
    '3.06(1)(b)',
    '3.07',
    '3.08(1)(a)',
    '3.08(1)(b)',
    '3.09(1)',
    '3.10(1)',
    '3.11',
  ]) {
    assert.ok(byAnchor.has(requiredAnchor), `Missing parsed anchorKey ${requiredAnchor}`);
  }

  const arrestDef = byAnchor.get('3.02(2):Arrest');
  assert.equal(arrestDef.isDefinition, true);
  assert.equal(arrestDef.definedTerm, 'Arrest');
  assert.equal(arrestDef.parentAnchorKey, '3.02(2)');

  const contProv = byAnchor.get('3.09(1)');
  assert.equal(contProv.pageNum, 3);
  assert.ok(contProv.extractionFlags.includes('cross_page_continuation'));
  assert.match(contProv.textContent, /not less than six years following separation/);

  const sec307 = byAnchor.get('3.07');
  assert.ok(sec307.crossRefs.includes('555 CMR 3.08(1)(a)'));

  const sec301 = byAnchor.get('3.01(1)');
  assert.ok(sec301.crossRefs.some((r) => r.startsWith('M.G.L. c. 6E')));
});

test('SSRF guard blocks non-https, unallowlisted hosts, and private/loopback DNS answers', async () => {
  assert.equal(isDisallowedIp('127.0.0.1'), true);
  assert.equal(isDisallowedIp('10.1.2.3'), true);
  assert.equal(isDisallowedIp('172.16.5.4'), true);
  assert.equal(isDisallowedIp('192.168.1.10'), true);
  assert.equal(isDisallowedIp('169.254.169.254'), true);
  assert.equal(isDisallowedIp('::1'), true);
  assert.equal(isDisallowedIp('fc00::1'), true);
  assert.equal(isDisallowedIp('fe80::1'), true);
  assert.equal(isDisallowedIp('::ffff:127.0.0.1'), true);
  assert.equal(isDisallowedIp('23.185.0.2'), false);

  await assert.rejects(
    validateAndFetchOfficialPdf('http://mapostcommission.gov/doc.pdf'),
    (err) => err.status === 422 && /https/i.test(err.message)
  );

  await assert.rejects(
    validateAndFetchOfficialPdf('https://evil.example.org/doc.pdf'),
    (err) => err.status === 422 && /allowlist/i.test(err.message)
  );

  await assert.rejects(
    validateAndFetchOfficialPdf('https://mapostcommission.gov/doc.pdf', {
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    }),
    (err) => err.status === 422 && /disallowed/i.test(err.message)
  );

  await assert.rejects(
    validateAndFetchOfficialPdf('https://www.mass.gov/doc.pdf', {
      dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
    }),
    (err) => err.status === 422 && /disallowed/i.test(err.message)
  );

  const samplePdf = getFixtureV1PdfBuffer();
  const fetched = await validateAndFetchOfficialPdf('https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf', {
    dnsLookup: async () => [{ address: '104.18.2.3', family: 4 }],
    fetchImpl: async (_url, init) => {
      assert.equal(init.redirect, 'error');
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(samplePdf.length) }),
        arrayBuffer: async () => samplePdf,
      };
    },
  });
  assert.equal(Buffer.compare(fetched, samplePdf), 0);
});

test('baselines API covers import, authz, PDF streaming, corrections, confirmation gate, newer edition diff & draft flagging', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_baselines_api');
  let srv;
  try {
    await runMigrations({ pool });

    const config = loadConfig({ ...process.env, NODE_ENV: 'test' });
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);
    app.locals.config = loadConfig({ ...process.env, NODE_ENV: 'test', LEX_ORIGIN: srv.baseUrl });

    const reviewer = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reviewer@provincetown.test',
      displayName: 'Town Reviewer',
    });
    const editor = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'editor@provincetown.test',
      displayName: 'Town Editor',
    });
    const reader = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'reader@provincetown.test',
      displayName: 'Town Reader',
    });
    const outsider = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'outsider@provincetown.test',
      displayName: 'Outsider',
    });

    // Create team workspace owned by reviewer, add editor and reader
    const wsRes = await reviewer.api('/api/workspaces', {
      method: 'POST',
      json: { name: 'POST Review Team' },
    });
    assert.equal(wsRes.status, 201);
    const workspaceId = wsRes.data.workspace.id;

    for (const [member, role] of [
      [editor, 'editor'],
      [reader, 'reader'],
    ]) {
      const invRes = await reviewer.api(`/api/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        json: { email: member.user.email, role },
      });
      assert.equal(invRes.status, 201);
      const token = invRes.data.hashFragment.split('/')[1];
      const accRes = await member.api('/api/invitations/accept', {
        method: 'POST',
        json: { token },
      });
      assert.equal(accRes.status, 200);
    }

    // Unauthenticated & non-member rejection
    const unauth = await fetch(`${srv.baseUrl}/api/baselines?workspaceId=${workspaceId}`);
    assert.equal(unauth.status, 401);

    const outsiderList = await outsider.api(`/api/baselines?workspaceId=${workspaceId}`);
    assert.equal(outsiderList.status, 403);

    const v1Pdf = getFixtureV1PdfBuffer();
    const importPayload = {
      workspaceId,
      regulationCode: '555 CMR 3.00',
      title: '555 CMR 3.00: Regulated Agencies, Officers, and Conduct',
      ruleStatus: 'proposed',
      isLatestApplicable: true,
      officialUrl: 'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00-09-20-26-05-00-PM.pdf',
      retrievedAt: '2026-10-01T12:00:00.000Z',
      editionDate: '2026-09-20',
      editionLabel: '2026-09-20 5:00 PM Draft',
      pdfBase64: v1Pdf.toString('base64'),
    };

    // Editor (no review/admin capability) and Reader cannot import
    const editorImport = await editor.api('/api/baselines/import', {
      method: 'POST',
      json: importPayload,
    });
    assert.equal(editorImport.status, 403);

    const readerImport = await reader.api('/api/baselines/import', {
      method: 'POST',
      json: importPayload,
    });
    assert.equal(readerImport.status, 403);

    // Payload >1MB works on /api/baselines/import (route-scoped 22mb limit) while /api/documents still rejects >1MB with 413
    const paddedLargeRes = await reviewer.api('/api/baselines/import', {
      method: 'POST',
      json: {
        ...importPayload,
        editionLabel: 'x'.repeat(1100000),
      },
    });
    assert.equal(paddedLargeRes.status, 201);
    const largeEditionId = paddedLargeRes.data.edition.id;

    // Delete that padded test row or test normal duplicate on clean edition
    await pool.query('DELETE FROM baseline_editions WHERE id = $1', [largeEditionId]);

    const docTooBig = await reviewer.api('/api/documents', {
      method: 'POST',
      json: { data: 'x'.repeat(1048600) },
    });
    assert.equal(docTooBig.status, 413);

    // Import V1 cleanly
    const v1Import = await reviewer.api('/api/baselines/import', {
      method: 'POST',
      json: importPayload,
    });
    assert.equal(v1Import.status, 201);
    const v1 = v1Import.data.edition;
    assert.equal(v1.ruleStatus, 'proposed');
    assert.equal(v1.isLatestApplicable, true);
    assert.equal(v1.verificationStatus, 'pending_review');
    assert.equal(v1.pdfSha256, sha256(v1Pdf));
    assert.equal(v1.pageCount, 4);

    // Duplicate PDF sha256 in same workspace+regulationCode -> 409
    const dupImport = await reviewer.api('/api/baselines/import', {
      method: 'POST',
      json: importPayload,
    });
    assert.equal(dupImport.status, 409);

    // PDF streaming authorization
    const unauthPdf = await fetch(`${srv.baseUrl}/api/baselines/${v1.id}/pdf`);
    assert.equal(unauthPdf.status, 401);

    const outsiderPdf = await outsider.api(`/api/baselines/${v1.id}/pdf`);
    assert.equal(outsiderPdf.status, 403);

    const readerPdf = await reader.api(`/api/baselines/${v1.id}/pdf`);
    assert.equal(readerPdf.status, 200);
    assert.equal(readerPdf.headers.get('content-type'), 'application/pdf');
    assert.equal(readerPdf.headers.get('cache-control'), 'no-store, private');
    assert.equal(Buffer.compare(readerPdf.data, v1Pdf), 0);

    // Record extraction correction without mutating raw DB rows
    const origProvRow = await pool.query(
      `SELECT text_content FROM baseline_provisions WHERE edition_id = $1 AND anchor_key = '3.07'`,
      [v1.id]
    );
    const rawTextBefore = origProvRow.rows[0].text_content;

    const correctedText =
      'Harbormasters and assistant harbormasters conducting maritime duty without carrying firearms or exercising general arrest powers remain subject to 555 CMR 3.08(1)(a) [verified].';
    const corrRes = await reviewer.api(`/api/baselines/${v1.id}/corrections`, {
      method: 'POST',
      json: {
        anchorKey: '3.07',
        fieldName: 'text_content',
        correctedValue: correctedText,
        rationale: 'Verify layout join on section 3.07',
      },
    });
    assert.equal(corrRes.status, 201);
    assert.equal(corrRes.data.correction.anchorKey, '3.07');

    // Confirm raw baseline_provisions is untouched while effective helper returns corrected text
    const rawAfter = await pool.query(
      `SELECT text_content FROM baseline_provisions WHERE edition_id = $1 AND anchor_key = '3.07'`,
      [v1.id]
    );
    assert.equal(rawAfter.rows[0].text_content, rawTextBefore);

    const effective = await getEffectiveBaselineProvisions(pool, v1.id);
    const eff307 = effective.find((p) => p.anchorKey === '3.07');
    assert.equal(eff307.textContent, correctedText);
    assert.equal(eff307.hasCorrections, true);

    // Confirm V1
    const confirm1 = await reviewer.api(`/api/baselines/${v1.id}/confirm`, {
      method: 'POST',
      json: { confirmationNote: 'Verified against official PDF' },
    });
    assert.equal(confirm1.status, 200);
    assert.equal(confirm1.data.edition.verificationStatus, 'confirmed');

    // Post-confirmation correction BEFORE any drafts exist resets verification_status to pending_review
    const corrBeforeDraft = await reviewer.api(`/api/baselines/${v1.id}/corrections`, {
      method: 'POST',
      json: {
        anchorKey: '3.04(1)(f)1.a',
        fieldName: 'page_num',
        correctedValue: 2,
        rationale: 'Confirm page number metadata before drafting',
      },
    });
    assert.equal(corrBeforeDraft.status, 201);
    assert.equal(corrBeforeDraft.data.edition.verificationStatus, 'pending_review');

    // Re-confirm V1
    const confirm2 = await reviewer.api(`/api/baselines/${v1.id}/confirm`, {
      method: 'POST',
      json: { confirmationNote: 'Re-confirmed after page fix' },
    });
    assert.equal(confirm2.status, 200);
    assert.equal(confirm2.data.edition.verificationStatus, 'confirmed');

    // Create a dependent draft + revision + thread + suggestion + Rule Lab assessment on V1
    const draftRes = await pool.query(
      `INSERT INTO amendment_drafts (workspace_id, baseline_edition_id, name, created_by)
       VALUES ($1, $2, 'Harbormaster Clarification Draft', $3)
       RETURNING id`,
      [workspaceId, v1.id, editor.user.id]
    );
    const draftId = draftRes.rows[0].id;

    const p304a = effective.find((p) => p.anchorKey === '3.04(1)(a)');
    const p307 = effective.find((p) => p.anchorKey === '3.07');
    const p304_4b = effective.find((p) => p.anchorKey === '3.04(4)(b)');
    const snapshot = [
      {
        provisionUid: p304a.id,
        baselineAnchorKey: '3.04(1)(a)',
        sectionNum: '3.04',
        label: '(a)',
        ordinal: p304a.ordinal,
        text: p304a.textContent,
        status: 'modified',
      },
      {
        provisionUid: p307.id,
        baselineAnchorKey: '3.07',
        sectionNum: '3.07',
        label: '3.07',
        ordinal: p307.ordinal,
        text: p307.textContent,
        status: 'modified',
      },
      {
        provisionUid: p304_4b.id,
        baselineAnchorKey: '3.04(4)(b)',
        sectionNum: '3.04',
        label: '(b)',
        ordinal: p304_4b.ordinal,
        text: p304_4b.textContent,
        status: 'unchanged',
      },
    ];

    const revRes = await pool.query(
      `INSERT INTO amendment_revisions (
         draft_id, revision_number, baseline_edition_id, actor_user_id, actor_label,
         operation, provisions_snapshot_json, content_digest
       ) VALUES ($1, 1, $2, $3, 'Town Editor', 'create', $4::jsonb, 'dig-1')
       RETURNING id`,
      [draftId, v1.id, editor.user.id, JSON.stringify(snapshot)]
    );
    const revId = revRes.rows[0].id;
    await pool.query(
      `UPDATE amendment_drafts SET current_revision_id = $2, current_revision_number = 1 WHERE id = $1`,
      [draftId, revId]
    );

    const thrRes = await pool.query(
      `INSERT INTO amendment_threads (
         draft_id, workspace_id, provision_uid, start_offset, end_offset,
         quote_text, anchored_revision_id, created_by, created_by_label
       ) VALUES ($1, $2, $3, 0, 10, 'Full-time', $4, $5, 'Town Reviewer')
       RETURNING id`,
      [draftId, workspaceId, p304a.id, revId, reviewer.user.id]
    );
    const threadId = thrRes.rows[0].id;

    const sugRes = await pool.query(
      `INSERT INTO amendment_suggestions (
         draft_id, workspace_id, provision_uid, start_offset, end_offset,
         original_text, suggested_text, anchored_revision_id, created_by, created_by_label
       ) VALUES ($1, $2, $3, 0, 12, 'Harbormasters', 'Appointed Harbormasters', $4, $5, 'Town Reviewer')
       RETURNING id`,
      [draftId, workspaceId, p307.id, revId, reviewer.user.id]
    );
    const suggestionId = sugRes.rows[0].id;

    const scenRes = await pool.query(
      `INSERT INTO rule_lab_scenarios (
         workspace_id, baseline_edition_id, title, category, facts_json, cited_provisions_json, created_by
       ) VALUES ($1, $2, 'Maritime Duties', 'maritime_duties', '{"role":"Assistant Harbormaster"}'::jsonb, '[{"anchorKey":"3.07","citation":"555 CMR 3.07"}]'::jsonb, $3)
       RETURNING id`,
      [workspaceId, v1.id, reviewer.user.id]
    );
    const assessRes = await pool.query(
      `INSERT INTO rule_lab_assessments (
         scenario_id, workspace_id, target_type, baseline_edition_id, draft_id, revision_id,
         assessment_state, outcome_label, cited_wording_digests_json, assessed_by, assessed_by_label
       ) VALUES ($1, $2, 'draft_revision', $3, $4, $5, 'assessed', 'Not Covered', '{"3.07":"abc"}'::jsonb, $6, 'Town Reviewer')
       RETURNING id`,
      [scenRes.rows[0].id, workspaceId, v1.id, draftId, revId, reviewer.user.id]
    );
    const assessmentId = assessRes.rows[0].id;

    // Post-confirmation correction AFTER draft exists -> 409 Conflict
    const corrAfterDraft = await reviewer.api(`/api/baselines/${v1.id}/corrections`, {
      method: 'POST',
      json: {
        anchorKey: '3.07',
        fieldName: 'text_content',
        correctedValue: 'Mutating after draft',
        rationale: 'Should be rejected',
      },
    });
    assert.equal(corrAfterDraft.status, 409);

    // Import newer V2 edition superseding V1
    const v2Pdf = getFixtureV2PdfBuffer();
    const v2Import = await reviewer.api('/api/baselines/import', {
      method: 'POST',
      json: {
        workspaceId,
        regulationCode: '555 CMR 3.00',
        title: '555 CMR 3.00: Regulated Agencies, Officers, and Conduct (Effective)',
        ruleStatus: 'effective',
        isLatestApplicable: true,
        officialUrl: 'https://www.mass.gov/doc/555-cmr-300-effective/download',
        retrievedAt: '2026-11-20T12:00:00.000Z',
        editionDate: '2026-11-15',
        editionLabel: '2026-11-15 Effective',
        supersedesEditionId: v1.id,
        pdfBase64: v2Pdf.toString('base64'),
      },
    });
    assert.equal(v2Import.status, 201);
    const v2 = v2Import.data.edition;
    assert.equal(v2.ruleStatus, 'effective');
    assert.equal(v2.isLatestApplicable, true);

    // Verify V1 is no longer latest applicable
    const v1Detail = await reader.api(`/api/baselines/${v1.id}`);
    assert.equal(v1Detail.status, 200);
    assert.equal(v1Detail.data.edition.isLatestApplicable, false);

    // Verify diff endpoint & classification
    const diffRes = await reader.api(`/api/baselines/${v1.id}/diff/${v2.id}`);
    assert.equal(diffRes.status, 200);
    const changes = diffRes.data.diff.changes;
    assert.equal(changes.find((c) => c.priorAnchorKey === '3.04(1)(a)').changeType, 'modified');
    assert.equal(changes.find((c) => c.priorAnchorKey === '3.07').changeType, 'modified');
    assert.equal(changes.find((c) => c.nextAnchorKey === '3.08(1)(c)').changeType, 'added');
    assert.equal(changes.find((c) => c.priorAnchorKey === '3.04(1)(h)').changeType, 'removed');
    const renum = changes.find((c) => c.priorAnchorKey === '3.04(4)(b)');
    assert.equal(renum.changeType, 'renumbered');
    assert.equal(renum.nextAnchorKey, '3.04(5)');

    // Verify active draft on V1 was flagged without mutating its snapshot or thread anchor_status
    const draftCheck = await pool.query(
      `SELECT baseline_impact_json FROM amendment_drafts WHERE id = $1`,
      [draftId]
    );
    const impact = draftCheck.rows[0].baseline_impact_json;
    assert.equal(impact.newerEditionId, v2.id);
    assert.ok(impact.changedProvisionAnchors.includes('3.04(1)(a)'));
    assert.ok(impact.changedProvisionAnchors.includes('3.07'));
    assert.ok(impact.changedProvisionAnchors.includes('3.04(4)(b)'));
    assert.deepEqual(impact.affectedAnchorIds.threadIds, [threadId]);
    assert.deepEqual(impact.affectedAnchorIds.suggestionIds, [suggestionId]);
    assert.deepEqual(impact.affectedAnchorIds.assessmentIds, [assessmentId]);

    const revAfter = await pool.query(`SELECT provisions_snapshot_json FROM amendment_revisions WHERE id = $1`, [revId]);
    assert.deepEqual(revAfter.rows[0].provisions_snapshot_json, snapshot);

    const thrAfter = await pool.query(`SELECT anchor_status FROM amendment_threads WHERE id = $1`, [threadId]);
    assert.equal(thrAfter.rows[0].anchor_status, 'attached');
  } finally {
    if (srv) await srv.close();
    await cleanup();
  }
});
