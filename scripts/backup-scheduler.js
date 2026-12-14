#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const { createLogger } = require('../server/lib/logger');

const DEFAULT_SCRIPT_PATH = path.resolve(__dirname, 'backup-db.sh');

function readBackupEnv(env = process.env) {
  return {
    databaseUrl: env.DATABASE_URL || '',
    backupDir: env.BACKUP_DIR || '/data/backups',
  };
}

function next0300UtcDelayMs(now = new Date()) {
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 3, 0, 0, 0)
  );
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return {
    delayMs: Math.max(1000, next.getTime() - now.getTime()),
    nextRunAt: next.toISOString(),
  };
}

function runBackupOnce({
  databaseUrl,
  backupDir,
  logger = createLogger(),
  scriptPath = DEFAULT_SCRIPT_PATH,
} = {}) {
  return new Promise((resolve) => {
    if (!databaseUrl) {
      const errResult = { ok: false, event: 'backup_failed', error: 'DATABASE_URL is not configured' };
      logger.error('Database backup skipped: missing DATABASE_URL', errResult);
      resolve(errResult);
      return;
    }

    const child = spawn(scriptPath, [], {
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        BACKUP_DIR: backupDir || '/data/backups',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      const failure = {
        ok: false,
        event: 'backup_failed',
        error: err.message || 'Failed to spawn backup script',
      };
      logger.error('Database backup execution error', failure);
      resolve(failure);
    });

    child.on('close', (code) => {
      const outLine = stdout.trim().split('\n').filter(Boolean).pop() || '';
      const errLine = stderr.trim().split('\n').filter(Boolean).pop() || '';

      if (code === 0) {
        let parsed = null;
        try {
          parsed = outLine ? JSON.parse(outLine) : null;
        } catch {
          parsed = null;
        }
        const summary = {
          event: 'backup_completed',
          file: parsed?.file || null,
          bytes: typeof parsed?.bytes === 'number' ? parsed.bytes : null,
          sha256: parsed?.sha256 || null,
          weeklyCopied: Boolean(parsed?.weeklyCopied),
          dailyPruned: typeof parsed?.dailyPruned === 'number' ? parsed.dailyPruned : 0,
          weeklyPruned: typeof parsed?.weeklyPruned === 'number' ? parsed.weeklyPruned : 0,
        };
        logger.info('Database backup completed', summary);
        resolve({ ok: true, ...summary });
        return;
      }

      let parsedErr = null;
      try {
        parsedErr = errLine ? JSON.parse(errLine) : null;
      } catch {
        parsedErr = null;
      }
      const failure = {
        ok: false,
        event: 'backup_failed',
        exitCode: code,
        error: parsedErr?.error || errLine || 'Backup script exited with non-zero status',
      };
      logger.error('Database backup failed', failure);
      resolve(failure);
    });
  });
}

function startBackupScheduler({ config = readBackupEnv(), logger = createLogger(), scriptPath = DEFAULT_SCRIPT_PATH } = {}) {
  let timer = null;
  let stopped = false;

  function scheduleNext() {
    if (stopped) return null;
    const { delayMs, nextRunAt } = next0300UtcDelayMs();
    logger.info('Scheduled next daily database backup', {
      event: 'backup_scheduled',
      nextRunAt,
      backupDir: config.backupDir,
    });
    timer = setTimeout(async () => {
      if (stopped) return;
      await runBackupOnce({
        databaseUrl: config.databaseUrl,
        backupDir: config.backupDir,
        logger,
        scriptPath,
      });
      scheduleNext();
    }, delayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    return nextRunAt;
  }

  const nextRunAt = scheduleNext();

  return {
    nextRunAt,
    runBackup: () =>
      runBackupOnce({
        databaseUrl: config.databaseUrl,
        backupDir: config.backupDir,
        logger,
        scriptPath,
      }),
    stop: () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const config = readBackupEnv();
  const logger = createLogger();

  if (args.has('--run-once')) {
    runBackupOnce({
      databaseUrl: config.databaseUrl,
      backupDir: config.backupDir,
      logger,
    }).then((res) => {
      process.exit(res.ok ? 0 : 1);
    });
  } else {
    const scheduler = startBackupScheduler({ config, logger });
    const shutdown = (signal) => {
      logger.info('Stopping backup scheduler', { signal });
      scheduler.stop();
      process.exit(0);
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
  }
}

module.exports = {
  next0300UtcDelayMs,
  runBackupOnce,
  startBackupScheduler,
};
