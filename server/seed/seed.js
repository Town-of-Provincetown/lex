'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sha256 } = require('../lib/crypto');
const { createPool, withTransaction } = require('../db/pool');
const { createLogger } = require('../lib/logger');
const { loadConfig } = require('../config');
const { codes, collectionMeta } = require('./topics');
const { loadAndExtract } = require('./extract-streams');
const gitArchiveService = require('../services/git-archive-service');

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function resolveGitCommit(rootDir, filePath) {
  try {
    return execFileSync(
      'git',
      ['log', '-1', '--format=%H', '--diff-filter=A', '--', filePath],
      { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
  } catch {
    return '';
  }
}

function loadManifests(rootDir) {
  const townDir = path.join(rootDir, 'jurisdictions', 'provincetown');
  const manifests = {};
  for (const c of codes) {
    const meta = collectionMeta[c];
    const folderPath = path.join(townDir, meta.folder);
    const manifestPath = path.join(folderPath, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Missing manifest.json for ${c} at ${manifestPath}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.schema !== 1 || manifest.collection !== c) {
      throw new Error(`Invalid manifest for collection ${c} at ${manifestPath}`);
    }

    const historyDir = path.join(folderPath, 'history');
    const historyFiles = new Map();
    if (fs.existsSync(historyDir)) {
      for (const name of fs.readdirSync(historyDir)) {
        if (name.endsWith('.json')) {
          historyFiles.set(name.slice(0, -5), path.join(historyDir, name));
        }
      }
    }

    const history = [];
    let head = manifest.head;
    while (head !== null) {
      const file = historyFiles.get(head);
      if (!file) {
        throw new Error(`Missing history event ${head} in ${historyDir}`);
      }
      historyFiles.delete(head);
      const raw = fs.readFileSync(file);
      if (sha256(raw) !== head) {
        throw new Error(`Edited history event ${head} in ${file}`);
      }
      const event = JSON.parse(raw.toString('utf8'));
      const commit = resolveGitCommit(rootDir, file);
      history.push({ ...event, revision: head, commit: commit || null });
      head = event.base;
    }
    if (historyFiles.size > 0) {
      throw new Error(`Detached history files in ${historyDir}`);
    }

    manifests[c] = {
      manifest,
      folder: meta.folder,
      title: meta.title,
      history: history.reverse(),
    };
  }
  return manifests;
}

async function seedBootstrapAdmin(client, config, logger) {
  if (!config.bootstrapEmail || !config.bootstrapHash) {
    return { created: false };
  }
  const existingAdmin = await client.query(
    'SELECT id FROM users WHERE is_platform_admin = true LIMIT 1'
  );
  if (existingAdmin.rowCount > 0) {
    return { created: false };
  }

  const userRes = await client.query(
    `INSERT INTO users (email, display_name, password_hash, is_platform_admin, status)
     VALUES ($1, $2, $3, true, 'active')
     ON CONFLICT ((lower(email))) DO NOTHING
     RETURNING id, email, display_name`,
    [config.bootstrapEmail, 'Platform Administrator', config.bootstrapHash]
  );

  if (userRes.rowCount === 0) {
    return { created: false };
  }

  const admin = userRes.rows[0];
  await client.query(
    `INSERT INTO auth_identities (user_id, provider, provider_subject, verified_email)
     VALUES ($1, 'local', $2, $3)
     ON CONFLICT (provider, provider_subject) DO NOTHING`,
    [admin.id, admin.id, admin.email]
  );

  const slug = `personal-${admin.id.slice(0, 8)}`;
  const wsRes = await client.query(
    `INSERT INTO workspaces (slug, name, kind, owner_user_id)
     VALUES ($1, $2, 'personal', $3)
     RETURNING id`,
    [slug, `${admin.display_name} Personal`, admin.id]
  );
  await client.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role)
     VALUES ($1, $2, 'owner')
     ON CONFLICT (workspace_id, user_id) DO NOTHING`,
    [wsRes.rows[0].id, admin.id]
  );

  if (logger) {
    logger.info('Seeded bootstrap platform admin', { userId: admin.id });
  }
  return { created: true, userId: admin.id };
}

async function seedDatabase({
  pool,
  rootDir = path.resolve(__dirname, '../..'),
  config = loadConfig(),
  logger,
} = {}) {
  const { collections, filenames } = loadAndExtract({ rootDir });
  const manifests = loadManifests(rootDir);

  for (const c of codes) {
    const extracted = collections[c];
    const { manifest } = manifests[c];
    if (extracted.edition !== manifest.edition) {
      throw new Error(
        `Edition mismatch for ${c}: extracted ${extracted.edition} vs manifest ${manifest.edition}`
      );
    }
    if (extracted.checksum !== manifest.checksum) {
      throw new Error(
        `Checksum mismatch for ${c}: extracted ${extracted.checksum} vs manifest ${manifest.checksum}`
      );
    }
    if (!arraysEqual(extracted.ids, manifest.ids)) {
      throw new Error(`Block ID sequence mismatch for ${c}`);
    }
    if (JSON.stringify(extracted.aliases) !== JSON.stringify(manifest.aliases)) {
      throw new Error(`Aliases mismatch for ${c}`);
    }
    if (extracted.fingerprint !== manifest.fingerprint) {
      throw new Error(
        `Fingerprint mismatch for ${c}: extracted ${extracted.fingerprint} vs manifest ${manifest.fingerprint}`
      );
    }
  }

  return withTransaction(pool, async (client) => {
    const summary = { sourceEditions: 0, provisionsInserted: 0, historyEventsInserted: 0 };

    for (const c of codes) {
      const extracted = collections[c];
      const { manifest, folder, title, history } = manifests[c];
      const sourceEditionId = `${c}:${extracted.edition}`;

      const existingEdition = await client.query(
        'SELECT id, pdf_sha256, fingerprint, published_head_sha FROM source_editions WHERE id = $1',
        [sourceEditionId]
      );

      if (existingEdition.rowCount === 0) {
        await client.query(
          `INSERT INTO source_editions (
             id, collection_code, folder, title, edition_date, pdf_filename,
             pdf_sha256, fingerprint, aliases, published_head_sha, is_current_public
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, true)`,
          [
            sourceEditionId,
            c,
            folder,
            title,
            extracted.edition,
            filenames[c],
            extracted.checksum,
            extracted.fingerprint,
            JSON.stringify(extracted.aliases),
            manifest.head,
          ]
        );
      } else {
        const row = existingEdition.rows[0];
        if (row.pdf_sha256 !== extracted.checksum || row.fingerprint !== extracted.fingerprint) {
          throw new Error(
            `Existing source_edition ${sourceEditionId} integrity mismatch`
          );
        }
        if (row.published_head_sha !== manifest.head) {
          await client.query(
            'UPDATE source_editions SET published_head_sha = $2 WHERE id = $1',
            [sourceEditionId, manifest.head]
          );
        }
      }
      summary.sourceEditions += 1;

      const existingProv = await client.query(
        'SELECT count(*)::int AS cnt FROM provisions WHERE source_edition_id = $1',
        [sourceEditionId]
      );
      const existingCount = existingProv.rows[0].cnt;

      if (existingCount > 0 && existingCount !== extracted.stream.length) {
        throw new Error(
          `Provision count mismatch for ${sourceEditionId}: DB has ${existingCount}, expected ${extracted.stream.length}`
        );
      }

      if (existingCount === 0) {
        const batchSize = 250;
        for (let offset = 0; offset < extracted.stream.length; offset += batchSize) {
          const end = Math.min(offset + batchSize, extracted.stream.length);
          const values = [];
          const placeholders = [];
          let paramIdx = 1;
          for (let idx = offset; idx < end; idx += 1) {
            const b = extracted.stream[idx];
            const tuple = extracted.rows[idx];
            placeholders.push(
              `($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}::jsonb)`
            );
            values.push(
              sourceEditionId,
              c,
              b.id,
              b.num || null,
              b.owner ?? null,
              b.kind || '',
              b.n,
              idx,
              b.text,
              sha256(b.text),
              JSON.stringify(tuple)
            );
          }
          const ins = await client.query(
            `INSERT INTO provisions (
               source_edition_id, collection_code, block_id, provision_num, owner_num,
               kind, page_num, stream_index, text_content, text_sha256, original_tuple_json
             ) VALUES ${placeholders.join(', ')}
             ON CONFLICT (source_edition_id, block_id) DO NOTHING`,
            values
          );
          summary.provisionsInserted += ins.rowCount;
        }
      } else {
        await client.query(
          `UPDATE provisions
           SET text_sha256 = encode(digest(text_content, 'sha256'), 'hex')
           WHERE source_edition_id = $1 AND text_sha256 IS NULL`,
          [sourceEditionId]
        );
      }

      for (const event of history) {
        const metadata = {
          base: event.base ?? null,
          approval: event.approval || 'approved',
          note: event.note || '',
          run: event.run || null,
          remove: event.remove || [],
          add: event.add || [],
          restore: event.restore ?? null,
        };
        const createdAt = event.time ? new Date(event.time) : new Date();
        const insEv = await client.query(
          `INSERT INTO editorial_events (
             event_category, source_edition_id, actor_label, action,
             target_type, target_id, metadata, revision_sha, git_commit, created_at
           ) VALUES ('published_editorial', $1, $2, 'published_revision', 'source_edition', $1, $3::jsonb, $4, $5, $6)
           ON CONFLICT (source_edition_id, revision_sha)
             WHERE event_category = 'published_editorial' AND revision_sha IS NOT NULL
             DO NOTHING`,
          [
            sourceEditionId,
            event.actor || 'published',
            JSON.stringify(metadata),
            event.revision,
            event.commit,
            createdAt,
          ]
        );
        summary.historyEventsInserted += insEv.rowCount;
      }
    }

    const pubSummary = await gitArchiveService.reconcileDbFromArchive(client, {
      rootDir,
      collections,
      manifests,
    });
    summary.publicEditionsReconciled = pubSummary.publicEditionsReconciled;
    summary.publicProvisionVersionsInserted = pubSummary.publicProvisionVersionsInserted;

    const adminResult = await seedBootstrapAdmin(client, config, logger);
    summary.bootstrapAdminCreated = adminResult.created;

    if (logger) {
      logger.info('Database seed complete', summary);
    }
    return summary;
  });
}

if (require.main === module) {
  const logger = createLogger();
  const config = loadConfig();
  const pool = createPool({ databaseUrl: config.databaseUrl, pgSslMode: config.pgSslMode, logger });
  seedDatabase({ pool, rootDir: config.rootDir, config, logger })
    .then(() => pool.end())
    .catch(async (err) => {
      logger.error('Database seed failed', { err });
      await pool.end().catch(() => {});
      process.exit(1);
    });
}

module.exports = {
  loadManifests,
  seedDatabase,
};
