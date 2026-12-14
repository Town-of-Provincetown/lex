'use strict';

const JSZip = require('jszip');
const { sha256 } = require('./crypto');
const { diffWords } = require('./word-diff');

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_LIKE_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const DEFAULT_NON_PII_AUTHOR = 'Lex Editorial Team';
const MANUAL_JUDGMENT_NOTICE =
  'Manual Reviewer Judgment — Human assessment per revision; not an automated legal determination.';

const DOCX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function stripInvalidXmlChars(str) {
  // Strip XML 1.0 disallowed control characters while preserving \t, \n, \r
  return String(str ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function escapeXml(str) {
  return stripInvalidXmlChars(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(str) {
  return String(str ?? '')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function sanitizeNonPiiLabel(label, fallback = DEFAULT_NON_PII_AUTHOR) {
  if (typeof label !== 'string') return fallback;
  const trimmed = label.trim();
  if (!trimmed) return fallback;
  if (UUID_LIKE_RE.test(trimmed)) return fallback;
  if (EMAIL_LIKE_RE.test(trimmed)) return fallback;
  return stripInvalidXmlChars(trimmed).slice(0, 120) || fallback;
}

function sanitizeTextForPublicExport(text) {
  return stripInvalidXmlChars(text);
}

function formatIsoDate(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) {
    return new Date().toISOString();
  }
  return d.toISOString();
}

function contentTypesXml() {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="xml" ContentType="application/xml"/>',
    '  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    '  <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>',
    '  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '</Types>',
  ].join('\n');
}

function rootRelsXml() {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>',
    '</Relationships>',
  ].join('\n');
}

function documentRelsXml() {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>',
    '</Relationships>',
  ].join('\n');
}

function settingsXml({ trackRevisions = false } = {}) {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    trackRevisions ? '  <w:trackRevisions/>' : '',
    '  <w:defaultTabStop w:val="720"/>',
    '</w:settings>',
  ]
    .filter(Boolean)
    .join('\n');
}

function stylesXml() {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '  <w:docDefaults>',
    '    <w:rPrDefault>',
    '      <w:rPr>',
    '        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>',
    '        <w:sz w:val="22"/>',
    '      </w:rPr>',
    '    </w:rPrDefault>',
    '    <w:pPrDefault>',
    '      <w:pPr>',
    '        <w:spacing w:after="120" w:line="276" w:lineRule="auto"/>',
    '      </w:pPr>',
    '    </w:pPrDefault>',
    '  </w:docDefaults>',
    '  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">',
    '    <w:name w:val="Normal"/>',
    '    <w:qFormat/>',
    '  </w:style>',
    '  <w:style w:type="paragraph" w:styleId="Heading1">',
    '    <w:name w:val="heading 1"/>',
    '    <w:basedOn w:val="Normal"/>',
    '    <w:qFormat/>',
    '    <w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>',
    '    <w:rPr><w:b/><w:sz w:val="32"/></w:rPr>',
    '  </w:style>',
    '  <w:style w:type="paragraph" w:styleId="Heading2">',
    '    <w:name w:val="heading 2"/>',
    '    <w:basedOn w:val="Normal"/>',
    '    <w:qFormat/>',
    '    <w:pPr><w:spacing w:before="180" w:after="80"/></w:pPr>',
    '    <w:rPr><w:b/><w:sz w:val="26"/></w:rPr>',
    '  </w:style>',
    '</w:styles>',
  ].join('\n');
}

function corePropsXml({ title, subject, creator, modifiedBy, createdAt }) {
  const safeTitle = escapeXml(title || 'Lex Regulatory Export');
  const safeSubject = escapeXml(subject || 'Regulatory Amendment Review Package');
  const safeCreator = escapeXml(sanitizeNonPiiLabel(creator, DEFAULT_NON_PII_AUTHOR));
  const safeModifiedBy = escapeXml(sanitizeNonPiiLabel(modifiedBy, DEFAULT_NON_PII_AUTHOR));
  const iso = escapeXml(formatIsoDate(createdAt));

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<cp:coreProperties',
    '  xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"',
    '  xmlns:dc="http://purl.org/dc/elements/1.1/"',
    '  xmlns:dcterms="http://purl.org/dc/terms/"',
    '  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    `  <dc:title>${safeTitle}</dc:title>`,
    `  <dc:subject>${safeSubject}</dc:subject>`,
    `  <dc:creator>${safeCreator}</dc:creator>`,
    `  <cp:lastModifiedBy>${safeModifiedBy}</cp:lastModifiedBy>`,
    `  <dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created>`,
    `  <dcterms:modified xsi:type="dcterms:W3CDTF">${iso}</dcterms:modified>`,
    '</cp:coreProperties>',
  ].join('\n');
}

