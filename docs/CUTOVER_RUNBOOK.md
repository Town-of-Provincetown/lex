# Lex Production Cutover & Rollback Runbook

This runbook defines the pre-cutover checks, staging rehearsal, production cutover steps, Milestone 3 in-app publication & recovery procedures, live smoke verification, legacy link compatibility checks, and zero-data-loss rollback procedure (`#1`, `#8`, `#17`, `#19`, `#20`).

---

## 1. Pre-Cutover Checklist

Verify every item before promoting to `production`:

1. **CI Green:** Latest commit passed `.github/workflows/ci.yml` (`reader-and-server-tests`: `build:reader`, `test:reader` all 6 suites + `publish.cjs --verify`, `db:migrate`, `db:seed`, `npm test`, `npm run test:e2e`, and `verify-backup-restore.sh`) and `.github/workflows/alpha.yml` (on `design/structure-mode`), and `tests/smoke/m3-workflow-parity.test.js` confirms `.github/workflows/editorial.yml` is retired (`permissions: contents: read`, no `alpha.yml` `workflow_call`).
2. **Railway Provisioning & Isolation (`docs/OPERATIONS.md`):**
   - `staging`: `lex-staging` + `Postgres-staging` healthy.
   - `production`: `lex` (`9b093310-f7cf-41f2-93d3-e650209e85d5`) + `Postgres` + `lex-volume` mounted at `/data`.
3. **Secrets Rotated & Release Channel Configured:**
   - Unused `LEX_SIGN_KEY` and `LEX_BOOTSTRAP_HASH` rotated on `production` and distinct from `staging`.
   - `LEX_ORIGIN=https://lex-production-c2d88c83.up.railway.app`, `NODE_ENV=production`, `PORT=3000`, `LEX_BACKUP_SCHEDULER=1`, `BACKUP_DIR=/data/backups` verified in Railway `production` variables (never logged).
   - Release channel variables: configure `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_INSTALLATION_ID`, and `GITHUB_REPO=Town-of-Provincetown/lex` for direct GitHub pushes, or `LEX_PUBLISH_GIT_DIR=/data/git/lex.git` on `lex-volume` for autonomous local bare-Git persistence. If unconfigured, `GET /api/publications/capabilities` returns `{ configured: false, mode: "disabled" }` cleanly.
4. **Backup & Restore Verified:**
   - If `production` already has data, capture a pre-cutover backup with `./scripts/backup-db.sh` and verify it via `./scripts/verify-backup-restore.sh` (`MIG_VER >= 3`, `collectionsSeeded === 4` across `source_editions` and `public_editions`, zero orphans).
   - Confirm `.github/workflows/backup-verify.yml` passes on CI.
5. **Static Fallback Intact:**
   - Confirm `https://town-of-provincetown.github.io/lex/Lex.html` is live and serving the tested static reader.

---

## 2. Staging Rehearsal (`https://lex-staging-staging.up.railway.app`)

Execute on `staging` prior to production cutover:

1. **Deploy & Readiness:**
   ```bash
   railway up --ci --service lex-staging --environment staging
   curl -fsS https://lex-staging-staging.up.railway.app/healthz
   curl -fsS https://lex-staging-staging.up.railway.app/readyz
   ```
   Confirm `/readyz` returns `{"ok":true,"status":"ready","migrationVersion":3,"sourceEditions":4,"collectionsSeeded":4}` (with `sourceEditions >= 4` once `#20` enacted editions are published).
2. **Legacy Deep Links & Anonymous Reading (Fresh Incognito Browser):**
   - `/` and `/Lex.html` load cleanly without sign-in.
   - Verify legacy hash routes resolve identically:
     - `#code/2026-10-05/g/4-2-1`
     - `#code/2026-11-09/p/4-10-3`
     - `#match/Ryder%20Street` / `#search/...`
     - `#structure`, `#structure/g/4-2-1`
     - `#review`
     - `#lab`
     - `#section1` .. `#section4`
