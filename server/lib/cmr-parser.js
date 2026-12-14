'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const MAX_PDF_BYTES = 15 * 1024 * 1024; // 15 MB

function assertPdfBuffer(pdfBuffer) {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
    const err = new Error('PDF buffer is empty or invalid');
    err.status = 400;
    throw err;
  }
  if (pdfBuffer.length > MAX_PDF_BYTES) {
    const err = new Error('PDF exceeds 15 MB maximum size');
    err.status = 413;
    throw err;
  }
  const header = pdfBuffer.subarray(0, 5).toString('ascii');
  if (header !== '%PDF-') {
    const err = new Error('Invalid PDF file header (expected %PDF-)');
    err.status = 422;
    throw err;
  }
}

async function extractPdfPages(pdfBuffer, options = {}) {
  assertPdfBuffer(pdfBuffer);

  if (typeof options.extractor === 'function') {
    const pages = await options.extractor(pdfBuffer);
    if (!Array.isArray(pages) || pages.length === 0) {
      const err = new Error('PDF extractor returned no pages');
      err.status = 422;
      throw err;
    }
    return pages.map((p) => String(p ?? ''));
  }

  const runExecFile = options.execFile || execFileAsync;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-cmr-pdf-'));
  const tmpPdfPath = path.join(tmpDir, 'input.pdf');
  try {
    fs.writeFileSync(tmpPdfPath, pdfBuffer);
    const { stdout } = await runExecFile(
      'pdftotext',
      ['-layout', tmpPdfPath, '-'],
      {
        encoding: 'utf8',
        maxBuffer: 25 * 1024 * 1024,
        timeout: 30000,
      }
    );
    const rawPages = String(stdout || '').split('\f');
    if (rawPages.length > 1 && rawPages[rawPages.length - 1].trim() === '') {
      rawPages.pop();
    }
    if (rawPages.length === 0 || (rawPages.length === 1 && !rawPages[0].trim())) {
      const err = new Error('Extracted PDF contains no readable text');
      err.status = 422;
      throw err;
    }
    return rawPages;
  } catch (err) {
    if (err && err.status) throw err;
    const wrapped = new Error(`PDF text extraction failed: ${err && err.message ? err.message : 'unknown error'}`);
    wrapped.status = 422;
    throw wrapped;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function isRunningHeaderOrFooter(trimmed) {
  if (!trimmed) return false;
  if (/^\d+\s+CMR:\s+PEACE OFFICER STANDARDS AND TRAINING COMMISSION$/i.test(trimmed)) return true;
  if (/^\d+\s+CMR:\s+[A-Z0-9\s,&.'-]+$/.test(trimmed) && trimmed.length > 12) return true;
  if (/^DRAFT IN DEVELOPMENT$/i.test(trimmed)) return true;
  if (/^LAST REVISED\b/i.test(trimmed)) return true;
  if (/^555 CMR 3\.00\b.*Page\s+\d+(?:\s+of\s+\d+)?$/i.test(trimmed)) return true;
  if (/^Page\s+\d+\s+of\s+\d+$/i.test(trimmed)) return true;
  if (/^\d{1,3}$/.test(trimmed)) return true;
  return false;
}

function cleanPageLines(pageText) {
  const lines = String(pageText || '').replace(/\r\n?/g, '\n').split('\n');
  const cleaned = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (isRunningHeaderOrFooter(trimmed)) continue;
    cleaned.push(rawLine);
  }
  return cleaned;
}

function extractCrossRefs(text) {
  if (!text) return [];
  const refs = [];
  const seen = new Set();
  const patterns = [
    /\b555\s+CMR\s+\d+\.\d+(?:\([^)]+\))*(?:\d+\.)?(?:[a-z]\.?)?/g,
    /\bM\.G\.L\.\s+c\.\s+\d+[A-Z]?(?:\s*,\s*§§?\s*[\dA-Za-z()-]+)?/g,
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const normalized = m[0].replace(/\s+/g, ' ').trim().replace(/[.,;:]+$/, '');
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        refs.push(normalized);
      }
    }
  }
  return refs;
}

