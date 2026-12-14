'use strict';

const { Pool } = require('pg');

function resolveSsl(databaseUrl, pgSslMode) {
  if (!databaseUrl) return undefined;
  let mode = (pgSslMode || '').toLowerCase();
  try {
    const parsed = new URL(databaseUrl);
    if (!mode && parsed.searchParams.has('sslmode')) {
      mode = parsed.searchParams.get('sslmode').toLowerCase();
    }
  } catch {
    // Ignore malformed URL here; pg will handle or fail cleanly
  }
  if (!mode || mode === 'disable' || mode === 'allow' || mode === 'prefer') {
    return undefined;
  }
  if (mode === 'require') {
    return { rejectUnauthorized: false };
  }
  if (mode === 'verify-ca' || mode === 'verify-full') {
    return { rejectUnauthorized: true };
  }
  return undefined;
}

function createPool({ databaseUrl, pgSslMode, max = 10, logger } = {}) {
  const url = databaseUrl || process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is required');
  }
  const ssl = resolveSsl(url, pgSslMode || process.env.PGSSLMODE);
  const pool = new Pool({
    connectionString: url,
    max,
    ...(ssl ? { ssl } : {}),
  });
  pool.on('error', (err) => {
    if (logger) {
      logger.error('PostgreSQL pool error', { err });
    }
  });
  return pool;
}

async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors after failure
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  resolveSsl,
  createPool,
  withTransaction,
};