3. **Multi-User & Recovery Rehearsal (Test Accounts):**
   - Sign in as Admin -> invite Staff Editor -> accept setup link (`/#setup/<token>`) in a separate browser context (no GitHub account).
   - Editor creates/edits a Structure draft, confirms `Saved · rev N`, reloads and opens in a second browser to verify cross-device resume (`#drafts`).
   - Test simultaneous conflict (`409` panel), legacy draft export (`#export-drafts`) and import (`#import`), and sign-out cleanup.
4. **Backup & Isolated Restore Rehearsal:**
   - Run `scripts/backup-db.sh` and `scripts/verify-backup-restore.sh` against `staging` (writing to `/tmp/backups`), confirming `documents`, `document_revisions`, and `workspace_memberships` integrity checks pass.

---

## 3. Production Cutover Steps

1. **Promote Verified Code to `main`:**
   - Fast-forward or merge verified changes into `main` and push `main` to `origin`.
   - Confirm `.github/workflows/editorial.yml` is retired (`permissions: contents: read` only, no `alpha.yml` `workflow_call`) — manual JSON batch dispatch is permanently replaced by in-app Lex `#publish`.
2. **Deploy Production Container:**
   - `.github/workflows/ci.yml` (`deploy-production`) runs automatically after `reader-and-server-tests` passes on `main`, executing:
     ```bash
     railway up --ci --service lex --environment production
     ```
   - Alternatively, for operator-supervised cutover with `RAILWAY_TOKEN` configured:
     ```bash
     railway up --ci --service lex --environment production
     ```
3. **Verify Startup, Orphan Recovery & Readiness:**
   - Container entrypoint runs `node server/db/migrate.js && node server/seed/seed.js && exec node server/index.js`.
   - On startup, `server/index.js` executes `recoverOrphanedJobs`, `ensureEffectiveEditionsActivated`, and `syncPublicReaderOnBoot` before accepting HTTP traffic.
   - Confirm `https://lex-production-c2d88c83.up.railway.app/readyz` returns `200 OK` with `migrationVersion >= 3`, `collectionsSeeded === 4`, and `sourceEditions >= 4`.
4. **Verify Static Public Fallback Remains Independent:**
   - Confirm `https://town-of-provincetown.github.io/lex/Lex.html` still returns `200 OK` and continues serving public read-only traffic without error.

---

## 4. Production Live Smoke Verification

**Strict Isolation Rule:** Live production smoke tests must remain **read-only / non-mutating** and never publish test drafts, private review/certification notes, or M2 POST 555 CMR 3.00 baselines, amendment drafts, or DOCX exports into `jurisdictions/provincetown/`, `gh-pages`, or live production editions:

1. **Health, Capabilities & Headers:**
   - `GET https://lex-production-c2d88c83.up.railway.app/healthz` -> `200 OK`
   - `GET https://lex-production-c2d88c83.up.railway.app/readyz` -> `200 OK` (`collectionsSeeded: 4`, `migrationVersion >= 3`)
   - `GET https://lex-production-c2d88c83.up.railway.app/api/auth/session` -> `Cache-Control: no-store, private`, `Vary: Cookie`, `{ authenticated: false }`
   - `GET https://lex-production-c2d88c83.up.railway.app/api/public/history` -> `200 OK`, `Cache-Control: public, max-age=30, must-revalidate`, zero private `decisionNote`/`certificationNote`/M2 draft titles/emails.
   - When signed in as staff, `GET /api/publications/capabilities` returns `{ configured, mode, reason }` without leaking secret names.
2. **Anonymous Reader & Legacy Links:**
   - Open `https://lex-production-c2d88c83.up.railway.app/` and `/Lex.html` in a fresh anonymous browser.
   - Verify search, `#code/2026-10-05/g/4-2-1`, `#read/...`, `#structure`, `#review`, `#lab`, `#section1..4`, zero `<select>` in `#library`, and zero `#prepare` / `.handoff` / `#copyBatch` / `Open GitHub` strings.