function appendText(existing, addition) {
  const add = addition.trim();
  if (!add) return existing;
  if (!existing) return add;
  if (existing.endsWith('-') && !existing.endsWith(' -')) {
    return `${existing.slice(0, -1)}${add}`;
  }
  return `${existing} ${add}`;
}

function detectTocRange(pageLinesList) {
  // Detect a TOC block typically on page 1 (or 2):
  // A line "Section" (or "Table of Contents") followed by "3.xx: Title" entries
  // before any subsection "(1)" or repeated body section heading.
  const tocSections = [];
  const tocLinesToSkip = new Set(); // "pageIdx:lineIdx"

  let inToc = false;
  let tocStarted = false;
  const seenTocNums = new Set();

  for (let p = 0; p < Math.min(pageLinesList.length, 3); p += 1) {
    const lines = pageLinesList[p];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) {
        if (inToc) tocLinesToSkip.add(`${p}:${i}`);
        continue;
      }

      if (!tocStarted && /^(?:Section|Table of Contents)$/i.test(trimmed)) {
        inToc = true;
        tocStarted = true;
        tocLinesToSkip.add(`${p}:${i}`);
        continue;
      }

      if (inToc) {
        const secMatch = trimmed.match(/^(\d+\.\d+):\s+(.+?)(?:\s+\.{2,}\s*\d+|\s{3,}\d+)?$/);
        if (secMatch) {
          const secNum = secMatch[1];
          if (seenTocNums.has(secNum)) {
            // Body has begun!
            inToc = false;
            return { tocSections, tocLinesToSkip };
          }
          seenTocNums.add(secNum);
          tocSections.push(secNum);
          tocLinesToSkip.add(`${p}:${i}`);
          continue;
        }
        // If we haven't collected any TOC sections yet and hit non-section text, abort TOC detection
        if (seenTocNums.size === 0) {
          inToc = false;
          tocLinesToSkip.clear();
          break;
        }
        // Any subsection marker like (1) or body paragraph ends TOC
        inToc = false;
        return { tocSections, tocLinesToSkip };
      }
    }
  }

  if (!seenTocNums.size) {
    tocLinesToSkip.clear();
  }
  return { tocSections, tocLinesToSkip };
}

