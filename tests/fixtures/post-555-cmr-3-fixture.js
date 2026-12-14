'use strict';

function escapePdfString(str) {
  return String(str)
    .replace(/[^\x20-\x7e]/g, (ch) => (ch === '§' ? 's.' : ' '))
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function buildSyntheticPdf(pageTexts) {
  const objects = [];
  // 1: Catalog, 2: Pages, 3: Font
  const pageObjNums = [];
  let nextObjNum = 4;
  for (let i = 0; i < pageTexts.length; i += 1) {
    pageObjNums.push({ pageObj: nextObjNum, contentObj: nextObjNum + 1 });
    nextObjNum += 2;
  }

  objects.push({
    num: 1,
    body: '<< /Type /Catalog /Pages 2 0 R >>',
  });
  objects.push({
    num: 2,
    body: `<< /Type /Pages /Kids [${pageObjNums.map((p) => `${p.pageObj} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>`,
  });
  objects.push({
    num: 3,
    body: '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>',
  });

  for (let i = 0; i < pageTexts.length; i += 1) {
    const { pageObj, contentObj } = pageObjNums[i];
    const rawLines = String(pageTexts[i]).replace(/\r\n?/g, '\n').split('\n');
    const lines = [];
    for (const raw of rawLines) {
      if (raw.length <= 86) {
        lines.push(raw);
      } else {
        let rest = raw;
        while (rest.length > 86) {
          let splitAt = rest.lastIndexOf(' ', 86);
          if (splitAt <= 0) splitAt = 86;
          lines.push(rest.slice(0, splitAt));
          rest = rest.slice(splitAt).trimStart();
        }
        if (rest) lines.push(rest);
      }
    }
    const ops = ['BT', '/F1 9 Tf', '42 756 Td', '11 TL'];
    for (const line of lines) {
      ops.push(`(${escapePdfString(line)}) Tj T*`);
    }
    ops.push('ET');
    const streamData = ops.join('\n');
    const streamLen = Buffer.byteLength(streamData, 'latin1');

    objects.push({
      num: pageObj,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>`,
    });
    objects.push({
      num: contentObj,
      body: `<< /Length ${streamLen} >>\nstream\n${streamData}\nendstream`,
    });
  }

  const chunks = [];
  let offset = 0;
  function pushStr(s) {
    const b = Buffer.from(s, 'latin1');
    chunks.push(b);
    offset += b.length;
  }

  pushStr('%PDF-1.4\n');
  const offsets = new Map();
  for (const obj of objects) {
    offsets.set(obj.num, offset);
    pushStr(`${obj.num} 0 obj\n${obj.body}\nendobj\n`);
  }

  const xrefOffset = offset;
  const totalObjs = objects.length + 1;
  pushStr(`xref\n0 ${totalObjs}\n`);
  pushStr('0000000000 65535 f \n');
  for (let n = 1; n < totalObjs; n += 1) {
    const off = String(offsets.get(n)).padStart(10, '0');
    pushStr(`${off} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.concat(chunks);
}

const BASE_PAGES_V1 = [
  [
    '555 CMR: PEACE OFFICER STANDARDS AND TRAINING COMMISSION',
    'DRAFT IN DEVELOPMENT',
    '555 CMR 3.00: REGULATED AGENCIES, OFFICERS, AND CONDUCT',
    '',
    'Section',
    '3.01: Scope',
    '3.02: Definitions',
    '3.03: Applicability',
    '3.04: Law Enforcement Officer',
    '3.05: Supervisory and Command Personnel',
    '3.06: Special and Reserve Appointments',
    '3.07: Harbor and Waterway Personnel',
    '3.08: Exemptions and Exclusions',
    '3.09: Certification and Recordkeeping',
    '3.10: Reporting Duties',
    '3.11: Obtaining Information',
    '',
    '3.01: Scope',
    '(1) 555 CMR 3.00 establishes baseline rules for determining covered law enforcement agencies and officers pursuant to M.G.L. c. 6E, s. 1.',
    '(2) Provisions herein apply across municipal, regional, and specialized enforcement units unless exempted by 555 CMR 3.08.',
    'LAST REVISED 09-20-26, 5:00 PM   Page 1 of 4',
  ].join('\n'),
  [
    '555 CMR: PEACE OFFICER STANDARDS AND TRAINING COMMISSION',
    'DRAFT IN DEVELOPMENT',
    '3.02: Definitions',
    '(1) Unless otherwise specified, terms in 555 CMR 3.00 carry their statutory meaning under M.G.L. c. 6E.',
    '(2) For purposes of 555 CMR 3.00, the following terms shall have the following meanings:',
    'Agency. Any municipal police department, sheriff office, or statutory law enforcement body employing officers.',
    'Arrest. The taking of a person into custody to answer for a criminal offense or statutory violation.',
    'Law Enforcement Officer. Any officer empowered by law to preserve the public peace, execute process, or effect an arrest.',
    'Maritime Duty. Routine harbor patrol, mooring inspection, navigation safety warning, and pier traffic control.',
    '3.03: Applicability',
    '(1) Every appointing authority shall review employee duties annually under 555 CMR 3.04 and 555 CMR 3.05.',
    '3.04: Law Enforcement Officer',
    '(1) An individual qualifies as a law enforcement officer if appointed or employed in any of the following capacities:',
    '(a) Full-time or part-time municipal police officer exercising general police powers.',
    '(b) Special state police officer appointed by the Colonel of State Police under statutory authority.',
    '(c) Campus or institutional police officer authorized to exercise powers of arrest.',
    '(d) Environmental or transit enforcement officer vested with arrest authority.',
    '(e) Regional task force officer serving across participating municipalities.',
    '(f) Specialized municipal enforcement officer exercising statutory powers:',
    '1. Where authorized by local bylaw and general law:',
    'a. Including warrant execution or custodial detention.',
    '(g) Town constable empowered to execute criminal process or effect an arrest.',
    '(h) Seasonal or reserve officer appointed for peak municipal operations.',
    'LAST REVISED 09-20-26, 5:00 PM   Page 2 of 4',
  ].join('\n'),
  [
    '555 CMR: PEACE OFFICER STANDARDS AND TRAINING COMMISSION',
    'DRAFT IN DEVELOPMENT',
    '(2) Duties involving routine administrative or regulatory compliance without arrest authority do not alone confer status under 555 CMR 3.04(1).',
    '(4) Particular municipal functions are governed as follows:',
    '(a) Civil citation issuance under municipal bylaw without custodial powers.',
    '(b) Service of purely civil process by a town constable without authority to execute criminal warrants or arrests.',
    '3.05: Supervisory and Command Personnel',
    '(1) Any supervisor exercising operational command over certified or special officers must maintain active certification under 555 CMR 3.04.',
    '3.06: Special and Reserve Appointments',
    '(1) Special and reserve appointments are subject to the following classifications:',
    '(a) Intermittent patrol assignments carrying full police authority.',
    '(b) Dual-role municipal staff dividing scheduled hours between non-sworn operations and sworn enforcement shifts.',
    '3.07: Harbor and Waterway Personnel',
    'Harbormasters and assistant harbormasters conducting maritime duty without carrying firearms or exercising general arrest powers remain subject to 555 CMR 3.08(1)(a).',
    '3.08: Exemptions and Exclusions',
    '(1) The following activities and appointments are excluded from officer certification requirements:',
    '(a) Non-sworn harbor traffic control, mooring fee verification, and no-wake advisories.',
    '(b) Administrative pier coordination and civilian safety outreach.',
    'LAST REVISED 09-20-26, 5:00 PM   Page 3 of 4',
  ].join('\n'),
  [
    '555 CMR: PEACE OFFICER STANDARDS AND TRAINING COMMISSION',
    'DRAFT IN DEVELOPMENT',
    '3.09: Certification and Recordkeeping',
    '(1) Each agency shall retain appointment rosters, training logs, and duty classifications for',
    'inspection by the Commission for not less than six years following separation.',
    '3.10: Reporting Duties',
    '(1) Appointing authorities shall notify the Commission within 14 days of any change in dual-role assignment or supervisory roster.',
    '3.11: Obtaining Information',
    '(1) The Commission may request supplemental duty descriptions to verify compliance with 555 CMR 3.00.',
    'LAST REVISED 09-20-26, 5:00 PM   Page 4 of 4',
  ].join('\n'),
];

// Modify 3.09(1) in V1 so it spans pages 3 -> 4 cleanly for cross-page continuation testing:
const V1_PAGES = [
  BASE_PAGES_V1[0],
  BASE_PAGES_V1[1],
  [
    BASE_PAGES_V1[2].split('\n').slice(0, -1).join('\n'),
    '3.09: Certification and Recordkeeping',
    '(1) Each agency shall retain appointment rosters, training logs, and duty classifications for',
    'LAST REVISED 09-20-26, 5:00 PM   Page 3 of 4',
  ].join('\n'),
  [
    '555 CMR: PEACE OFFICER STANDARDS AND TRAINING COMMISSION',
    'DRAFT IN DEVELOPMENT',
    'inspection by the Commission for not less than six years following separation.',
    '3.10: Reporting Duties',
    '(1) Appointing authorities shall notify the Commission within 14 days of any change in dual-role assignment or supervisory roster.',
    '3.11: Obtaining Information',
    '(1) The Commission may request supplemental duty descriptions to verify compliance with 555 CMR 3.00.',
    'LAST REVISED 09-20-26, 5:00 PM   Page 4 of 4',
  ].join('\n'),
];

const V2_PAGES = [
  V1_PAGES[0].replace('LAST REVISED 09-20-26, 5:00 PM', 'LAST REVISED 11-15-26, 2:00 PM'),
  V1_PAGES[1]
    .replace(
      '(a) Full-time or part-time municipal police officer exercising general police powers.',
      '(a) Full-time, part-time, or intermittent municipal police officer exercising general police powers.'
    )
    .replace('(h) Seasonal or reserve officer appointed for peak municipal operations.\n', '')
    .replace('LAST REVISED 09-20-26, 5:00 PM', 'LAST REVISED 11-15-26, 2:00 PM'),
  [
    '555 CMR: PEACE OFFICER STANDARDS AND TRAINING COMMISSION',
    'DRAFT IN DEVELOPMENT',
    '(2) Duties involving routine administrative or regulatory compliance without arrest authority do not alone confer status under 555 CMR 3.04(1).',
    '(4) Particular municipal functions are governed as follows:',
    '(a) Civil citation issuance under municipal bylaw without custodial powers.',
    '(5) Service of purely civil process by a town constable without authority to execute criminal warrants or arrests.',
    '3.05: Supervisory and Command Personnel',
    '(1) Any supervisor exercising operational command over certified or special officers must maintain active certification under 555 CMR 3.04.',
    '3.06: Special and Reserve Appointments',
    '(1) Special and reserve appointments are subject to the following classifications:',
    '(a) Intermittent patrol assignments carrying full police authority.',
    '(b) Dual-role municipal staff dividing scheduled hours between non-sworn operations and sworn enforcement shifts.',
    '3.07: Harbor and Waterway Personnel',
    'Harbormasters and assistant harbormasters conducting maritime duty without carrying firearms or exercising general arrest powers are governed by 555 CMR 3.08(1)(a) and (c).',
    '3.08: Exemptions and Exclusions',
    '(1) The following activities and appointments are excluded from officer certification requirements:',
    '(a) Non-sworn harbor traffic control, mooring fee verification, and no-wake advisories.',
    '(b) Administrative pier coordination and civilian safety outreach.',
    '(c) Dockside vessel safety inspections performed strictly under municipal harbor rules.',
    '3.09: Certification and Recordkeeping',
    '(1) Each agency shall retain appointment rosters, training logs, and duty classifications for',
    'LAST REVISED 11-15-26, 2:00 PM   Page 3 of 4',
  ].join('\n'),
  V1_PAGES[3].replace('LAST REVISED 09-20-26, 5:00 PM', 'LAST REVISED 11-15-26, 2:00 PM'),
];

function getFixtureV1PdfBuffer() {
  return buildSyntheticPdf(V1_PAGES);
}

function getFixtureV2PdfBuffer() {
  return buildSyntheticPdf(V2_PAGES);
}

module.exports = {
  buildSyntheticPdf,
  V1_PAGES,
  V2_PAGES,
  getFixtureV1PdfBuffer,
  getFixtureV2PdfBuffer,
};