3. **Read-Only Staff & Release Verification (Non-Mutating on Production):**
   - Confirm unauthenticated requests to `/api/documents`, `/api/submissions`, `/api/publications`, `/api/enacted-amendments`, `/api/baselines`, and `/api/amendments` return `401`.
   - Perform full multi-user publish, reversal, `committed_unverified` retry, and enacted-amendment lifecycle mutations only in local/CI ephemeral tests (`npm test`, `npm run test:e2e`) or isolated staging—never mutate live production code editions during smoke verification.
4. **Initial Production Backup Check:**
   - Run `railway run --service lex --environment production -- node scripts/backup-scheduler.js --run-once` (or `scripts/backup-db.sh`) and confirm `/data/backups/lex-*.dump` + `.sha256` are created with `backup_completed` logged and zero credential leakage.
5. **Record Release Evidence:**
   - Capture commit SHA, Railway deployment ID, `/readyz` response, E2E/CI run URL, and backup verification output in the release closure note.

---

## 5. Rollback & Publication Recovery Procedure (Zero Data Loss)

### Scenario A: Interrupted Publication or Post-Commit Verification Failure
1. If a server restart interrupted an active publication, `recoverOrphanedJobs` automatically transitions `queued`/`committed`/`deploying` jobs to `failed` with `error_code = 'SERVER_RESTARTED'`, preserving `committed_unverified` and `result_git_commit`.
2. If fresh-reader verification failed after commit (`committed_unverified = true`), `buildAndSwapReader` automatically restores the previous verified `index.html` and `Lex.html` so public reading remains uninterrupted.
3. Retry via `#publish` (**Retry publication**) or `POST /api/publications/:jobId/retry`: Lex skips re-committing when `committed_unverified && result_git_commit` is set, rebuilds/verifies the reader, and finalizes DB projections without creating a second Git commit or duplicate `editorial_events`.
4. To roll back a verified Structure change cleanly with audit history intact, use **Propose reversal** in the History panel (`POST /api/submissions/reverse`), review/approve, and publish through `#publish` (never force-push or rewrite Git history).

### Scenario B: Application Regression After Cutover (Standard Rollback)
Because Lex database migrations are forward-only and backward-compatible, **do not drop or wipe PostgreSQL** during an application rollback:

1. **Preserve New Database Writes:** Leave `Postgres` running untouched; all newly created accounts, drafts, revisions, submissions, publication jobs, and audit events remain safely persisted.
2. **Capture Safety Snapshot (Recommended):**
   ```bash
   railway run --service lex --environment production -- ./scripts/backup-db.sh
   ```
3. **Rollback Container Deployment:**
   - In Railway (`lex` production service -> **Deployments**), click **Redeploy** on the previous healthy deployment (or revert the regression commit on `main` and push to trigger CI `deploy-production`).
4. **Verify Health & Reader Sync:**
   - Probe `https://lex-production-c2d88c83.up.railway.app/readyz` -> `200 OK`.
   - `syncPublicReaderOnBoot` automatically reconciles `index.html` and `Lex.html` with PostgreSQL `public_editions` / `published_head_sha` on startup.
5. **Public Reader Continuity:**
   - Throughout any Railway rollback or maintenance window, `https://town-of-provincetown.github.io/lex/Lex.html` on `gh-pages` continues serving the static public code reader uninterrupted.

### Scenario C: Database Corruption Emergency Restore
Only execute a database restore if destructive data corruption occurred (this rolls back DB state to the chosen dump timestamp):

1. Capture an immediate forensic backup of current DB state to `/data/backups/pre-restore-*.dump` before restoring.
2. First verify the target backup dump against an isolated temporary database:
   ```bash
   ./scripts/verify-backup-restore.sh /data/backups/lex-<timestamp>.dump "$PRODUCTION_DATABASE_URL"
   ```
3. Temporarily scale down or pause writes to `lex`, then restore:
   ```bash
   ./scripts/restore-db.sh /data/backups/lex-<timestamp>.dump "$PRODUCTION_DATABASE_URL"
   ```
4. Restart `lex` service and confirm `GET /readyz` returns `200 OK`.
