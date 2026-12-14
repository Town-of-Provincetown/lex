'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const {
  hashPassword,
  verifyPassword,
  signValue,
  verifySignedValue,
  sha256,
  randomToken,
  canonicalDigest,
} = require('../../server/lib/crypto');
const { createLogger, REDACTED, redactValue } = require('../../server/lib/logger');

test('crypto password hashing uses PHC scrypt format and timingSafeEqual verification', async () => {
  const hash = await hashPassword('CorrectHorseBatteryStaple!99');
  assert.match(hash, /^\$scrypt\$ln=14,r=8,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
  assert.equal(await verifyPassword('CorrectHorseBatteryStaple!99', hash), true);
  assert.equal(await verifyPassword('WrongPassword!99', hash), false);
  assert.equal(await verifyPassword('anything', 'invalid-hash'), false);
});

test('crypto HMAC signing rejects tampered values and keys', () => {
  const key = 'a-very-long-signing-key-at-least-32-bytes';
  const token = randomToken(24);
  const signed = signValue(token, key);
  assert.equal(verifySignedValue(signed, key), token);
  assert.equal(verifySignedValue(signed + 'x', key), null);
  assert.equal(verifySignedValue('x' + signed, key), null);
  assert.equal(verifySignedValue(signed, 'different-key-at-least-32-bytes-long'), null);
  assert.equal(sha256('abc').length, 64);
  assert.equal(canonicalDigest({ b: 2, a: 1 }), canonicalDigest({ a: 1, b: 2 }));
});

test('logger recursively redacts secrets, draft payloads, and PG internals', () => {
  const lines = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  const logger = createLogger({ stream: sink, errStream: sink });

  const pgErr = Object.assign(new Error('duplicate key value violates unique constraint "users_email"'), {
    code: '23505',
    severity: 'ERROR',
    detail: 'Key (email)=(secret@example.com) already exists.',
    hint: 'Use a different email',
    where: 'PL/pgSQL function',
    parameters: ['secret@example.com', 'raw_password'],
    constraint: 'users_email_lower_uidx',
  });

  const circular = { safe: 'ok' };
  circular.self = circular;

  logger.error('test_event', {
    authorization: 'Bearer abc.def.ghi',
    cookie: 'lex_session=secret_val',
    'set-cookie': 'lex_session=secret_val; HttpOnly',
    password: 'pw',
    passwordHash: '$scrypt$ln=14,r=8,p=1$aaa$bbb',
    token: 'tok',
    secret: 'sec',
    csrf: 'csrf123',
    nested: {
      overlayGroups: [{ type: 'ol', children: ['1-1'] }],
      editorialEvents: [{ type: 'edit' }],
      text_content: 'Secret draft prose',
      payload: { raw: 'data' },
      connection: 'postgresql://lex:lex@localhost:5432/lex',
    },
    err: pgErr,
    circular,
  });

  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.authorization, REDACTED);
  assert.equal(parsed.cookie, REDACTED);
  assert.equal(parsed['set-cookie'], REDACTED);
  assert.equal(parsed.password, REDACTED);
  assert.equal(parsed.passwordHash, REDACTED);
  assert.equal(parsed.token, REDACTED);
  assert.equal(parsed.secret, REDACTED);
  assert.equal(parsed.csrf, REDACTED);
  assert.equal(parsed.nested.overlayGroups, REDACTED);
  assert.equal(parsed.nested.editorialEvents, REDACTED);
  assert.equal(parsed.nested.text_content, REDACTED);
  assert.equal(parsed.nested.payload, REDACTED);
  assert.equal(parsed.nested.connection, 'postgresql://[REDACTED]');
  assert.equal(parsed.err.code, '23505');
  assert.equal(parsed.err.message, 'Database error');
  assert.equal(parsed.err.detail, undefined);
  assert.equal(parsed.err.hint, undefined);
  assert.equal(parsed.err.where, undefined);
  assert.equal(parsed.err.parameters, undefined);
  assert.equal(parsed.circular.self, '[Circular]');
  assert.equal(redactValue('Bearer mySecretToken123'), 'Bearer [REDACTED]');
});

test('logger redacts M2 POST review private fields regardless of snake/camelCase', () => {
  const lines = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  const logger = createLogger({ stream: sink, errStream: sink });

  logger.info('m2_sensitive', {
    pdfBytes: Buffer.from('secret-pdf'),
    pdf_base64: 'JVBERi0xLjQ=',
    rawPagesJson: ['page1'],
    provisions_snapshot_json: [{ text: 'secret' }],
    crdtSnapshotJson: { atoms: [] },
    redline_docx_bytes: 'bytes',
    cleanDocxBytes: 'bytes',
    memo_docx_bytes: 'bytes',
    quoteText: 'secret quote',
    suggested_text: 'secret suggestion',
    originalText: 'secret original',
    decision_rationale: 'internal counsel rationale',
    factsJson: { actor: 'officer' },
    reviewer_notes: 'confidential notes',
    approvalNote: 'approved note',
    commentBody: 'private thread body',
    safeField: 'visible-id',
  });

  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  for (const key of [
    'pdfBytes',
    'pdf_base64',
    'rawPagesJson',
    'provisions_snapshot_json',
    'crdtSnapshotJson',
    'redline_docx_bytes',
    'cleanDocxBytes',
    'memo_docx_bytes',
    'quoteText',
    'suggested_text',
    'originalText',
    'decision_rationale',
    'factsJson',
    'reviewer_notes',
    'approvalNote',
    'commentBody',
  ]) {
    assert.equal(parsed[key], REDACTED, `Expected ${key} to be redacted`);
  }
  assert.equal(parsed.safeField, 'visible-id');
});
