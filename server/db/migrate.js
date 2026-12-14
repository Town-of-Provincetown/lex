'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sha256 } = require('../lib/crypto');
const { createPool } = require('./pool');
const { createLogger } = require('../lib/logger');

const ADVISORY_LOCK_KEY = 74839201;
const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, 'migrations');

function loadMigrationFiles(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }
  const files = fs
    .readdirSync(migrationsDir)
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/i.test(name))
    .sort();

  const seenVersions = new Set();
  return files.map((file) => {
    const version = Number(file.slice(0, 4));
    if (seenVersions.has(version)) {
      throw new Error(`Duplicate migration version ${version}`);
    }
    seenVersions.add(version);
    const fullPath = path.join(migrationsDir, file);
    const sql = fs.readFileSync(fullPath, 'utf8');
    return {
      version,
      name: file,
      checksum: sha256(sql),
      sql,
    };
  });
}

async function runMigrations({ pool, migrationsDir = DEFAULT_MIGRATIONS_DIR, logger } = {}) {
  const migrations = loadMigrationFiles(migrationsDir);
  const client = await pool.connect();
  let lockHeld = false;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    lockHeld = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const existing = await client.query(
      'SELECT version, name, checksum FROM schema_migrations ORDER BY version ASC'
    );
    const appliedByVersion = new Map(existing.rows.map((r) => [r.version, r]));

    const applied = [];
    for (const m of migrations) {
      const prior = appliedByVersion.get(m.version);
      if (prior) {
        if (prior.checksum !== m.checksum) {
          throw new Error(
            `Migration checksum mismatch for ${m.name} (version ${m.version}): expected ${prior.checksum}, got ${m.checksum}`
          );
        }
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [m.version, m.name, m.checksum]
        );
        await client.query('COMMIT');
        applied.push(m.name);
        if (logger) {
          logger.info('Applied database migration', { version: m.version, name: m.name });
        }
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    const latestVersion = migrations.length ? migrations[migrations.length - 1].version : 0;
    return { applied, latestVersion, totalMigrations: migrations.length };
  } finally {
    if (lockHeld) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]);
      } catch {
        // Ignore unlock errors on broken connection
      }
    }
    client.release();
  }
}

async function getMigrationStatus({ pool, migrationsDir = DEFAULT_MIGRATIONS_DIR }) {
  const migrations = loadMigrationFiles(migrationsDir);
  const expectedLatest = migrations.length ? migrations[migrations.length - 1].version : 0;
  const res = await pool.query(
    'SELECT COALESCE(MAX(version), 0)::int AS latest_version FROM schema_migrations'
  );
  const appliedLatest = res.rows[0]?.latest_version ?? 0;
  return {
    expectedLatest,
    appliedLatest,
    upToDate: appliedLatest >= expectedLatest && expectedLatest > 0,
  };
}

if (require.main === module) {
  const logger = createLogger();
  const pool = createPool({ logger });
  runMigrations({ pool, logger })
    .then((result) => {
      logger.info('Database migration check complete', result);
      return pool.end();
    })
    .catch(async (err) => {
      logger.error('Database migration failed', { err });
      await pool.end().catch(() => {});
      process.exit(1);
    });
}

module.exports = {
  ADVISORY_LOCK_KEY,
  loadMigrationFiles,
  runMigrations,
  getMigrationStatus,
};
