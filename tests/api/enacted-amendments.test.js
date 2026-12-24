'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { loadConfig } = require('../../server/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/lib/logger');
const { hashPassword } = require('../../server/lib/crypto');
const { runMigrations } = require('../../server/db/migrate');
const { seedDatabase } = require('../../server/seed/seed');
const publicationService = require('../../server/services/publication-service');
const { createEphemeralDb } = require('../db/test-helper');
const { getFixtureV1PdfBuffer } = require('../fixtures/post-555-cmr-3-fixture');

const ROOT_DIR = path.resolve(__dirname, '../..');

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
  const password = 'EnactedAmendmentPassword123!';
  const passwordHash = await hashPassword(password);
  const userRes = await pool.query(
    `INSERT INTO users (is_structure_staff, email, display_name, password_hash, status)
     VALUES (true, $1, $2, $3, 'active')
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

function initBareRepoWithJurisdiction(bareDir, seedDir) {
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', bareDir]);
  const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-enact-seed-'));
  try {
    execFileSync('git', ['init', '--quiet', '-b', 'main', tmpWt]);
    execFileSync('git', ['remote', 'add', 'origin', bareDir], { cwd: tmpWt });
    const destJur = path.join(tmpWt, 'jurisdictions', 'provincetown');
    fs.mkdirSync(path.dirname(destJur), { recursive: true });
    fs.cpSync(seedDir, destJur, { recursive: true });
    execFileSync('git', ['config', '--local', 'user.name', 'Seed'], { cwd: tmpWt });
    execFileSync('git', ['config', '--local', 'user.email', 'seed@provincetown.local'], { cwd: tmpWt });
    execFileSync('git', ['add', '-A'], { cwd: tmpWt });
    execFileSync('git', ['commit', '--quiet', '-m', 'Initial archive'], { cwd: tmpWt });
    execFileSync('git', ['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], { cwd: tmpWt });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpWt, encoding: 'utf8' }).trim();
  } finally {
    fs.rmSync(tmpWt, { recursive: true, force: true });
  }
}

test('enacted amendments (#20): 3-way reconciliation, certification gates, future effective date, dynamic activation, structure carry-forward, and invariance', async () => {
  const { pool, cleanup } = await createEphemeralDb('lex_enacted_amendments');
  const tmpProtoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-proto-enact-'));
  const bareRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-bare-enact-'));
  let srv;
  try {
    await runMigrations({ pool });
    await seedDatabase({ pool });

    initBareRepoWithJurisdiction(bareRepoDir, path.join(ROOT_DIR, 'jurisdictions', 'provincetown'));
    fs.cpSync(path.join(ROOT_DIR, 'prototype', 'figures'), path.join(tmpProtoDir, 'figures'), {
      recursive: true,
    });
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'index.html'), path.join(tmpProtoDir, 'index.html'));
    fs.copyFileSync(path.join(ROOT_DIR, 'prototype', 'Lex.html'), path.join(tmpProtoDir, 'Lex.html'));

    const baseEnv = {
      ...process.env,
      NODE_ENV: 'test',
      LEX_PROTOTYPE_DIR: tmpProtoDir,
      LEX_PROTOTYPE_OUT_DIR: tmpProtoDir,
      LEX_PUBLISH_MODE: 'local_git',
      LEX_PUBLISH_GIT_DIR: bareRepoDir,
    };
    const config = loadConfig(baseEnv);
    const logger = createLogger({ silent: true });
    const app = createApp({ pool, config, logger });
    srv = await listenApp(app);
    app.locals.config = loadConfig({ ...baseEnv, LEX_ORIGIN: srv.baseUrl });

    const owner = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'enact-owner@provincetown.test',
      displayName: 'Town Clerk Owner',
    });
    const editor = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'enact-editor@provincetown.test',
      displayName: 'Draft Editor',
    });
    const certifier = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'enact-certifier@provincetown.test',
      displayName: 'Town Counsel Certifier',
    });
    const publisher = await createUserAndSignIn({
      pool,
      baseUrl: srv.baseUrl,
      email: 'enact-publisher@provincetown.test',
      displayName: 'Clerk Publisher',
    });

    const wsRes = await owner.api('/api/workspaces', {
      method: 'POST',
      json: {
        name: 'Enacted Amendment Team',
        releasePolicy: {
          allowSelfApproval: false,
          requireSeparatePublisher: true,
          requireSeparateAmendmentCertifier: true,
        },
      },
    });
    assert.equal(wsRes.status, 201);
    const workspaceId = wsRes.data.workspace.id;

    for (const [member, role, capabilities] of [
      [editor, 'editor', null],
      [certifier, 'reviewer', null],
      [publisher, 'reviewer', { public_release: true, publish_amendment: true }],
    ]) {
      const inv = await owner.api(`/api/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        json: { email: member.user.email, role, ...(capabilities ? { capabilities } : {}) },
      });
      const token = inv.data.hashFragment.split('/')[1];
      const acc = await member.api('/api/invitations/accept', { method: 'POST', json: { token } });
      assert.equal(acc.status, 200);
    }

    // Import & confirm a baseline edition for M2 draft linking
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
    const confRes = await owner.api(`/api/baselines/${baselineEdition.id}/confirm`, {
      method: 'POST',
      json: { confirmationNote: 'Confirmed for enacted test' },
    });
    assert.equal(confRes.status, 200);

    // Create an M2 draft and edit provision 3.07 to match our target General By-Law 4-1-1 amendment
    const draftRes = await editor.api('/api/amendments', {
      method: 'POST',
      json: {
        workspaceId,
        baselineEditionId: baselineEdition.id,
        name: 'PRIVATE-AMENDMENT-DRAFT-2027-ATM',
      },
    });
    assert.equal(draftRes.status, 201);
    const draft = draftRes.data.draft;
    const rev1 = draftRes.data.currentRevision;
    const prov307 = rev1.provisions.find((p) => p.baselineAnchorKey === '3.07');
    assert.ok(prov307);

    const adoptedText =
      '4-1-1. Annual Town Meeting. The Annual Town Meeting shall convene on the first Monday in April at 6:00 p.m. as amended by 2027 ATM Art. 14.';

    const rev2Res = await editor.api(`/api/amendments/${draft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 1,
        idempotencyKey: 'enact-rev2',
        summaryNote: 'Align wording with adopted ATM Art. 14',
        operations: [
          {
            type: 'replace',
            provisionUid: prov307.provisionUid,
            text: adoptedText,
            rationale: 'Codify Town Meeting time update',
          },
        ],
      },
    });
    assert.equal(rev2Res.status, 201);
    const rev2 = rev2Res.data.revision;

    // Approve Rev 2 via certifier (separate from editor)
    const approveRes = await certifier.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: {
        revisionId: rev2.id,
        approvalNote: 'Ready for legislative enactment intake',
      },
    });
    assert.equal(approveRes.status, 201);

    // M2 export_packages must NEVER create or mutate enacted_amendments
    const exportRes = await editor.api(`/api/amendments/${draft.id}/export`, {
      method: 'POST',
      json: { requireApproved: true },
    });
    assert.equal(exportRes.status, 201);
    const preEnactedCnt = (await pool.query('SELECT COUNT(*)::int AS cnt FROM enacted_amendments')).rows[0].cnt;
    assert.equal(preEnactedCnt, 0);

    // 1. Intake with a wording discrepancy (differs from draft Rev 2) & missing approvalDate
    const mismatchedIntake = await editor.api('/api/enacted-amendments', {
      method: 'POST',
      json: {
        workspaceId,
        collectionCode: 'g',
        draftId: draft.id,
        targetEditionDate: '2027-07-01',
        approvalDate: null,
        effectiveDate: '2028-01-01',
        enactingAuthority: '2027 Annual Town Meeting Art. 14',
        voteRecord: '2/3 majority (195-31)',
        sourceEvidence: {
          documentTitle: 'Town Clerk Certified Vote Record Art. 14',
          meetingDate: '2027-04-05',
          redistributionStatus: 'confirmed_public_record',
        },
        adoptedProvisions: [
          {
            operation: 'modify',
            provisionNum: '4-1-1',
            draftProvisionUid: prov307.provisionUid,
            text: '4-1-1. Annual Town Meeting. DIFFERENT UNRECONCILED TEXT.',
          },
        ],
        idempotencyKey: 'enact-2027-art14',
      },
    });
    assert.equal(mismatchedIntake.status, 201);
    const eaId = mismatchedIntake.data.enactedAmendment.id;
    assert.equal(mismatchedIntake.data.enactedAmendment.hasDiscrepancy, true);
    assert.equal(mismatchedIntake.data.enactedAmendment.certificationStatus, 'discrepancy_blocked');

    // Certify blocked while discrepancy exists (422)
    const blockedCert = await certifier.api(`/api/enacted-amendments/${eaId}/certify`, {
      method: 'POST',
      json: { certificationNote: 'PRIVATE-CERT-NOTE' },
    });
    assert.equal(blockedCert.status, 422);

    // Ambiguous / unmapped provision detection on reconcile
    const unmappedRec = await editor.api(`/api/enacted-amendments/${eaId}/reconcile`, {
      method: 'POST',
      json: {
        adoptedProvisions: [
          {
            operation: 'modify',
            provisionNum: '99-99-99',
            draftProvisionUid: prov307.provisionUid,
            text: adoptedText,
          },
        ],
      },
    });
    assert.equal(unmappedRec.status, 200);
    assert.equal(unmappedRec.data.enactedAmendment.hasDiscrepancy, true);
    assert.ok(unmappedRec.data.comparison.discrepancies.some((d) => d.type === 'unmapped_provision'));

    // Reconcile with matching adopted text (still missing approvalDate -> certify blocked 422)
    const recNoApprovalDate = await editor.api(`/api/enacted-amendments/${eaId}/reconcile`, {
      method: 'POST',
      json: {
        adoptedProvisions: [
          {
            operation: 'modify',
            provisionNum: '4-1-1',
            draftProvisionUid: prov307.provisionUid,
            text: adoptedText,
          },
        ],
      },
    });
    assert.equal(recNoApprovalDate.status, 200);
    assert.equal(recNoApprovalDate.data.enactedAmendment.hasDiscrepancy, false);
    assert.equal(recNoApprovalDate.data.enactedAmendment.certificationStatus, 'reconciled');

    const noAppDateCert = await certifier.api(`/api/enacted-amendments/${eaId}/certify`, {
      method: 'POST',
      json: {},
    });
    assert.equal(noAppDateCert.status, 422);

    // Set approvalDate, test superseded draft check by committing Rev 3 on draft
    await editor.api(`/api/enacted-amendments/${eaId}/reconcile`, {
      method: 'POST',
      json: { approvalDate: '2027-04-05' },
    });

    const rev3Res = await editor.api(`/api/amendments/${draft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 2,
        idempotencyKey: 'enact-rev3',
        summaryNote: 'Minor tweak creating Rev 3 (supersedes Rev 2 approval)',
        operations: [
          {
            type: 'replace',
            provisionUid: prov307.provisionUid,
            text: adoptedText,
            rationale: 'Re-save on Rev 3',
          },
        ],
      },
    });
    assert.equal(rev3Res.status, 201);

    // Certify rejects superseded draft revision (409)
    const supCert = await certifier.api(`/api/enacted-amendments/${eaId}/certify`, {
      method: 'POST',
      json: {},
    });
    assert.equal(supCert.status, 409);

    // Approve Rev 3 and reconcile enacted amendment to Rev 3
    const app3Res = await certifier.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: { revisionId: rev3Res.data.revision.id, approvalNote: 'Approve Rev 3' },
    });
    assert.equal(app3Res.status, 201);

    const rec3Res = await editor.api(`/api/enacted-amendments/${eaId}/reconcile`, {
      method: 'POST',
      json: { useCurrentRevision: true },
    });
    assert.equal(rec3Res.status, 200);
    assert.equal(rec3Res.data.enactedAmendment.certificationStatus, 'reconciled');

    // Separation & capability checks: editor cannot certify (403); creator (editor) even with cap cannot certify
    const edCert = await editor.api(`/api/enacted-amendments/${eaId}/certify`, {
      method: 'POST',
      json: {},
    });
    assert.equal(edCert.status, 403);

    // Grant editor certify_amendment temporarily to confirm requireSeparateAmendmentCertifier blocks creator/author (403)
    await owner.api(`/api/workspaces/${workspaceId}/members/${editor.user.id}`, {
      method: 'PATCH',
      json: { capabilities: { certify_amendment: true } },
    });
    const selfCert = await editor.api(`/api/enacted-amendments/${eaId}/certify`, {
      method: 'POST',
      json: {},
    });
    assert.equal(selfCert.status, 403);

    // Certifier certifies cleanly
    const certRes = await certifier.api(`/api/enacted-amendments/${eaId}/certify`, {
      method: 'POST',
      json: { certificationNote: 'PRIVATE-CERTIFIER-NOTE-DO-NOT-LEAK' },
    });
    assert.equal(certRes.status, 200);
    assert.equal(certRes.data.enactedAmendment.certificationStatus, 'certified');

    // Certifier cannot publish own certified amendment even if given publish_amendment (403)
    await owner.api(`/api/workspaces/${workspaceId}/members/${certifier.user.id}`, {
      method: 'PATCH',
      json: { capabilities: { publish_amendment: true } },
    });
    const selfPub = await certifier.api('/api/publications', {
      method: 'POST',
      json: { targetType: 'amendment', enactedAmendmentId: eaId, idempotencyKey: 'pub-enact-self' },
    });
    assert.equal(selfPub.status, 403);

    // Separate publisher publishes cleanly
    const certifierPub = await publisher.api('/api/publications', {
      method: 'POST',
      json: { targetType: 'amendment', enactedAmendmentId: eaId, idempotencyKey: 'pub-enact-1' },
    });
    assert.equal(certifierPub.status, 201);
    const pubJob = certifierPub.data.job;
    assert.equal(pubJob.status, 'verified');

    // Verify future effectiveDate (2028-01-01) produced 'adopted_pending_effective' while prior edition stays 'effective'
    const peRows = (
      await pool.query(
        `SELECT id, edition_date, edition_status FROM public_editions
         WHERE collection_code = 'g' ORDER BY edition_date ASC`
      )
    ).rows;
    assert.equal(peRows.length, 2);
    assert.equal(peRows[0].edition_status, 'effective');
    assert.equal(peRows[1].edition_status, 'adopted_pending_effective');

    // Built Lex.html reflects adopted_pending_effective edition while activeEdition stays 2026-10-05
    const htmlPending = fs.readFileSync(path.join(tmpProtoDir, 'Lex.html'), 'utf8');
    const sharedPending = publicationService.extractSharedDataFromHtml(htmlPending);
    assert.equal(sharedPending.g.activeEdition, '2026-10-05');
    assert.equal(sharedPending.g.editions['2028-01-01'] || sharedPending.g.editions['2027-07-01'] ? true : false, true);
    assert.equal(sharedPending.g.editions['2027-07-01'].status, 'adopted_pending_effective');
    assert.ok(Array.isArray(sharedPending.g.editions['2027-07-01'].provisions));
    assert.equal(htmlPending.includes('PRIVATE-CERTIFIER-NOTE-DO-NOT-LEAK'), false);
    assert.equal(htmlPending.includes('PRIVATE-AMENDMENT-DRAFT-2027-ATM'), false);

    // Retry / idempotency on legislative_enactment never duplicates editorial_events
    const legEvs = (
      await pool.query(
        `SELECT * FROM editorial_events WHERE event_category = 'legislative_enactment' AND target_id = $1`,
        [eaId]
      )
    ).rows;
    assert.equal(legEvs.length, 1);

    // Dynamic effective-date activation via LEX_EFFECTIVE_DATE_OVERRIDE (NODE_ENV=test)
    app.locals.config = loadConfig({
      ...baseEnv,
      LEX_ORIGIN: srv.baseUrl,
      LEX_EFFECTIVE_DATE_OVERRIDE: '2028-01-02',
    });
    const pubHistRes = await fetch(`${srv.baseUrl}/api/public/history?collectionCode=g`);
    assert.equal(pubHistRes.status, 200);
    const pubHist = await pubHistRes.json();

    const oldEd = pubHist.editions.find((e) => e.editionDate === '2026-10-05');
    const newEd = pubHist.editions.find((e) => e.editionDate === '2027-07-01');
    assert.equal(oldEd.editionStatus, 'superseded');
    assert.equal(newEd.editionStatus, 'effective');
    assert.equal(pubHist.legislativeEnactments.length, 1);
    assert.equal(pubHist.legislativeEnactments[0].enactingAuthority, '2027 Annual Town Meeting Art. 14');

    // Confirm public history strips private fields
    const pubHistRaw = JSON.stringify(pubHist);
    assert.equal(pubHistRaw.includes('PRIVATE-CERTIFIER-NOTE-DO-NOT-LEAK'), false);
    assert.equal(pubHistRaw.includes('scenarioId'), false);
    assert.equal(pubHistRaw.includes('assessmentId'), false);
    assert.equal(pubHistRaw.includes(editor.user.email), false);

    // Confirm reader automatically rebuilt with new activeEdition = 2027-07-01
    const sharedEffective = publicationService.extractSharedDataFromHtml(
      fs.readFileSync(path.join(tmpProtoDir, 'Lex.html'), 'utf8')
    );
    assert.equal(sharedEffective.g.activeEdition, '2027-07-01');
    assert.equal(sharedEffective.g.editions['2027-07-01'].status, 'effective');
    assert.equal(sharedEffective.g.editions['2026-10-05'].status, 'superseded');

    // Structure-only publish on collection 'p' must NOT touch enacted_amendments
    const pBlocks = (
      await pool.query(
        `SELECT block_id, stream_index FROM provisions
         WHERE source_edition_id = 'p:2026-11-09' AND kind = ''
         ORDER BY stream_index ASC LIMIT 40`
      )
    ).rows;
    let adjPair = null;
    for (let i = 0; i < pBlocks.length - 1; i += 1) {
      if (pBlocks[i + 1].stream_index === pBlocks[i].stream_index + 1) {
        adjPair = [pBlocks[i].block_id, pBlocks[i + 1].block_id];
        break;
      }
    }
    assert.ok(adjPair);
    const pDoc = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId,
        collectionCode: 'p',
        sourceEditionId: 'p:2026-11-09',
        title: 'Structure invariance doc',
        initialGroups: [
          {
            type: 'group',
            children: adjPair,
            parent: null,
            numbering: 'preserve',
            citation: 'individual',
          },
        ],
        note: 'Structure-only check',
      },
    });
    const pSub = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: pDoc.data.document.id, proposedNote: 'Structure-only check' },
    });
    await certifier.api(`/api/submissions/${pSub.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: pSub.data.submission.submissionDigest },
    });
    const pPub = await publisher.api('/api/publications', {
      method: 'POST',
      json: { submissionId: pSub.data.submission.id, idempotencyKey: 'pub-p-invariance' },
    });
    assert.equal(pPub.status, 201);
    assert.equal(pPub.data.job.status, 'verified');

    const postEnactedRows = (await pool.query('SELECT id, certification_status FROM enacted_amendments')).rows;
    assert.equal(postEnactedRows.length, 1);
    assert.equal(postEnactedRows[0].certification_status, 'published');
    const postLegEvCnt = (
      await pool.query(`SELECT COUNT(*)::int AS cnt FROM editorial_events WHERE event_category = 'legislative_enactment'`)
    ).rows[0].cnt;
    assert.equal(postLegEvCnt, 1);

    // Structure carry-forward & renumbering test on collection 'g':
    // 1. Publish two Structure groups on 'g': one on 4-2-1 (unaffected) and one on 4-3-1 (about to be modified by an effective enacted amendment)
    const g421Motions = (
      await pool.query(
        `SELECT block_id FROM provisions
         WHERE source_edition_id = 'g:2027-07-01' AND owner_num = '4-2-1' AND provision_num IS NULL AND kind = ''
         ORDER BY stream_index ASC LIMIT 8`
      )
    ).rows.map((r) => r.block_id);
    const gOtherChild = (
      await pool.query(
        `SELECT block_id FROM provisions
         WHERE source_edition_id = 'g:2027-07-01' AND owner_num IS NOT NULL AND owner_num <> '4-2-1' AND provision_num IS NULL AND kind = ''
         ORDER BY stream_index ASC LIMIT 1`
      )
    ).rows[0].block_id;
    assert.equal(g421Motions.length, 8);
    assert.ok(gOtherChild);

    const gDoc = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId,
        collectionCode: 'g',
        sourceEditionId: 'g:2027-07-01',
        title: 'Carry-forward test doc',
        initialGroups: [
          { type: 'ol', children: g421Motions, parent: '4-2-1', numbering: 'preserve', citation: 'parent' },
          { type: 'aside', children: [gOtherChild], parent: null, numbering: 'preserve', citation: 'individual' },
        ],
        note: 'Add 4-2-1 list and other aside',
      },
    });
    assert.equal(gDoc.status, 201);
    const gSub = await editor.api('/api/submissions', {
      method: 'POST',
      json: { documentId: gDoc.data.document.id, proposedNote: 'Add 4-2-1 list and 4-3-1 aside' },
    });
    assert.equal(gSub.status, 201);
    await certifier.api(`/api/submissions/${gSub.data.submission.id}/approve`, {
      method: 'POST',
      json: { expectedDigest: gSub.data.submission.submissionDigest },
    });
    const gSubPub = await publisher.api('/api/publications', {
      method: 'POST',
      json: { submissionId: gSub.data.submission.id, idempotencyKey: 'pub-g-carry-setup' },
    });
    assert.equal(gSubPub.status, 201);
    assert.equal(gSubPub.data.job.status, 'verified');

    // 2. Now enact an effective amendment modifying gOtherChild and renumbering 4-2-7 -> 4-2-9
    const renumberText = '4-2-9. Renumbered Provision. Renumbered and updated by 2028 ATM Art. 5.';
    const rev4Res = await editor.api(`/api/amendments/${draft.id}/revisions`, {
      method: 'POST',
      json: {
        expectedRevision: 3,
        idempotencyKey: 'enact-rev4-renumber',
        summaryNote: 'Draft for gOtherChild and renumbered 4-2-9',
        operations: [
          {
            type: 'replace',
            provisionUid: prov307.provisionUid,
            text: renumberText,
            rationale: 'Renumber 4-2-7 to 4-2-9',
          },
        ],
      },
    });
    assert.equal(rev4Res.status, 201);
    await certifier.api(`/api/amendments/${draft.id}/approve`, {
      method: 'POST',
      json: { revisionId: rev4Res.data.revision.id, approvalNote: 'Approve Rev 4' },
    });

    const ea2Intake = await editor.api('/api/enacted-amendments', {
      method: 'POST',
      json: {
        workspaceId,
        collectionCode: 'g',
        draftId: draft.id,
        targetEditionDate: '2028-01-01',
        approvalDate: '2027-12-15',
        effectiveDate: '2028-01-01',
        enactingAuthority: '2028 ATM Art. 5',
        sourceEvidence: {
          documentTitle: '2028 ATM Art. 5 Certified Vote',
          redistributionStatus: 'confirmed_public_record',
        },
        adoptedProvisions: [
          {
            operation: 'modify',
            targetBlockId: gOtherChild,
            draftProvisionUid: prov307.provisionUid,
            text: renumberText,
          },
          {
            operation: 'renumber',
            oldProvisionNum: '4-2-7',
            provisionNum: '4-2-9',
            targetBlockId: '4-2-9',
            draftProvisionUid: prov307.provisionUid,
            text: renumberText,
          },
        ],
        idempotencyKey: 'enact-2028-renumber',
      },
    });
    assert.equal(ea2Intake.status, 201);
    const ea2Id = ea2Intake.data.enactedAmendment.id;
    assert.equal(ea2Intake.data.enactedAmendment.hasDiscrepancy, false);

    const ea2Cert = await certifier.api(`/api/enacted-amendments/${ea2Id}/certify`, {
      method: 'POST',
      json: {},
    });
    assert.equal(ea2Cert.status, 200);

    const ea2Pub = await publisher.api('/api/publications', {
      method: 'POST',
      json: { targetType: 'amendment', enactedAmendmentId: ea2Id, idempotencyKey: 'pub-enact-2028-renumber' },
    });
    assert.equal(ea2Pub.status, 201);
    assert.equal(ea2Pub.data.job.status, 'verified');

    const shared2028 = publicationService.extractSharedDataFromHtml(
      fs.readFileSync(path.join(tmpProtoDir, 'Lex.html'), 'utf8')
    );
    assert.equal(shared2028.g.activeEdition, '2028-01-01');
    assert.equal(shared2028.g.editions['2028-01-01'].renumberAliases['4-2-7'], '4-2-9');
    assert.equal(Object.keys(shared2028.g.editions['2028-01-01'].priorLinks).length >= 1, true);
    // Unaffected 4-2-1 list carried forward; modified g431Child aside dropped!
    assert.equal(shared2028.g.chapters['chapter-04'].length, 1);
    assert.equal(shared2028.g.chapters['chapter-04'][0].parent, '4-2-1');
    // Prior editions remain preserved
    assert.ok(shared2028.g.editions['2026-10-05']);
    assert.ok(shared2028.g.editions['2027-07-01']);
    assert.equal(shared2028.g.editions['2027-07-01'].status, 'superseded');

    // Structure submission targeting a superseded edition (g:2026-10-05) cannot be published (409)
    // even with a valid digest and matching base_public_revision_sha!
    const { computeSubmissionDigest } = require('../../server/services/submission-service');
    const supDoc = await editor.api('/api/documents', {
      method: 'POST',
      json: {
        scopeType: 'workspace',
        workspaceId,
        collectionCode: 'g',
        sourceEditionId: 'g:2026-10-05',
        title: 'Superseded edition doc',
        initialGroups: [{ type: 'ol', children: g421Motions, parent: '4-2-1', numbering: 'preserve', citation: 'parent' }],
        note: 'Targets old 2026 edition',
      },
    });
    assert.equal(supDoc.status, 201);
    const oldHead = (
      await pool.query("SELECT published_head_sha FROM source_editions WHERE id = 'g:2026-10-05'")
    ).rows[0].published_head_sha;
    const supOverlay = [{ type: 'ol', children: g421Motions, parent: '4-2-1', numbering: 'preserve', citation: 'parent' }];
    const supPatch = { remove: [], add: supOverlay };
    const validDigest = computeSubmissionDigest({
      sourceEditionId: 'g:2026-10-05',
      basePublicRevisionSha: oldHead,
      overlayGroups: supOverlay,
      patch: supPatch,
      proposedNote: 'Superseded test',
      restoreTargetSha: null,
    });
    const supSubRes = await pool.query(
      `INSERT INTO structure_submissions (
         workspace_id, document_id, document_revision_id, collection_code,
         source_edition_id, base_public_revision_sha, proposed_note,
         patch_json, overlay_groups_json, submission_digest,
         status, submitted_by, submitted_by_label, decided_by, decided_by_label, decided_at
       )
       SELECT $1, d.id, d.current_revision_id, 'g',
              'g:2026-10-05', $5, 'Superseded test',
              $6::jsonb, dr.overlay_groups, $7,
              'approved', $2, 'Editor', $3, 'Reviewer', now()
       FROM documents d
       JOIN document_revisions dr ON dr.id = d.current_revision_id
       WHERE d.id = $4
       RETURNING id`,
      [workspaceId, editor.user.id, certifier.user.id, supDoc.data.document.id, oldHead, JSON.stringify(supPatch), validDigest]
    );
    const supPub = await publisher.api('/api/publications', {
      method: 'POST',
      json: { submissionId: supSubRes.rows[0].id, idempotencyKey: 'pub-superseded-edition' },
    });
    assert.equal(supPub.status, 409);
    assert.match(supPub.data.error, /effective public edition/i);
  } finally {
    if (srv) await srv.close();
    fs.rmSync(tmpProtoDir, { recursive: true, force: true });
    fs.rmSync(bareRepoDir, { recursive: true, force: true });
    await cleanup();
  }
});
