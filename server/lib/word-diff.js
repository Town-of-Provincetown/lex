'use strict';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function tokenizeWords(text) {
  const str = String(text ?? '');
  if (!str) return [];
  return str.match(/\s+|[A-Za-z0-9_'-]+|[^\sA-Za-z0-9_'-]/g) || [];
}

function myersDiffTokens(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return b.map((value) => ({ type: 'insert', value }));
  if (m === 0) return a.map((value) => ({ type: 'delete', value }));

  const max = n + m;
  // Guard memory on extreme synthetic inputs by falling back to coarse word/line chunking
  if (max > 3000) {
    return [
      { type: 'delete', value: a.join('') },
      { type: 'insert', value: b.join('') },
    ];
  }

  const size = 2 * max + 1;
  const offset = max;
  const v = new Int32Array(size);
  v[offset + 1] = 0;
  const trace = [];
  let foundD = -1;

  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  const revOps = [];
  let x = n;
  let y = m;

  for (let d = foundD; d >= 0; d -= 1) {
    const prevV = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && prevV[offset + k - 1] < prevV[offset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[offset + prevK];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      revOps.push({ type: 'equal', value: a[x - 1] });
      x -= 1;
      y -= 1;
    }

    if (d > 0) {
      if (x === prevX) {
        revOps.push({ type: 'insert', value: b[prevY] });
      } else {
        revOps.push({ type: 'delete', value: a[prevX] });
      }
      x = prevX;
      y = prevY;
    }
  }

  revOps.reverse();
  return revOps;
}

function normalizeAndCoalesce(rawOps) {
  // Within any non-equal hunk, order deletes before inserts and merge adjacent same-type tokens.
  const ordered = [];
  let deletes = [];
  let inserts = [];

  function flushHunk() {
    if (deletes.length > 0) {
      ordered.push({ type: 'delete', value: deletes.join('') });
      deletes = [];
    }
    if (inserts.length > 0) {
      ordered.push({ type: 'insert', value: inserts.join('') });
      inserts = [];
    }
  }

  for (const op of rawOps) {
    if (op.type === 'equal') {
      flushHunk();
      if (ordered.length > 0 && ordered[ordered.length - 1].type === 'equal') {
        ordered[ordered.length - 1].value += op.value;
      } else if (op.value) {
        ordered.push({ type: 'equal', value: op.value });
      }
    } else if (op.type === 'delete') {
      if (op.value) deletes.push(op.value);
    } else if (op.type === 'insert') {
      if (op.value) inserts.push(op.value);
    }
  }
  flushHunk();
  return ordered;
}

function diffWords(oldText, newText) {
  const a = tokenizeWords(oldText);
  const b = tokenizeWords(newText);

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const rawOps = [];
  for (let i = 0; i < prefix; i += 1) {
    rawOps.push({ type: 'equal', value: a[i] });
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const midOps = myersDiffTokens(aMid, bMid);
  for (const op of midOps) {
    rawOps.push(op);
  }

  for (let i = a.length - suffix; i < a.length; i += 1) {
    rawOps.push({ type: 'equal', value: a[i] });
  }

  return normalizeAndCoalesce(rawOps);
}

function projectCleanText(tokens) {
  if (!Array.isArray(tokens)) return '';
  return tokens
    .filter((t) => t && t.type !== 'delete')
    .map((t) => t.value || '')
    .join('');
}

function projectOldText(tokens) {
  if (!Array.isArray(tokens)) return '';
  return tokens
    .filter((t) => t && t.type !== 'insert')
    .map((t) => t.value || '')
    .join('');
}

function renderAccessibleRedlineHtml(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return '';
  return tokens
    .map((t) => {
      const safe = escapeHtml(t.value);
      if (t.type === 'insert') {
        const label = escapeHtml(`Added: ${t.value}`);
        return `<ins class="lex-diff-ins" aria-label="${label}"><span class="sr-only">Added: </span>${safe}</ins>`;
      }
      if (t.type === 'delete') {
        const label = escapeHtml(`Deleted: ${t.value}`);
        return `<del class="lex-diff-del" aria-label="${label}"><span class="sr-only">Deleted: </span>${safe}</del>`;
      }
      return safe;
    })
    .join('');
}

module.exports = {
  tokenizeWords,
  diffWords,
  projectCleanText,
  projectOldText,
  renderAccessibleRedlineHtml,
};
