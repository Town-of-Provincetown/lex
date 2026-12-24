'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { loadConfig } = require('./config');
const { createLogger, isPgError } = require('./lib/logger');
const { attachSession, requireAuth, requireStructureStaff } = require('./middleware/auth');
const { createHealthRouter } = require('./routes/health');
const { createStaticRouter } = require('./routes/static');
const authRoutes = require('./routes/auth');
const workspacesRoutes = require('./routes/workspaces');
const adminRoutes = require('./routes/admin');
const documentsRoutes = require('./routes/documents');
const preferencesRoutes = require('./routes/preferences');
const importsRoutes = require('./routes/imports');
const baselinesRoutes = require('./routes/baselines');

const JSON_BODY_LIMIT_BYTES = 1048576; // 1 MB
const BASELINE_IMPORT_JSON_LIMIT = '22mb';

function parseCookies(header) {
  const cookies = Object.create(null);
  if (!header || typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function createErrorHandler(logger) {
  return (err, req, res, _next) => {
    if (res.headersSent) return;

    if (req.path.startsWith('/api')) {
      res.set('Cache-Control', 'no-store, private');
      res.set('Vary', 'Cookie');
    }

    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      return res.status(413).json({ error: 'Payload too large' });
    }

    if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }

    if (isPgError(err)) {
      logger.error('Database request error', { err, method: req.method, path: req.path });
      return res.status(500).json({ error: 'Database error' });
    }

    if (err && typeof err.status === 'number' && err.status >= 400 && err.status < 600) {
      if (err.status >= 500) {
        logger.error('Request error', { err, method: req.method, path: req.path });
      }
      return res.status(err.status).json({ error: err.message || 'Request failed' });
    }

    logger.error('Unhandled request error', { err, method: req.method, path: req.path });
    return res.status(500).json({ error: 'Internal server error' });
  };
}
function resolveRouter(mod, deps) {
  if (mod && typeof mod.createRouter === 'function') {
    return mod.createRouter(deps);
  }
  return mod;
}

function createApp({ pool, config = loadConfig(), logger = createLogger({ silent: config.isTest }) } = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.locals.pool = pool || null;
  app.locals.config = config;
  app.locals.logger = logger;

  app.use((req, res, next) => {
    const start = Date.now();
    req.cookies = parseCookies(req.headers.cookie);
    res.on('finish', () => {
      if (req.path === '/healthz') return;
      logger.info('http_request', {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Date.now() - start,
      });
    });
    next();
  });

  app.use(createHealthRouter({ pool, config, logger }));
  app.use(createStaticRouter({ config }));

  const api = express.Router();
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store, private');
    res.set('Vary', 'Cookie');
    next();
  });
  api.post('/baselines/import', express.json({ limit: BASELINE_IMPORT_JSON_LIMIT }));
  api.use(express.json({ limit: JSON_BODY_LIMIT_BYTES }));
  api.use(attachSession);

  // The public Pages builds never include the editor module.
  api.get('/structure.js', requireAuth, requireStructureStaff, (_req, res) => {
    res.set('Cross-Origin-Resource-Policy', 'same-origin');
    res.sendFile(path.resolve(__dirname, '../prototype/src/structure.js'), { cacheControl: false });
  });

  const deps = { pool, config, logger };

  function mountIfPresent(mountPath, relModulePath, fallbackMessage) {
    const absPath = path.join(__dirname, `${relModulePath}.js`);
    if (fs.existsSync(absPath)) {
      const mod = require(absPath);
      api.use(mountPath, resolveRouter(mod, deps));
    } else if (fallbackMessage) {
      api.use(mountPath, (_req, res) => {
        res.status(501).json({ error: fallbackMessage });
      });
    }
  }

  api.use('/auth', resolveRouter(authRoutes, deps));
  api.use('/workspaces', resolveRouter(workspacesRoutes, deps));

  const invitationsFallback = express.Router();
  invitationsFallback.use((_req, res) => {
    res.status(501).json({ error: 'Invitation routes not implemented' });
  });
  const invitationsRouter =
    typeof workspacesRoutes.createInvitationsRouter === 'function'
      ? workspacesRoutes.createInvitationsRouter(deps)
      : workspacesRoutes.invitationsRouter || invitationsFallback;
  api.use('/invitations', invitationsRouter);

  api.use('/admin', resolveRouter(adminRoutes, deps));
  api.use('/documents', resolveRouter(documentsRoutes, deps));
  api.use('/preferences', resolveRouter(preferencesRoutes, deps));
  api.use('/imports', resolveRouter(importsRoutes, deps));
  api.use('/baselines', resolveRouter(baselinesRoutes, deps));

  mountIfPresent('/amendments', './routes/amendments', 'Amendment routes not implemented');
  mountIfPresent('/amendments', './routes/reviews', null);
  mountIfPresent('/amendments', './routes/exports', null);
  mountIfPresent('/reviews', './routes/reviews', 'Review routes not implemented');
  mountIfPresent('/rule-lab', './routes/rule-lab', 'Rule Lab routes not implemented');
  mountIfPresent('/exports', './routes/exports', 'Export routes not implemented');
  mountIfPresent('/submissions', './routes/submissions', 'Submission routes not implemented');
  mountIfPresent('/publications', './routes/publications', 'Publication routes not implemented');
  mountIfPresent('/enacted-amendments', './routes/enacted-amendments', 'Enacted amendment routes not implemented');
  mountIfPresent('/public', './routes/public-history', 'Public history routes not implemented');
  mountIfPresent('/verification-flags', './routes/public-history', 'Verification flag routes not implemented');

  api.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use('/api', api);

  // Error handler (including body size, JSON syntax, and PG internal redaction)
  app.use(createErrorHandler(logger));

  return app;
}

module.exports = {
  JSON_BODY_LIMIT_BYTES,
  parseCookies,
  createErrorHandler,
  createApp,
};
