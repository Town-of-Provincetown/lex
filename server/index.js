'use strict';

const http = require('node:http');
const { loadConfig } = require('./config');
const { createLogger } = require('./lib/logger');
const { createPool } = require('./db/pool');
const { runMigrations } = require('./db/migrate');
const { seedDatabase } = require('./seed/seed');
const { createApp } = require('./app');
const { attachCollabServer } = require('./realtime/collab-ws');
const { startBackupScheduler } = require('../scripts/backup-scheduler');
const publicationService = require('./services/publication-service');

async function startServer() {
  const config = loadConfig();
  const logger = createLogger({ silent: config.isTest });
  const pool = createPool({
    databaseUrl: config.databaseUrl,
    pgSslMode: config.pgSslMode,
    logger,
  });

  if (config.autoMigrate) {
    await runMigrations({ pool, logger });
    await seedDatabase({ pool, rootDir: config.rootDir, config, logger });
  }

  await publicationService.recoverOrphanedJobs({ pool, logger });
  await publicationService.ensureEffectiveEditionsActivated({
    pool,
    config,
    logger,
    skipRebuild: true,
  });
  await publicationService.syncPublicReaderOnBoot({ pool, config, logger });

  const app = createApp({ pool, config, logger });
  const server = http.createServer(app);
  const collabHub = attachCollabServer(server, { pool, config, logger, app });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  logger.info('Lex server listening', {
    port: typeof address === 'object' && address ? address.port : config.port,
    nodeEnv: config.nodeEnv,
  });

  const backupScheduler =
    process.env.LEX_BACKUP_SCHEDULER === '1' && !config.isTest
      ? startBackupScheduler({ config, logger })
      : null;

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down Lex server', { signal });
    if (backupScheduler) {
      backupScheduler.stop();
    }
    await collabHub.close().catch(() => {});
    await new Promise((resolve) => server.close(() => resolve()));
    await pool.end().catch(() => {});
    process.exit(0);
  }

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  return { server, pool, app, config, logger, backupScheduler, collabHub };
}

if (require.main === module) {
  startServer().catch((err) => {
    const logger = createLogger();
    logger.error('Failed to start Lex server', { err });
    process.exit(1);
  });
}

module.exports = {
  startServer,
};
