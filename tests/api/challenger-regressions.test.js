'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');

const crdt = require('../../server/lib/collab-crdt');
const docxExporter = require('../../server/lib/docx-exporter');
const {
  isDisallowedIp,
  validateAndFetchOfficialPdf,
} = require('../../server/services/baseline-service');

test('SSRF guard blocks expanded IPv6 loopback, unspecified, and IPv4-mapped/compatible addresses', async () => {
  const disallowedIpv6Forms = [
    '0:0:0:0:0:0:0:1',
    '0000:0000:0000:0000:0000:0000:0000:0001',
    '0:0:0:0:0:0:0:0',
    '0:0:0:0:0:ffff:127.0.0.1',
    '0000:0000:0000:0000:0000:ffff:7f00:0001',
    '::127.0.0.1',
  ];

  for (const ip of disallowedIpv6Forms) {
    assert.equal(
      isDisallowedIp(ip),
      true,
      `Expected expanded/mapped IPv6 address ${ip} to be disallowed`
    );
  }

  for (const ip of ['0:0:0:0:0:0:0:1', '0:0:0:0:0:ffff:127.0.0.1']) {
    let fetchCalled = false;
    await assert.rejects(
      validateAndFetchOfficialPdf(
        'https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00.pdf',
        {
          dnsLookup: async () => [{ address: ip, family: 6 }],
          fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('fetchImpl must not be called for disallowed IP');
          },
        }
      ),
      (err) => err && err.status === 422 && /disallowed/i.test(err.message)
    );
    assert.equal(fetchCalled, false, `fetchImpl was invoked for ${ip}`);
  }
});

test('CRDT converges under concurrent overlapping delete+insert, delete+edit, and interleaved undo', () => {
  const baseProvs = [
    {
      provisionUid: 'p1',
      baselineAnchorKey: '3.04(1)',
      sectionNum: '3.04',
      label: '(1)',
      text: 'The quick brown fox',
      status: 'unchanged',
    },
  ];

  const sA = crdt.createCrdtStateFromProvisions(baseProvs, 0);
  const sB = crdt.createCrdtStateFromProvisions(baseProvs, 0);
  const opsA = crdt.buildTextEditOps(sA, {
    provisionUid: 'p1',
    newText: 'The fox',
    clientId: 'cA',
    userId: 'uA',
    actorLabel: 'Alice',
  });
  const opsB = crdt.buildTextEditOps(sB, {
    provisionUid: 'p1',
    newText: 'The quick very brown fox',
    clientId: 'cB',
    userId: 'uB',
    actorLabel: 'Bob',
  });

  const r1 = crdt.createCrdtStateFromProvisions(baseProvs, 0);
  const r2 = crdt.createCrdtStateFromProvisions(baseProvs, 0);
  crdt.applyOps(r1, [...opsA, ...opsB, ...opsA]);
  crdt.applyOps(r2, [...opsB, ...opsA, ...opsB]);

  assert.equal(crdt.materializeProvisionText(r1.provisions.p1), 'The very fox');
  assert.equal(crdt.materializeProvisionText(r2.provisions.p1), 'The very fox');
  assert.ok(r1.provisions.p1.conflictFlags.includes('concurrent_overlap'));
  assert.ok(r2.provisions.p1.conflictFlags.includes('concurrent_overlap'));
});

