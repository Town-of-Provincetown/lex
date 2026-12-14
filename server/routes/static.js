'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const SAFE_FIGURE_RE = /^[a-z0-9_-]+\.webp$/i;

function createStaticRouter({ config }) {
  const router = express.Router();
  const prototypeDir = path.resolve(config.prototypeDir);
  const figuresDir = path.resolve(prototypeDir, 'figures');

  function sendHtml(filename, req, res, next) {
    const filePath = path.join(prototypeDir, filename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).type('text/plain').send('Reader artifact not built');
    }
    res.set('Cache-Control', 'public, max-age=60, must-revalidate');
    return res.sendFile(filePath, { dotfiles: 'deny' }, (err) => {
      if (err && !res.headersSent) next(err);
    });
  }

  router.get('/', (req, res, next) => sendHtml('index.html', req, res, next));
  router.get('/Lex.html', (req, res, next) => sendHtml('Lex.html', req, res, next));

  router.get('/figures/:file', (req, res) => {
    const file = req.params.file || '';
    if (!SAFE_FIGURE_RE.test(file)) {
      return res.status(400).json({ error: 'Invalid figure filename' });
    }
    const resolved = path.resolve(figuresDir, file);
    if (!resolved.startsWith(figuresDir + path.sep)) {
      return res.status(400).json({ error: 'Invalid figure path' });
    }
    if (!fs.existsSync(resolved)) {
      return res.status(404).json({ error: 'Figure not found' });
    }
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    return res.sendFile(resolved, { dotfiles: 'deny' });
  });

  return router;
}

module.exports = {
  SAFE_FIGURE_RE,
  createStaticRouter,
};
