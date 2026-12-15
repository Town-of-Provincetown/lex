'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { getMigrationStatus } = require('../db/migrate');

function createHealthRouter({ pool, config, logger }) {
  const router = express.Router();

  router.get('/healthz', (_req, res) => {
    res.set('Cache-Control', 'no-store, private');
    res.status(200).json({ ok: true, status: 'alive' });
  });

  router.get('/readyz', async (_req, res) => {
    res.set('Cache-Control', 'no-store, private');
    try {
      const indexHtml = path.join(config.prototypeDir, 'index.html');
      const lexHtml = path.join(config.prototypeDir, 'Lex.html');
      if (!fs.existsSync(indexHtml) || !fs.existsSync(lexHtml)) {
        return res.status(503).json({
          ok: false,
          status: 'not_ready',
          reason: 'Reader build artifacts missing',
        });
      }

      if (!pool) {
        return res.status(503).json({
          ok: false,
          status: 'not_ready',
          reason: 'Database unavailable',
        });
      }

      await pool.query('SELECT 1');
      const migration = await getMigrationStatus({ pool });
      if (!migration.upToDate) {
        return res.status(503).json({
          ok: false,
          status: 'not_ready',
          reason: 'Pending database migrations',
        });
      }

      const editions = await pool.query(
        'SELECT COUNT(DISTINCT collection_code)::int AS collections, COUNT(*)::int AS editions FROM source_editions'
      );
      const collectionCount = editions.rows[0]?.collections ?? 0;
      const editionCount = editions.rows[0]?.editions ?? 0;
      if (collectionCount !== 4) {
        return res.status(503).json({
          ok: false,
          status: 'not_ready',
          reason: 'Source editions not seeded',
        });
      }

      return res.status(200).json({
        ok: true,
        status: 'ready',
        revision: fs.existsSync(path.join(__dirname, '../release.txt'))
          ? fs.readFileSync(path.join(__dirname, '../release.txt'), 'utf8').trim()
          : null,
        migrationVersion: migration.appliedLatest,
        sourceEditions: editionCount,
        collectionsSeeded: collectionCount,
      });
    } catch (err) {
      if (logger) {
        logger.error('Readiness check failed', { err });
      }
      return res.status(503).json({
        ok: false,
        status: 'not_ready',
        reason: 'Readiness check failed',
      });
    }
  });

  return router;
}

module.exports = {
  createHealthRouter,
};
