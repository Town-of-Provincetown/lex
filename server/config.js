'use strict';

const path = require('node:path');

const DEV_FALLBACK_SIGN_KEY = 'lex-dev-insecure-sign-key-change-in-production-32b';

function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';
  const isTest = nodeEnv === 'test';
  const portRaw = env.PORT !== undefined ? env.PORT : '3000';
  const port = Number(portRaw);

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${portRaw}`);
  }

  const originRaw = env.LEX_ORIGIN || (isProd ? '' : `http://localhost:${port || 3000}`);
  const origin = originRaw.replace(/\/+$/, '');

  if (isProd && !origin.startsWith('https://')) {
    throw new Error('LEX_ORIGIN must be set and start with https:// in production');
  }

  const signKey = env.LEX_SIGN_KEY || (isProd ? '' : DEV_FALLBACK_SIGN_KEY);
  if (isProd && Buffer.byteLength(signKey, 'utf8') < 32) {
    throw new Error('LEX_SIGN_KEY must be at least 32 bytes in production');
  }

  const mailerMode = env.LEX_MAILER_MODE || 'disabled';
  if (!['smtp', 'outbox', 'disabled'].includes(mailerMode)) {
    throw new Error(`Invalid LEX_MAILER_MODE: ${mailerMode}`);
  }

  const rootDir = path.resolve(__dirname, '..');

  return Object.freeze({
    nodeEnv,
    isProd,
    isTest,
    port,
    databaseUrl: env.DATABASE_URL || '',
    pgSslMode: env.PGSSLMODE || '',
    origin,
    secureCookie: origin.startsWith('https://'),
    signKey,
    bootstrapEmail: (env.LEX_BOOTSTRAP_EMAIL || '').trim(),
    bootstrapHash: (env.LEX_BOOTSTRAP_HASH || '').trim(),
    oidc: Object.freeze({
      issuer: (env.LEX_OIDC_ISSUER || '').trim(),
      clientId: (env.LEX_OIDC_CLIENT_ID || '').trim(),
      clientSecret: (env.LEX_OIDC_CLIENT_SECRET || '').trim(),
      redirectUri: (env.LEX_OIDC_REDIRECT_URI || '').trim(),
      enabled: Boolean(
        env.LEX_OIDC_ISSUER &&
          env.LEX_OIDC_CLIENT_ID &&
          env.LEX_OIDC_CLIENT_SECRET &&
          env.LEX_OIDC_REDIRECT_URI
      ),
    }),
    mailerMode,
    smtpUrl: env.SMTP_URL || '',
    mailFrom: env.LEX_MAIL_FROM || '',
    recoveryOutboxFile: env.LEX_RECOVERY_OUTBOX_FILE || '',
    backupDir: env.BACKUP_DIR || '/data/backups',
    autoMigrate: env.LEX_AUTO_MIGRATE !== '0',
    rootDir,
    prototypeDir: path.join(rootDir, 'prototype'),
    jurisdictionsDir: path.join(rootDir, 'jurisdictions', 'provincetown'),
  });
}

module.exports = {
  loadConfig,
};
