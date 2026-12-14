'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sha256 } = require('../lib/crypto');
const { codes, edition, printedIndexes, topics, tidy, titleAt } = require('./topics');

function parseSha256Sums(shaFilePath) {
  const lines = fs
    .readFileSync(shaFilePath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  if (lines.length !== 4) {
    throw new Error(`Expected 4 entries in SHA256SUMS, found ${lines.length}`);
  }
  const order = ['g', 'p', 'h', 'z'];
  const checksums = {};
  const filenames = {};
  for (let i = 0; i < order.length; i += 1) {
    const [sha, filename] = lines[i].trim().split(/\s+/);
    if (!sha || !filename) {
      throw new Error(`Malformed SHA256SUMS line: ${lines[i]}`);
    }
    const c = order[i];
    checksums[c] = sha;
    filenames[c] = filename;
  }
  return { checksums, filenames };
}

function provisionNumber(c, n, s) {
  if (c === 'g' && n >= 8 && n < 99) return s.match(/^(\d{1,2}(?:-\d{1,3})+)(?:\.|\s|$)/)?.[1];
  if (c === 'p' && n >= 4) return s.match(/^([A-F\d]{1,2}-\d+-\d+[A-Z]?)\.?\s+[A-Z]/)?.[1];
  if (c === 'h' && n >= 4 && n < 42) return s.match(/^(\d-\d+-\d+)\.?(?:\s|$)/)?.[1];
  if (c === 'z' && n >= 15 && n < 130) return s.match(/^([2-9]\d{3}(?:\.\d+)?)\.?\s+[A-Z(]/)?.[1];
  return undefined;
}

function extractStreams(pages, sourceHashes) {
  const blocks = new Map();
  const sections = new Map();
  const pageBlocks = {};
  const ambiguous = new Set();
  const token = (b) => b.c + '/' + b.id;

  for (const c of codes) {
    let current = null;
    pages[c].forEach((raw, index) => {
      const n = index + 1;
      const items = (pageBlocks[c + n] = []);
      let para = [];
      let num = '';
      let kind = '';

      function flush() {
        if (!para.length) return;
        const text = para.join(' ');
        const key = c + '/' + num;
        if (kind === 'chapter' || kind === 'boundary') current = null;
        const id = num && !blocks.has(key) ? num : 'p' + n + '-b' + (items.length + 1);
        const b = { c, n, id, num, text, kind, parts: [] };
        if (num) {
          if (sections.has(key)) ambiguous.add(key);
          current = b;
          sections.set(key, b);
        }
        if (current && kind !== 'note') {
          current.parts.push(b);
          b.owner = current.num;
        }
        items.push(b);
        blocks.set(token(b), b);
        para = [];
        num = '';
        kind = '';
      }

      for (const line of raw.split('\n')) {
        const s = tidy(line);
        if (!s) {
          flush();
          continue;
        }
        if (
          s === String(n) ||
          /^Town of Provincetown(?: General By-Laws| Harbor Regulations|, Massachusetts – Zoning By-laws)\s*(?:Page )?\d*$/i.test(
            s
          )
        ) {
          continue;
        }
        const ref = provisionNumber(c, n, s);
        const chapter = /^(?:CHAPTER |APPENDIX |ARTICLE |Article \d|Chapter \d|\d+\. [A-Z]{3})/.test(
          s
        );
        const note = /^\d+ (?:Revised|Amended|Approved|Added|Adopted|Deleted|Changed|Inserted)\b/i.test(
          s
        );
        const list = /^(?:(?:[a-zA-Z]|\d{1,3})[.)]\s|\([a-zA-Z0-9]+\)|[•–] )/.test(s);
        if (ref || chapter || list || note || /[.:;!?]$/.test(para.at(-1) || '')) flush();
        if (ref) num = ref;
        if (chapter || note) kind = chapter ? 'chapter' : 'note';
        para.push(s);
        if (chapter || note || (ref && c === 'p') || /^[A-Z][A-Z ,.&/-]{4,}$/.test(s)) flush();
      }
      flush();
      if (!items.length) {
        para = [tidy(raw)];
        flush();
      }
    });
  }

  function resolve(b, number, before, after) {
    const near = before.slice(-95);
    if (
      /(?:charter|Massachusetts General Laws|M\.?G\.?L\.?|CMR)\b[^.;]{0,55}$/i.test(near) &&
      !/(?:by-?laws?|regulations)\s*$/i.test(near)
    ) {
      return undefined;
    }
    let c = b.c;
    const context = near.slice(-45) + ' ' + after.slice(0, 42).split(/[.,;]/)[0];
    if (/general by-?laws?/i.test(context)) c = 'g';
    else if (/zoning by-?laws?/i.test(context)) c = 'z';
    else if (/harbor regulations/i.test(context)) c = 'h';
    else if (/parking and traffic/i.test(context)) c = 'p';
    if (/^\d{4}/.test(number)) {
      if (
        c !== 'z' ||
        (!/(?:§|sections?|arts?\.?|article|under|see|by-?law|and|or|through|,|to)\s*$/i.test(
          near
        ) &&
          !/^\d{4}/.test(near.trim()))
      ) {
        return undefined;
      }
    } else if (
      !/(?:sections?|§|by-?laws?|see|under|per|through|and|or|,|to|chapter|regulations?|subsections?|paragraphs?)\s*$/i.test(
        near
      ) &&
      !/^\s*$/.test(near) &&
      !/^\s*\.{3}/.test(after)
    ) {
      return undefined;
    }
    const key = c + '/' + number;
    if (key === b.c + '/' + b.owner || ambiguous.has(key)) return undefined;
    return sections.get(key);
  }

  function* references(b) {
    const s = b.text;
    for (const m of s.matchAll(/\b(?:[A-F0-9]{1,2}(?:-\d{1,3})+[A-Z]?|[2-9]\d{3}(?:\.\d+)?)\b/g)) {
      if (!m.index && b.num) continue;
      const target = resolve(b, m[0], s.slice(0, m.index), s.slice(m.index + m[0].length));
      if (target) yield { target, m };
    }
  }

  const streams = {};
  const aliases = new Map();

  for (const c of codes) {
    const stream = (streams[c] = []);
    for (let n = 1; n <= pages[c].length; n += 1) {
      if (printedIndexes[c].includes(n)) continue;
      const items = pageBlocks[c + n];
      let last = stream.length - 1;
      while (last >= 0 && stream[last].kind === 'note') last -= 1;
      const prior = stream[last];
      const head = items[0];
      if (
        prior &&
        head &&
        !head.num &&
        !head.kind &&
        !prior.kind &&
        /[a-zA-Z,]$/.test(prior.text) &&
        /^[a-z]/.test(head.text) &&
        !topics[c].some(([start]) => start === n)
      ) {
        prior.text += ' ' + head.text;
        aliases.set(token(head), prior);
        if (head.owner) {
          const owner = sections.get(c + '/' + head.owner);
          if (owner) owner.parts = owner.parts.filter((part) => part !== head);
        }
        stream.push(...items.slice(1));
      } else {
        stream.push(...items);
      }
    }
  }

  const collections = {};
  for (const c of codes) {
    const collectionAliases = Object.fromEntries(
      [...aliases].filter(([, b]) => b.c === c).map(([id, b]) => [id, b.id])
    );
    const rows = streams[c].map((b) => [
      b.id,
      b.num,
      b.owner,
      b.kind,
      b.text,
      titleAt(c, b.n),
      [...references(b)].map(({ target }) => token(target)),
    ]);
    const ids = rows.map((row) => row[0]);
    const registryObject = {
      edition: edition[c],
      checksum: sourceHashes[c],
      aliases: collectionAliases,
      rows,
      ids,
    };
    const fingerprint = sha256(JSON.stringify(registryObject));
    collections[c] = {
      collection: c,
      edition: edition[c],
      checksum: sourceHashes[c],
      aliases: collectionAliases,
      ids,
      fingerprint,
      rows,
      stream: streams[c],
    };
  }

  return { collections, ambiguous };
}

function loadAndExtract({ rootDir = path.resolve(__dirname, '../..') } = {}) {
  const pagesPath = path.join(rootDir, 'prototype/src/pages.json');
  const shaPath = path.join(rootDir, 'prototype/src/SHA256SUMS');
  if (!fs.existsSync(pagesPath)) {
    throw new Error(
      `Missing ${pagesPath}. Build reader extraction cache first via "npm run build:reader".`
    );
  }
  const pages = JSON.parse(fs.readFileSync(pagesPath, 'utf8'));
  const { checksums, filenames } = parseSha256Sums(shaPath);
  const { collections, ambiguous } = extractStreams(pages, checksums);
  return { collections, ambiguous, checksums, filenames };
}

module.exports = {
  parseSha256Sums,
  provisionNumber,
  extractStreams,
  loadAndExtract,
};
