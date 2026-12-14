'use strict';

const crypto = require('node:crypto');
const { Pool } = require('pg');
const { createPool } = require('../../server/db/pool');

const DEFAULT_ADMIN_DB_URL = 'postgresql://lex:lex@localhost:5432/lex';

function getAdminDatabaseUrl() {
  return process.env.DATABASE_URL || DEFAULT_ADMIN_DB_URL;
}

function buildDbUrl(baseUrl, dbName) {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function createEphemeralDb(prefix = 'lex_test') {
  const adminUrl = getAdminDatabaseUrl();
  const dbName = `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const adminPool = new Pool({ connectionString: adminUrl });
  try {
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await adminPool.end();
  }
  const dbUrl = buildDbUrl(adminUrl, dbName);
  const pool = createPool({ databaseUrl: dbUrl, max: 5 });

  async function cleanup() {
    await pool.end().catch(() => {});
    const dropPool = new Pool({ connectionString: adminUrl });
    try {
      await dropPool.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName]
      );
      await dropPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } finally {
      await dropPool.end();
    }
  }

  return { dbName, dbUrl, pool, cleanup };
}

module.exports = {
  getAdminDatabaseUrl,
  createEphemeralDb,
};