function wrapDocumentXml(bodyContentXml) {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '  <w:body>',
    bodyContentXml,
    '    <w:sectPr>',
    '      <w:pgSz w:w="12240" w:h="15840"/>',
    '      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>',
    '    </w:sectPr>',
    '  </w:body>',
    '</w:document>',
  ].join('\n');
}

async function packDocx({ documentXml, settingsOpts = {}, coreProps = {} }) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', contentTypesXml());
  zip.folder('_rels').file('.rels', rootRelsXml());
  const wordDir = zip.folder('word');
  wordDir.folder('_rels').file('document.xml.rels', documentRelsXml());
  wordDir.file('settings.xml', settingsXml(settingsOpts));
  wordDir.file('styles.xml', stylesXml());
  wordDir.file('document.xml', documentXml);
  zip.folder('docProps').file('core.xml', corePropsXml(coreProps));

  return zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

function renderRun(text, { bold = false, italic = false, color = null } = {}) {
  const rPrParts = [];
  if (bold) rPrParts.push('<w:b/>');
  if (italic) rPrParts.push('<w:i/>');
  if (color) rPrParts.push(`<w:color w:val="${escapeXml(color)}"/>`);
  const rPr = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : '';
  return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

function renderPlainParagraph(text, { style = null, bold = false, italic = false, color = null } = {}) {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${escapeXml(style)}"/></w:pPr>` : '';
  return `    <w:p>${pPr}${renderRun(text, { bold, italic, color })}</w:p>`;
}

function renderLabeledLineParagraph(label, value) {
  return `    <w:p>${renderRun(`${label}: `, { bold: true })}${renderRun(String(value ?? ''))}</w:p>`;
}

function longestIncreasingSubsequenceIndices(items, getValue) {
  const n = items.length;
  if (n === 0) return [];
  const tails = [];
  const prev = new Int32Array(n).fill(-1);

  for (let i = 0; i < n; i += 1) {
    const val = getValue(items[i]);
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (getValue(items[tails[mid]]) < val) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }

  const out = [];
  let cur = tails.length > 0 ? tails[tails.length - 1] : -1;
  while (cur !== -1) {
    out.push(cur);
    cur = prev[cur];
  }
  out.reverse();
  return out;
}

function computeAnchorPairing(baselineProvisions, activeDraftProvisions) {
  const baselineIdxByAnchor = new Map();
  baselineProvisions.forEach((p, idx) => {
    if (p && p.anchorKey) {
      baselineIdxByAnchor.set(p.anchorKey, idx);
    }
  });

  const candidateAnchors = [];
  activeDraftProvisions.forEach((d, dIdx) => {
    if (!d || !d.baselineAnchorKey) return;
    if (d.status === 'inserted' || d.status === 'reordered' || (d.flags && d.flags.reordered)) {
      return;
    }
    const bIdx = baselineIdxByAnchor.get(d.baselineAnchorKey);
    if (bIdx === undefined) return;
    candidateAnchors.push({ bIdx, dIdx });
  });

  const lisPositions = longestIncreasingSubsequenceIndices(candidateAnchors, (a) => a.bIdx);
  return lisPositions.map((pos) => candidateAnchors[pos]);
}

async function generateRedlineDocx({
  baselineProvisions = [],
  draftProvisions = [],
  authorLabel = DEFAULT_NON_PII_AUTHOR,
  revisionDate = new Date(),
  title = '555 CMR 3.00 Redline',
} = {}) {
  const safeAuthor = escapeXml(sanitizeNonPiiLabel(authorLabel, DEFAULT_NON_PII_AUTHOR));
  const safeDate = escapeXml(formatIsoDate(revisionDate));
  let nextRevId = 1;
  const allocId = () => {
    const id = nextRevId;
    nextRevId += 1;
    return id;
  };

  const activeDraft = (draftProvisions || []).filter((p) => p && p.status !== 'deleted');
  const anchors = computeAnchorPairing(baselineProvisions || [], activeDraft);
  const segments = [...anchors, { bIdx: baselineProvisions.length, dIdx: activeDraft.length }];

  const paragraphsXml = [];

  function emitDeletedParagraph(text) {
    const pMarkId = allocId();
    const runDelId = allocId();
    const escapedText = escapeXml(sanitizeTextForPublicExport(text));
    paragraphsXml.push(
      `    <w:p>` +
        `<w:pPr><w:rPr><w:del w:id="${pMarkId}" w:author="${safeAuthor}" w:date="${safeDate}"/></w:rPr></w:pPr>` +
        `<w:del w:id="${runDelId}" w:author="${safeAuthor}" w:date="${safeDate}">` +
        `<w:r><w:delText xml:space="preserve">${escapedText}</w:delText></w:r>` +
        `</w:del>` +
        `</w:p>`
    );
  }

  function emitInsertedParagraph(text) {
    const pMarkId = allocId();
    const runInsId = allocId();
    const escapedText = escapeXml(sanitizeTextForPublicExport(text));
    paragraphsXml.push(
      `    <w:p>` +
        `<w:pPr><w:rPr><w:ins w:id="${pMarkId}" w:author="${safeAuthor}" w:date="${safeDate}"/></w:rPr></w:pPr>` +
        `<w:ins w:id="${runInsId}" w:author="${safeAuthor}" w:date="${safeDate}">` +
        `<w:r><w:t xml:space="preserve">${escapedText}</w:t></w:r>` +
        `</w:ins>` +
        `</w:p>`
    );
  }

  function emitInPlaceParagraph(baseText, draftText) {
    const oldClean = sanitizeTextForPublicExport(baseText);
    const newClean = sanitizeTextForPublicExport(draftText);
    if (oldClean === newClean) {
      paragraphsXml.push(
        `    <w:p><w:r><w:t xml:space="preserve">${escapeXml(newClean)}</w:t></w:r></w:p>`
      );
      return;
    }

    const tokens = diffWords(oldClean, newClean);
    const runs = tokens.map((tok) => {
      const escapedVal = escapeXml(tok.value);
      if (tok.type === 'delete') {
        const delId = allocId();
        return `<w:del w:id="${delId}" w:author="${safeAuthor}" w:date="${safeDate}"><w:r><w:delText xml:space="preserve">${escapedVal}</w:delText></w:r></w:del>`;
      }
      if (tok.type === 'insert') {
        const insId = allocId();
        return `<w:ins w:id="${insId}" w:author="${safeAuthor}" w:date="${safeDate}"><w:r><w:t xml:space="preserve">${escapedVal}</w:t></w:r></w:ins>`;
      }
      return `<w:r><w:t xml:space="preserve">${escapedVal}</w:t></w:r>`;
    });
    paragraphsXml.push(`    <w:p>${runs.join('')}</w:p>`);
  }

  let bCursor = 0;
  let dCursor = 0;

  for (const seg of segments) {
    while (bCursor < seg.bIdx) {
      emitDeletedParagraph(baselineProvisions[bCursor]?.textContent ?? '');
      bCursor += 1;
    }
    while (dCursor < seg.dIdx) {
      emitInsertedParagraph(activeDraft[dCursor]?.text ?? '');
      dCursor += 1;
    }
    if (seg.bIdx < baselineProvisions.length && seg.dIdx < activeDraft.length) {
      emitInPlaceParagraph(
        baselineProvisions[seg.bIdx]?.textContent ?? '',
        activeDraft[seg.dIdx]?.text ?? ''
      );
      bCursor += 1;
      dCursor += 1;
    }
  }

  const documentXml = wrapDocumentXml(paragraphsXml.join('\n'));
  return packDocx({
    documentXml,
    settingsOpts: { trackRevisions: true },
    coreProps: {
      title,
      subject: 'Tracked Changes Redline',
      creator: authorLabel,
      modifiedBy: authorLabel,
      createdAt: revisionDate,
    },
  });
}

async function generateCleanDocx({
  draftProvisions = [],
  authorLabel = DEFAULT_NON_PII_AUTHOR,
  revisionDate = new Date(),
  title = '555 CMR 3.00 Clean Draft',
} = {}) {
  const activeDraft = (draftProvisions || []).filter((p) => p && p.status !== 'deleted');
  const paragraphsXml = activeDraft.map((p) =>
    renderPlainParagraph(sanitizeTextForPublicExport(p.text ?? ''))
  );

  const documentXml = wrapDocumentXml(paragraphsXml.join('\n'));
  return packDocx({
    documentXml,
    settingsOpts: { trackRevisions: false },
    coreProps: {
      title,
      subject: 'Clean Regulatory Draft Text',
      creator: authorLabel,
      modifiedBy: authorLabel,
      createdAt: revisionDate,
    },
  });
}

function summarizeProvisionChanges(baselineProvisions = [], draftProvisions = []) {
  const baseByAnchor = new Map(
    (baselineProvisions || []).map((b) => [b.anchorKey, b])
  );
  const changes = [];

  for (const p of draftProvisions || []) {
    if (!p) continue;
    const base = p.baselineAnchorKey ? baseByAnchor.get(p.baselineAnchorKey) : null;
    const isReordered = Boolean(p.status === 'reordered' || (p.flags && p.flags.reordered));
    const isRenumbered = Boolean(p.flags && p.flags.renumbered);
    const isRefChanged = Boolean(p.flags && p.flags.referenceChanged);
    const baseText = base ? String(base.textContent || '') : '';
    const draftText = String(p.text || '');

    let changeType = p.status || 'unchanged';
    if (changeType === 'unchanged' && isReordered) {
      changeType = 'reordered';
    } else if (changeType === 'unchanged' && base && baseText !== draftText) {
      changeType = 'modified';
    }

    if (changeType !== 'unchanged' || isReordered || isRenumbered || isRefChanged) {
      const citation = p.baselineAnchorKey
        ? `555 CMR ${p.baselineAnchorKey}`
        : p.sectionNum
          ? `555 CMR ${p.sectionNum}${p.label || ''}`
          : p.label || 'New Provision';
      const flagsList = [];
      if (isReordered && changeType !== 'reordered') flagsList.push('reordered');
      if (isRenumbered) flagsList.push('renumbered');
      if (isRefChanged) flagsList.push('referenceChanged');

      changes.push({
        provisionUid: p.provisionUid,
        citation,
        changeType,
        flags: flagsList,
        rationale: p.rationale || '',
        authorityRefs: Array.isArray(p.authorityRefs) ? p.authorityRefs : [],
      });
    }
  }

  return changes;
}

async function generateChangeMemoDocx({
  edition,
  draft,
  revision,
  approval = null,
  baselineProvisions = [],
  draftProvisions = [],
  ruleLabSummary = null,
  includeInternalComments = false,
  reviewThreads = [],
  authorLabel = DEFAULT_NON_PII_AUTHOR,
  generatedAt = new Date(),
} = {}) {
  const safeAuthor = sanitizeNonPiiLabel(authorLabel, DEFAULT_NON_PII_AUTHOR);
  const regCode = (edition && edition.regulationCode) || '555 CMR 3.00';
  const paragraphs = [];

  paragraphs.push(
    renderPlainParagraph(`${regCode} — Counsel Handoff Change Memo`, { style: 'Heading1' })
  );

  if (approval && approval.status === 'active') {
    paragraphs.push(
      renderPlainParagraph(
        `APPROVED REVISION — Approval ID: ${approval.id}`,
        { bold: true, color: '1B5E20' }
      )
    );
    paragraphs.push(
      renderLabeledLineParagraph(
        'Approved By',
        sanitizeNonPiiLabel(approval.approvedByLabel, 'Lex Reviewer')
      )
    );
    paragraphs.push(
      renderLabeledLineParagraph('Approved At', formatIsoDate(approval.approvedAt))
    );
    if (approval.approvalNote) {
      paragraphs.push(renderLabeledLineParagraph('Approval Note', approval.approvalNote));
    }
  } else {
    paragraphs.push(
      renderPlainParagraph(
        'UNAPPROVED DRAFT — NOT FOR FINAL FILING OR PUBLICATION',
        { bold: true, color: 'B71C1C' }
      )
    );
  }

  paragraphs.push(renderPlainParagraph('Source & Revision Provenance', { style: 'Heading2' }));
  paragraphs.push(renderLabeledLineParagraph('Regulation', regCode));
  paragraphs.push(
    renderLabeledLineParagraph('Official Source URL', edition ? edition.officialUrl : '')
  );
  paragraphs.push(
    renderLabeledLineParagraph(
      'Retrieval Date',
      edition ? formatIsoDate(edition.retrievedAt) : ''
    )
  );
  paragraphs.push(
    renderLabeledLineParagraph('Edition Date', edition ? edition.editionDate : '')
  );
  paragraphs.push(
    renderLabeledLineParagraph('Baseline PDF SHA-256', edition ? edition.pdfSha256 : '')
  );
  paragraphs.push(
    renderLabeledLineParagraph('baseline_edition_id', edition ? edition.id : '')
  );
  paragraphs.push(renderLabeledLineParagraph('draft_id', draft ? draft.id : ''));
  paragraphs.push(
    renderLabeledLineParagraph('Draft Name', draft ? draft.name : '')
  );
  paragraphs.push(renderLabeledLineParagraph('revision_id', revision ? revision.id : ''));
  paragraphs.push(
    renderLabeledLineParagraph('revision_number', revision ? revision.revisionNumber : '')
  );
  paragraphs.push(
    renderLabeledLineParagraph('content_digest', revision ? revision.contentDigest : '')
  );
  paragraphs.push(
    renderLabeledLineParagraph('Generated At', formatIsoDate(generatedAt))
  );

  paragraphs.push(
    renderPlainParagraph('Provision-by-Provision Change Summary', { style: 'Heading2' })
  );

  const changes = summarizeProvisionChanges(baselineProvisions, draftProvisions);
  if (changes.length === 0) {
    paragraphs.push(
      renderPlainParagraph('No substantive provision changes recorded relative to baseline.')
    );
  } else {
    for (const ch of changes) {
      const flagSuffix = ch.flags.length > 0 ? ` [${ch.flags.join(', ')}]` : '';
      paragraphs.push(
        renderPlainParagraph(
          `${ch.citation} — ${ch.changeType.toUpperCase()}${flagSuffix}`,
          { bold: true }
        )
      );
      paragraphs.push(
        renderLabeledLineParagraph(
          'Rationale',
          ch.rationale ? sanitizeTextForPublicExport(ch.rationale) : 'None recorded'
        )
      );
      const refsText =
        ch.authorityRefs.length > 0
          ? ch.authorityRefs
              .map((r) => {
                const cit = sanitizeTextForPublicExport(r.citation || '');
                const note = r.note ? ` (${sanitizeTextForPublicExport(r.note)})` : '';
                return `${cit}${note}`;
              })
              .join('; ')
          : 'None recorded';
      paragraphs.push(renderLabeledLineParagraph('Authority References', refsText));
    }
  }

  paragraphs.push(renderPlainParagraph('Rule Lab Impact Summary', { style: 'Heading2' }));
  paragraphs.push(renderPlainParagraph(MANUAL_JUDGMENT_NOTICE, { italic: true }));

  if (ruleLabSummary) {
    const counts = ruleLabSummary.counts || {};
    paragraphs.push(
      renderLabeledLineParagraph(
        'Bucket Counts',
        `changed: ${counts.changed ?? 0}, unchanged: ${counts.unchanged ?? 0}, unresolved: ${counts.unresolved ?? 0}, untestedOrStale: ${counts.untestedOrStale ?? 0}`
      )
    );
    const buckets = ruleLabSummary.buckets || {};
    for (const bucketName of ['changed', 'unchanged', 'unresolved', 'untestedOrStale']) {
      const items = Array.isArray(buckets[bucketName]) ? buckets[bucketName] : [];
      for (const item of items) {
        const baseLabel =
          item.baseline && item.baseline.assessment && item.baseline.assessment.outcomeLabel
            ? item.baseline.assessment.outcomeLabel
            : (item.baseline && item.baseline.state) || 'unassessed';
        const altLabel =
          item.alternative && item.alternative.assessment && item.alternative.assessment.outcomeLabel
            ? item.alternative.assessment.outcomeLabel
            : (item.alternative && item.alternative.state) || 'unassessed';
        paragraphs.push(
          renderPlainParagraph(
            `[${bucketName}] ${item.scenarioTitle || item.scenarioId}: baseline="${baseLabel}" vs draft="${altLabel}"`
          )
        );
      }
    }
  } else {
    paragraphs.push(renderPlainParagraph('No Rule Lab scenarios evaluated for this baseline.'));
  }

  if (includeInternalComments) {
    paragraphs.push(
      renderPlainParagraph('Internal Review Commentary (Explicitly Included)', {
        style: 'Heading2',
      })
    );
    if (!Array.isArray(reviewThreads) || reviewThreads.length === 0) {
      paragraphs.push(renderPlainParagraph('No review threads recorded.'));
    } else {
      for (const th of reviewThreads) {
        paragraphs.push(
          renderPlainParagraph(
            `Thread [${th.threadStatus || 'open'} / ${th.anchorStatus || 'attached'}] on "${sanitizeTextForPublicExport(th.quoteText || '')}"`,
            { bold: true }
          )
        );
        for (const c of th.comments || []) {
          const cAuthor = sanitizeNonPiiLabel(c.authorLabel, 'Reviewer');
          paragraphs.push(
            renderPlainParagraph(
              `  - ${cAuthor}: ${sanitizeTextForPublicExport(c.body || '')}`
            )
          );
        }
      }
    }
  }

  const documentXml = wrapDocumentXml(paragraphs.join('\n'));
  return packDocx({
    documentXml,
    settingsOpts: { trackRevisions: false },
    coreProps: {
      title: `${regCode} Change Memo`,
      subject: 'Counsel Handoff Change Memo',
      creator: safeAuthor,
      modifiedBy: safeAuthor,
      createdAt: generatedAt,
    },
  });
}

async function buildExportPackageBuffers({
  edition,
  draft,
  revision,
  approval = null,
  baselineProvisions = [],
  draftProvisions = [],
  ruleLabSummary = null,
  includeInternalComments = false,
  reviewThreads = [],
  authorLabel = DEFAULT_NON_PII_AUTHOR,
  generatedAt = new Date(),
} = {}) {
  const safeAuthor = sanitizeNonPiiLabel(authorLabel, DEFAULT_NON_PII_AUTHOR);
  const revDate = revision && revision.createdAt ? revision.createdAt : generatedAt;
  const regCode = (edition && edition.regulationCode) || '555 CMR 3.00';

  const redlineDocxBytes = await generateRedlineDocx({
    baselineProvisions,
    draftProvisions,
    authorLabel: safeAuthor,
    revisionDate: revDate,
    title: `${regCode} Redline (Rev ${revision ? revision.revisionNumber : ''})`,
  });

  const cleanDocxBytes = await generateCleanDocx({
    draftProvisions,
    authorLabel: safeAuthor,
    revisionDate: revDate,
    title: `${regCode} Clean Draft (Rev ${revision ? revision.revisionNumber : ''})`,
  });

  const memoDocxBytes = await generateChangeMemoDocx({
    edition,
    draft,
    revision,
    approval,
    baselineProvisions,
    draftProvisions,
    ruleLabSummary,
    includeInternalComments: Boolean(includeInternalComments),
    reviewThreads: includeInternalComments ? reviewThreads : [],
    authorLabel: safeAuthor,
    generatedAt,
  });

  const manifest = {
    regulationCode: regCode,
    officialUrl: edition ? edition.officialUrl : null,
    retrievedAt: edition ? formatIsoDate(edition.retrievedAt) : null,
    editionDate: edition ? edition.editionDate : null,
    pdfSha256: edition ? edition.pdfSha256 : null,
    baselineEditionId: edition ? edition.id : null,
    draftId: draft ? draft.id : null,
    draftName: draft ? draft.name : null,
    revisionId: revision ? revision.id : null,
    revisionNumber: revision ? revision.revisionNumber : null,
    contentDigest: revision ? revision.contentDigest : null,
    approvalId: approval && approval.status === 'active' ? approval.id : null,
    approvalStatus: approval && approval.status === 'active' ? 'approved' : 'unapproved_draft',
    approvedByLabel:
      approval && approval.status === 'active'
        ? sanitizeNonPiiLabel(approval.approvedByLabel, 'Lex Reviewer')
        : null,
    approvedAt:
      approval && approval.status === 'active' ? formatIsoDate(approval.approvedAt) : null,
    includeInternalComments: Boolean(includeInternalComments),
    generatedAt: formatIsoDate(generatedAt),
    artifacts: {
      'redline.docx': {
        sha256: sha256(redlineDocxBytes),
        bytes: redlineDocxBytes.length,
        contentType: DOCX_CONTENT_TYPE,
      },
      'clean.docx': {
        sha256: sha256(cleanDocxBytes),
        bytes: cleanDocxBytes.length,
        contentType: DOCX_CONTENT_TYPE,
      },
      'change-memo.docx': {
        sha256: sha256(memoDocxBytes),
        bytes: memoDocxBytes.length,
        contentType: DOCX_CONTENT_TYPE,
      },
    },
  };

  return {
    redlineDocxBytes,
    cleanDocxBytes,
    memoDocxBytes,
    manifest,
  };
}

function extractParagraphElements(documentXml) {
  const paragraphs = [];
  const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  let match;
  while ((match = pRe.exec(documentXml)) !== null) {
    paragraphs.push(match[1]);
  }
  return paragraphs;
}

function extractTextNodes(fragmentXml, tagName) {
  const re = new RegExp(`<w:${tagName}\\b[^>]*>([\\s\\S]*?)<\\/w:${tagName}>`, 'g');
  let out = '';
  let m;
  while ((m = re.exec(fragmentXml)) !== null) {
    out += unescapeXml(m[1]);
  }
  return out;
}

function stripPPr(pInnerXml) {
  return pInnerXml.replace(/<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/g, '');
}

async function extractPlainParagraphsFromDocx(docxBuffer) {
  const zip = await JSZip.loadAsync(docxBuffer);
  const docFile = zip.file('word/document.xml');
  if (!docFile) {
    throw new Error('Missing word/document.xml in docx');
  }
  const xml = await docFile.async('string');
  return extractParagraphElements(xml).map((inner) => extractTextNodes(stripPPr(inner), 't'));
}

async function simulateAcceptAllAndRejectAll(redlineDocxBuffer) {
  const zip = await JSZip.loadAsync(redlineDocxBuffer);
  const docFile = zip.file('word/document.xml');
  if (!docFile) {
    throw new Error('Missing word/document.xml in redline.docx');
  }
  const settingsFile = zip.file('word/settings.xml');
  const settingsXmlStr = settingsFile ? await settingsFile.async('string') : '';
  const documentXml = await docFile.async('string');

  const acceptAllParagraphs = [];
  const rejectAllParagraphs = [];

  for (const pInner of extractParagraphElements(documentXml)) {
    const pPrMatch = pInner.match(/<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/);
    const pPrXml = pPrMatch ? pPrMatch[1] : '';
    const hasParaMarkIns = /<w:rPr\b[^>]*>[\s\S]*?<w:ins\b/.test(pPrXml);
    const hasParaMarkDel = /<w:rPr\b[^>]*>[\s\S]*?<w:del\b/.test(pPrXml);

    const contentXml = stripPPr(pInner);
    let acceptText = '';
    let rejectText = '';

    // Tokenize top-level <w:ins>, <w:del>, and normal <w:r> elements in order
    const blockRe =
      /<w:ins\b[^>]*>[\s\S]*?<\/w:ins>|<w:del\b[^>]*>[\s\S]*?<\/w:del>|<w:r\b[^>]*>[\s\S]*?<\/w:r>/g;
    let tokMatch;
    while ((tokMatch = blockRe.exec(contentXml)) !== null) {
      const chunk = tokMatch[0];
      if (chunk.startsWith('<w:ins')) {
        acceptText += extractTextNodes(chunk, 't');
      } else if (chunk.startsWith('<w:del')) {
        rejectText += extractTextNodes(chunk, 'delText');
      } else if (chunk.startsWith('<w:r')) {
        const t = extractTextNodes(chunk, 't');
        acceptText += t;
        rejectText += t;
      }
    }

    if (!hasParaMarkDel) {
      acceptAllParagraphs.push(acceptText);
    }
    if (!hasParaMarkIns) {
      rejectAllParagraphs.push(rejectText);
    }
  }

  return {
    hasTrackRevisions: /<w:trackRevisions\s*\/>/.test(settingsXmlStr),
    acceptAllParagraphs,
    rejectAllParagraphs,
    documentXml,
    settingsXml: settingsXmlStr,
  };
}

module.exports = {
  DOCX_CONTENT_TYPE,
  DEFAULT_NON_PII_AUTHOR,
  sanitizeNonPiiLabel,
  generateRedlineDocx,
  generateCleanDocx,
  generateChangeMemoDocx,
  buildExportPackageBuffers,
  extractPlainParagraphsFromDocx,
  simulateAcceptAllAndRejectAll,
};
