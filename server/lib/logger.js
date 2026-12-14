'use strict';

const REDACTED = '[REDACTED]';

const SENSITIVE_KEYS = new Set([
  'authorization',
  'cookie',
  'setcookie',
  'password',
  'passwordhash',
  'newpassword',
  'currentpassword',
  'token',
  'tokenhash',
  'rawtoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'secret',
  'csrf',
  'csrfsecret',
  'csrftoken',
  'xcsrftoken',
  'overlaygroups',
  'editorialevents',
  'textcontent',
  'payload',
  'databaseurl',
  'lexsignkey',
  'lexbootstraphash',
  'smtpurl',
  'clientsecret',
  'lexoidcclientsecret',
  'pdfbytes',
  'pdfbase64',
  'rawpagesjson',
  'provisionssnapshotjson',
  'crdtsnapshotjson',
  'redlinedocxbytes',
  'cleandocxbytes',
  'memodocxbytes',
  'quotetext',
  'suggestedtext',
  'originaltext',
  'decisionrationale',
  'factsjson',
  'reviewerNotes',
  'reviewernotes',
  'approvalnote',
  'commentbody',
  'privatekey',
  'githubappprivatekey',
  'githubtoken',
  'lexgithubtoken',
  'installationtoken',
  'decisionnote',
  'certificationnote',
]);

const PG_INTERNAL_FIELDS = new Set([
  'detail',
  'hint',
  'where',
  'parameters',
  'internalQuery',
  'internalPosition',
  'position',
  'schema',
  'table',
  'column',
  'dataType',
  'constraint',
  'file',
  'line',
  'routine',
  'length',
  'severity',
]);

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[-_]/g, '');
}

function isSensitiveKey(key) {
  return SENSITIVE_KEYS.has(normalizeKey(key));
}

function scrubString(str) {
  return str
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, 'postgresql://[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\blex_session=[^;\s]+/gi, 'lex_session=[REDACTED]')
    .replace(/\$scrypt\$[^\s"']+/g, '$scrypt$[REDACTED]');
}

function isPgError(err) {
  if (!err || typeof err !== 'object') return false;
  return Boolean(
    err.severity ||
      err.routine ||
      err.constraint ||
      (typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code) && ('detail' in err || 'schema' in err || 'table' in err || 'position' in err))
  );
}

function sanitizeError(err, seen = new WeakSet(), { includeStack = true } = {}) {
  if (!err || typeof err !== 'object') return err;
  if (isPgError(err)) {
    return {
      name: err.name || 'DatabaseError',
      code: err.code || 'PG_ERROR',
      message: 'Database error',
    };
  }
  const out = {
    name: err.name || 'Error',
    message: typeof err.message === 'string' ? scrubString(err.message) : 'Error',
  };
  if (err.code !== undefined) out.code = err.code;
  if (err.status !== undefined) out.status = err.status;
  if (includeStack && typeof err.stack === 'string') {
    out.stack = scrubString(err.stack);
  }
  for (const key of Object.keys(err)) {
    if (PG_INTERNAL_FIELDS.has(key) || key === 'name' || key === 'message' || key === 'code' || key === 'status' || key === 'stack') {
      continue;
    }
    if (isSensitiveKey(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactValue(err[key], seen, { includeStack });
    }
  }
  return out;
}

function redactValue(value, seen = new WeakSet(), opts = {}) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubString(value);
  if (typeof value !== 'object') return value;

  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  if (value instanceof Error) return sanitizeError(value, seen, opts);

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen, opts));
  }

  const out = {};
  for (const key of Object.keys(value)) {
    if (PG_INTERNAL_FIELDS.has(key) && ('code' in value || 'severity' in value)) {
      continue;
    }
    if (isSensitiveKey(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactValue(value[key], seen, opts);
    }
  }
  return out;
}

function createLogger({ stream = process.stdout, errStream = process.stderr, level = 'info', silent = false, includeStack = process.env.NODE_ENV !== 'production' } = {}) {
  const levels = { debug: 10, info: 20, warn: 30, error: 40 };
  const threshold = levels[level] ?? levels.info;

  function write(lvl, msg, meta) {
    if (silent || (levels[lvl] ?? 20) < threshold) return null;
    const entry = {
      ts: new Date().toISOString(),
      level: lvl,
      msg: typeof msg === 'string' ? scrubString(msg) : String(msg),
    };
    if (meta && typeof meta === 'object') {
      const redactedMeta = redactValue(meta, new WeakSet(), { includeStack });
      for (const [k, v] of Object.entries(redactedMeta)) {
        if (k === 'ts' || k === 'level' || k === 'msg') {
          entry[`meta_${k}`] = v;
        } else {
          entry[k] = v;
        }
      }
    }
    const line = JSON.stringify(entry);
    const target = lvl === 'error' || lvl === 'warn' ? errStream : stream;
    target.write(line + '\n');
    return entry;
  }

  return {
    debug: (msg, meta) => write('debug', msg, meta),
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta),
  };
}

module.exports = {
  REDACTED,
  SENSITIVE_KEYS,
  PG_INTERNAL_FIELDS,
  isPgError,
  sanitizeError,
  redactValue,
  createLogger,
};