function parseCmrPages(pages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error('pages must be a non-empty array');
  }

  let detectedRegulationCode = '555 CMR 3.00';
  let detectedTitle = '555 CMR 3.00: Regulated Agencies, Officers, and Conduct';
  let detectedEditionLabel = '';

  for (let p = 0; p < Math.min(pages.length, 2); p += 1) {
    const pageStr = String(pages[p] || '');
    const regMatch = pageStr.match(/\b(\d+\s+CMR\s+\d+\.\d+)\s*:\s*([^\n]+)/i);
    if (regMatch) {
      detectedRegulationCode = regMatch[1].replace(/\s+/g, ' ').trim();
      detectedTitle = `${detectedRegulationCode}: ${regMatch[2].trim()}`;
    }
    const revMatch = pageStr.match(/LAST REVISED\s+([^\n]+?)(?:\s{2,}|\s+Page\s+\d|$)/i);
    if (revMatch && !detectedEditionLabel) {
      detectedEditionLabel = revMatch[1].trim();
    }
  }

  const pageLinesList = pages.map((p) => cleanPageLines(p));
  const { tocSections, tocLinesToSkip } = detectTocRange(pageLinesList);

  const provisions = [];
  const usedAnchors = new Set();

  let currentSection = null;
  let currentSubsection = null;
  let currentDefinition = null;
  let currentClause = null;
  let currentNumeric = null;
  let currentProvision = null;
  let inDefinitionsSubsection = false;

  function ensureUniqueAnchor(candidate) {
    if (!usedAnchors.has(candidate)) {
      usedAnchors.add(candidate);
      return { anchorKey: candidate, ambiguous: false };
    }
    let idx = 2;
    while (usedAnchors.has(`${candidate}#dup${idx}`)) {
      idx += 1;
    }
    const unique = `${candidate}#dup${idx}`;
    usedAnchors.add(unique);
    return { anchorKey: unique, ambiguous: true };
  }

  function addProvision({
    anchorKeyCandidate,
    sectionNum,
    label,
    parentAnchorKey,
    depth,
    pageNum,
    textContent,
    isDefinition = false,
    definedTerm = null,
    flags = [],
  }) {
    const { anchorKey, ambiguous } = ensureUniqueAnchor(anchorKeyCandidate);
    const extractionFlags = [...flags];
    if (ambiguous) extractionFlags.push('ambiguous_numbering');

    const prov = {
      anchorKey,
      sectionNum,
      label,
      parentAnchorKey,
      depth,
      ordinal: provisions.length,
      pageNum,
      textContent: textContent.trim(),
      isDefinition,
      definedTerm,
      crossRefs: [],
      extractionFlags,
      _startPage: pageNum,
      _lastPage: pageNum,
    };
    provisions.push(prov);
    currentProvision = prov;
    return prov;
  }

  for (let p = 0; p < pageLinesList.length; p += 1) {
    const pageNum = p + 1;
    const lines = pageLinesList[p];

    for (let i = 0; i < lines.length; i += 1) {
      if (tocLinesToSkip.has(`${p}:${i}`)) continue;
      const rawLine = lines[i];
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      // Skip cover / title preamble lines before first section
      if (!currentSection) {
        if (/^555\s+CMR\s+3\.00\b/i.test(trimmed) && !/^\d+\.\d+:/.test(trimmed)) {
          continue;
        }
      }

      // 1. Section heading: "3.01: Scope" or "3.04: Law Enforcement Officer"
      const secMatch = trimmed.match(/^(\d+\.\d+):\s+(.+)$/);
      if (secMatch) {
        const secNum = secMatch[1];
        const secTitle = secMatch[2].trim();
        currentSubsection = null;
        currentDefinition = null;
        currentClause = null;
        currentNumeric = null;
        inDefinitionsSubsection = false;

        currentSection = addProvision({
          anchorKeyCandidate: secNum,
          sectionNum: secNum,
          label: `${secNum}: ${secTitle}`,
          parentAnchorKey: null,
          depth: 0,
          pageNum,
          textContent: `${secNum}: ${secTitle}`,
        });
        continue;
      }

      if (!currentSection) {
        // Ignore preamble before first section
        continue;
      }

      // 2. Subsection: "(1) ..." or "(2) Definitions."
      const subMatch = trimmed.match(/^\((\d+)\)\s*(.*)$/);
      if (subMatch) {
        const num = subMatch[1];
        const rest = subMatch[2].trim();
        const anchorCandidate = `${currentSection.sectionNum}(${num})`;
        currentDefinition = null;
        currentClause = null;
        currentNumeric = null;
        inDefinitionsSubsection =
          currentSection.sectionNum === '3.02' ||
          /\bdefinitions\b/i.test(rest) ||
          /\bterms shall have the following meanings\b/i.test(rest);

        currentSubsection = addProvision({
          anchorKeyCandidate: anchorCandidate,
          sectionNum: currentSection.sectionNum,
          label: `(${num})`,
          parentAnchorKey: currentSection.anchorKey,
          depth: 1,
          pageNum,
          textContent: rest ? `(${num}) ${rest}` : `(${num})`,
        });
        continue;
      }

      // 3. Defined term inside definitions subsection: "Arrest. The taking of a person..."
      if (inDefinitionsSubsection) {
        const defMatch = trimmed.match(/^([A-Z][A-Za-z0-9\s,'"/()-]{1,80}?)\.\s+(.+)$/);
        // Ensure we don't accidentally match a normal sentence that happens to start with capitalized word + "."
        // In 555 CMR 3.02(2), defined terms are short noun phrases (<= 6 words, no verbs like "The", "This", "An", "Any", "If", "Except")
        if (defMatch) {
          const term = defMatch[1].trim();
          const defBody = defMatch[2].trim();
          const words = term.split(/\s+/);
          const isLikelySentenceStart = /^(This|These|Those|Such|Each|Every|Any|When|Where|If|Unless|Except|Upon|In|On|For|No|Not|However|Notwithstanding)\b/i.test(
            words[0]
          );
          if (words.length <= 7 && !isLikelySentenceStart) {
            currentClause = null;
            currentNumeric = null;
            const parent = currentSubsection || currentSection;
            currentDefinition = addProvision({
              anchorKeyCandidate: `${parent.anchorKey}:${term}`,
              sectionNum: currentSection.sectionNum,
              label: `${term}.`,
              parentAnchorKey: parent.anchorKey,
              depth: parent.depth + 1,
              pageNum,
              textContent: `${term}. ${defBody}`,
              isDefinition: true,
              definedTerm: term,
            });
            continue;
          }
        }
      }

      // 4. Lettered clause: "(a) ..."
      const clauseMatch = trimmed.match(/^\(([a-z]{1,2})\)\s*(.*)$/);
      if (clauseMatch) {
        const letter = clauseMatch[1];
        const rest = clauseMatch[2].trim();
        const parent = currentDefinition || currentSubsection || currentSection;
        currentNumeric = null;
        currentClause = addProvision({
          anchorKeyCandidate: `${parent.anchorKey}(${letter})`,
          sectionNum: currentSection.sectionNum,
          label: `(${letter})`,
          parentAnchorKey: parent.anchorKey,
          depth: parent.depth + 1,
          pageNum,
          textContent: rest ? `(${letter}) ${rest}` : `(${letter})`,
        });
        continue;
      }

      // 5. Numeric subclause: "1. ..."
      const numMatch = trimmed.match(/^(\d+)\.\s+(.+)$/);
      if (numMatch) {
        const num = numMatch[1];
        const rest = numMatch[2].trim();
        const parent = currentClause || currentDefinition || currentSubsection || currentSection;
        currentNumeric = addProvision({
          anchorKeyCandidate: `${parent.anchorKey}${num}.`,
          sectionNum: currentSection.sectionNum,
          label: `${num}.`,
          parentAnchorKey: parent.anchorKey,
          depth: parent.depth + 1,
          pageNum,
          textContent: `${num}. ${rest}`,
        });
        continue;
      }

      // 6. Lowercase sub-subclause: "a. ..."
      const subLetterMatch = trimmed.match(/^([a-z])\.\s+(.+)$/);
      if (subLetterMatch) {
        const letter = subLetterMatch[1];
        const rest = subLetterMatch[2].trim();
        const parent = currentNumeric || currentClause || currentSubsection || currentSection;
        const anchorCandidate = parent.anchorKey.endsWith('.')
          ? `${parent.anchorKey}${letter}`
          : `${parent.anchorKey}.${letter}`;
        addProvision({
          anchorKeyCandidate: anchorCandidate,
          sectionNum: currentSection.sectionNum,
          label: `${letter}.`,
          parentAnchorKey: parent.anchorKey,
          depth: parent.depth + 1,
          pageNum,
          textContent: `${letter}. ${rest}`,
        });
        continue;
      }

      // 7. Continuation line for the currently open provision
      if (currentProvision) {
        if (currentProvision._lastPage !== pageNum) {
          currentProvision._lastPage = pageNum;
          if (!currentProvision.extractionFlags.includes('cross_page_continuation')) {
            currentProvision.extractionFlags.push('cross_page_continuation');
          }
        }
        currentProvision.textContent = appendText(currentProvision.textContent, trimmed);
      }
    }
  }

  for (const prov of provisions) {
    prov.crossRefs = extractCrossRefs(prov.textContent);
    delete prov._startPage;
    delete prov._lastPage;
  }

  const bodySections = [...new Set(provisions.map((p) => p.sectionNum))];
  const missingTocSections = tocSections.filter((s) => !bodySections.includes(s));

  return {
    regulationCode: detectedRegulationCode,
    title: detectedTitle,
    editionLabel: detectedEditionLabel,
    tocSections,
    bodySections,
    missingTocSections,
    provisions,
  };
}

module.exports = {
  MAX_PDF_BYTES,
  assertPdfBuffer,
  extractPdfPages,
  parseCmrPages,
  extractCrossRefs,
};