test('OOXML DOCX export round-trips combined insert/delete/modify/reorder with special XML chars and zero PII/comment leaks', async () => {
  const baseline = [
    { anchorKey: '3.01', textContent: '3.01: Scope & Purpose <Initial> "A" \'B\'\nLine 2' },
    { anchorKey: '3.02', textContent: '3.02: Definitions — to be deleted & archived.' },
    { anchorKey: '3.03', textContent: '3.03: Jurisdiction remains unchanged.' },
    { anchorKey: '3.05', textContent: '3.05: Reporting duties' },
  ];
  const draftProvisions = [
    {
      provisionUid: 'uid-305',
      baselineAnchorKey: '3.05',
      sectionNum: '3.05',
      label: '3.05',
      ordinal: 0,
      text: '3.05: Reporting & Filing duties <Revised> "14 days"',
      status: 'modified',
      flags: { reordered: true, renumbered: false, referenceChanged: false, affectedRefs: [] },
      rationale: 'Moved & clarified <reporting>',
      authorityRefs: [{ citation: 'M.G.L. c. 6E, § 1' }],
    },
    {
      provisionUid: 'uid-301',
      baselineAnchorKey: '3.01',
      sectionNum: '3.01',
      label: '3.01',
      ordinal: 1,
      text: '3.01: Scope & Purpose <Updated> "A" \'B\'\nLine 2 & 3',
      status: 'modified',
      flags: { reordered: false, renumbered: false, referenceChanged: false, affectedRefs: [] },
      rationale: 'Updated scope',
      authorityRefs: [],
    },
    {
      provisionUid: 'uid-302',
      baselineAnchorKey: '3.02',
      sectionNum: '3.02',
      label: '3.02',
      ordinal: 2,
      text: '3.02: Definitions — to be deleted & archived.',
      status: 'deleted',
      flags: { reordered: false, renumbered: false, referenceChanged: false, affectedRefs: [] },
      rationale: 'Removed',
      authorityRefs: [],
    },
    {
      provisionUid: 'uid-ins',
      baselineAnchorKey: null,
      sectionNum: '3.02A',
      label: '3.02A',
      ordinal: 3,
      text: '3.02A: Inserted Rule & "Safe" <Harbor> \'Test\'\nSub-line',
      status: 'inserted',
      flags: { reordered: false, renumbered: false, referenceChanged: false, affectedRefs: [] },
      rationale: 'Added',
      authorityRefs: [],
    },
    {
      provisionUid: 'uid-303',
      baselineAnchorKey: '3.03',
      sectionNum: '3.03',
      label: '3.03',
      ordinal: 4,
      text: '3.03: Jurisdiction remains unchanged.',
      status: 'unchanged',
      flags: { reordered: false, renumbered: false, referenceChanged: false, affectedRefs: [] },
      rationale: '',
      authorityRefs: [],
    },
  ];

  const secretUserUuid = '11111111-2222-3333-4444-555555555555';
  const secretEmail = 'confidential.counsel@provincetown-ma.gov';
  const secretComment = 'INTERNAL_SECRET_COMMENT_DO_NOT_LEAK_XYZ987';

  const pkg = await docxExporter.buildExportPackageBuffers({
    edition: {
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      regulationCode: '555 CMR 3.00',
      officialUrl: 'https://mapostcommission.gov/test.pdf',
      retrievedAt: '2026-10-01T00:00:00.000Z',
      editionDate: '2026-09-20',
      pdfSha256: 'deadbeef'.repeat(8),
    },
    draft: { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'Combined Edge Draft' },
    revision: {
      id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      revisionNumber: 3,
      contentDigest: 'cafebabe'.repeat(8),
      actorLabel: secretEmail,
      createdAt: '2026-10-02T12:00:00.000Z',
    },
    approval: {
      id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      status: 'active',
      approvedBy: secretUserUuid,
      approvedByLabel: secretUserUuid,
      approvedAt: '2026-10-02T13:00:00.000Z',
      approvalNote: 'Approved for counsel',
    },
    baselineProvisions: baseline,
    draftProvisions,
    includeInternalComments: false,
    reviewThreads: [
      {
        threadStatus: 'open',
        anchorStatus: 'attached',
        quoteText: 'Scope',
        comments: [{ authorLabel: 'Reviewer', body: secretComment }],
      },
    ],
    authorLabel: secretEmail,
  });

  const sim = await docxExporter.simulateAcceptAllAndRejectAll(pkg.redlineDocxBytes);
  const cleanParagraphs = await docxExporter.extractPlainParagraphsFromDocx(pkg.cleanDocxBytes);
  assert.equal(sim.hasTrackRevisions, true);
  assert.deepEqual(sim.acceptAllParagraphs, cleanParagraphs);
  assert.deepEqual(
    sim.rejectAllParagraphs,
    baseline.map((b) => b.textContent)
  );

  for (const [label, buf] of [
    ['redline.docx', pkg.redlineDocxBytes],
    ['clean.docx', pkg.cleanDocxBytes],
    ['change-memo.docx', pkg.memoDocxBytes],
  ]) {
    const zip = await JSZip.loadAsync(buf);
    for (const [fname, entry] of Object.entries(zip.files)) {
      if (entry.dir) continue;
      const content = await entry.async('string');
      assert.ok(!content.includes(secretEmail), `Leaked email in ${label}:${fname}`);
      assert.ok(!content.includes(secretUserUuid), `Leaked user UUID in ${label}:${fname}`);
      assert.ok(!content.includes(secretComment), `Leaked comment in ${label}:${fname}`);
      const badAmp = content
        .replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, '')
        .includes('&');
      assert.equal(badAmp, false, `Unescaped & in ${label}:${fname}`);
    }
  }
});
