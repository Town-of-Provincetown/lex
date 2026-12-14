'use strict';

const crypto = require('node:crypto');

const SCRYPT_LN = 14;
const SCRYPT_N = 1 << SCRYPT_LN; // 16384
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 32 * 1024 * 1024;

function scryptAsync(password, salt, keylen, options) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

function toB64NoPad(buf) {
  return buf.toString('base64').replace(/=+$/, '');
}

async function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string');
  }
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `$scrypt$ln=${SCRYPT_LN},r=${SCRYPT_R},p=${SCRYPT_P}$${toB64NoPad(salt)}$${toB64NoPad(derived)}`;
}

async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 5 || parts[0] !== '' || parts[1] !== 'scrypt') {
    return false;
  }
  const params = {};
  for (const kv of parts[2].split(',')) {
    const [k, v] = kv.split('=');
    const num = Number(v);
    if (!k || !Number.isInteger(num) || num <= 0) return false;
    params[k] = num;
  }
  const ln = params.ln;
  const r = params.r;
  const p = params.p;
  if (!ln || ln < 10 || ln > 20 || !r || r > 32 || !p || p > 16) {
    return false;
  }
  const salt = Buffer.from(parts[3], 'base64');
  const expected = Buffer.from(parts[4], 'base64');
  if (salt.length < 8 || expected.length < 16) {
    return false;
  }
  const N = 1 << ln;
  const derived = await scryptAsync(password, salt, expected.length, {
    N,
    r,
    p,
    maxmem: Math.max(SCRYPT_MAXMEM, 256 * N * r),
  });
  if (derived.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(derived, expected);
}

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function signValue(value, key) {
  if (typeof value !== 'string' || typeof key !== 'string' || !key) {
    throw new Error('Value and signing key are required');
  }
  const sig = crypto.createHmac('sha256', key).update(value).digest('base64url');
  return `${value}.${sig}`;
}

function verifySignedValue(signed, key) {
  if (typeof signed !== 'string' || typeof key !== 'string' || !key) {
    return null;
  }
  const dot = signed.lastIndexOf('.');
  if (dot <= 0 || dot === signed.length - 1) {
    return null;
  }
  const value = signed.slice(0, dot);
  const providedSig = signed.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', key).update(value).digest('base64url');
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  return value;
}

function canonicalSort(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalSort);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) {
      out[key] = canonicalSort(value[key]);
    }
  }
  return out;
}

function canonicalDigest(value) {
  return sha256(JSON.stringify(canonicalSort(value)));
}

module.exports = {
  hashPassword,
  verifyPassword,
  sha256,
  randomToken,
  signValue,
  verifySignedValue,
  canonicalSort,
  canonicalDigest,
};
