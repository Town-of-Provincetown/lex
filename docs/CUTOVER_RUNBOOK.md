# Lex Production Cutover & Rollback Runbook

This runbook defines the pre-cutover checks, staging rehearsal, production cutover steps, live smoke verification, legacy link compatibility checks, and zero-data-loss rollback procedure for Milestone 1 (`#1`, `#8`).

---

## 1. Pre-Cutover Checklist

Verify every item before promoting to `production`:

1. **CI Green:** Latest commit on `design/structure-mode` passed `.github/workflows/ci.yml` (`reader-and-server-tests`: `build:reader`, `test:reader` all 6 suites + `publish.cjs --verify`, `db:migrate`, `db:seed`, `npm test`, `npm run test:e2e`, and `verify-backup-restore.sh`) and `.github/workflows/alpha.yml`.
2. **Railway Provisioning & Isolation (`docs/OPERATIONS.md`):**
   - `staging`: `lex-staging` + `Postgres-staging` healthy.
   - `production`: `lex` (`9b093310-f7cf-41f2-93d3-e650209e85d5`) + `Postgres` + `lex-volume` mounted at `/data`.
3. **Secrets Rotated:**
   - Unused `LEX_SIGN_KEY` and `LEX_BOOTSTRAP_HASH` rotated on `production` and distinct from `staging`.
   - `LEX_ORIGIN=https://lex-production-c2d88c83.up.railway.app`, `NODE_ENV=production`, `PORT=3000`, `LEX_BACKUP_SCHEDULER=1`, `BACKUP_DIR=/data/backups` verified in Railway `production` variables (never logged).
4. **Backup & Restore Verified:**
   - If `production` already has data, capture a pre-cutover backup with `./scripts/backup-db.sh` and verify it via `./scripts/verify-backup-restore.sh`.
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
   Confirm `/readyz` returns `{"ok":true,"status":"ready","migrationVersion":1,"sourceEditions":4}`.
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
   - Fast-forward or merge verified `design/structure-mode` into `main` and push `main` to `origin`.
   - Do **not** remove `.github/workflows/editorial.yml` on `main` (it remains active until `#19` retires the manual GitHub approval route).
2. **Deploy Production Container:**
   - `.github/workflows/ci.yml` (`deploy-production`) runs automatically after `reader-and-server-tests` passes on `main`, executing:
     ```bash
     railway up --ci --service lex --environment production
     ```
   - Alternatively, for operator-supervised cutover with `RAILWAY_TOKEN` configured:
     ```bash
     railway up --ci --service lex --environment production
     ```
3. **Verify Startup & Readiness:**
   - Container entrypoint runs `node server/db/migrate.js && node server/seed/seed.js && exec node server/index.js`.
   - Confirm `https://lex-production-c2d88c83.up.railway.app/readyz` returns `200 OK` with `migrationVersion >= 1` and `sourceEditions === 4`.
4. **Verify Static Public Fallback Remains Independent:**
   - Confirm `https://town-of-provincetown.github.io/lex/Lex.html` still returns `200 OK` and continues serving public read-only traffic without error.

---

## 4. Production Live Smoke Verification

Use dedicated **test data only** (avoid embedding private test drafts in public `jurisdictions/provincetown/` or `gh-pages`):

1. **Health & Headers:**
   - `GET https://lex-production-c2d88c83.up.railway.app/healthz` -> `200 OK`
   - `GET https://lex-production-c2d88c83.up.railway.app/readyz` -> `200 OK`
   - `GET https://lex-production-c2d88c83.up.railway.app/api/auth/session` -> `Cache-Control: no-store, private`, `Vary: Cookie`, `{ authenticated: false }`
2. **Anonymous Reader & Legacy Links:**
   - Open `https://lex-production-c2d88c83.up.railway.app/` and `/Lex.html` in a fresh anonymous browser.
   - Verify search, `#code/2026-10-05/g/4-2-1`, `#structure`, `#review`, `#lab`, and `#section1..4`.
3. **Sign-In, Save, Resume & Sign-Out:**
   - Sign in at `#account` with the rotated bootstrap admin / test staff account.
   - Create a temporary personal draft in `#drafts`, make a grouping edit in `#structure`, wait for `Saved · rev 1`.
   - Open a second browser/incognito context, sign in, open `#drafts`, verify the draft loads with `rev 1` and restores reading preferences.
   - Sign out and confirm private draft state clears back to public reading view.
4. **Initial Production Backup Check:**
   - Run `railway run --service lex --environment production -- node scripts/backup-scheduler.js --run-once` (or `scripts/backup-db.sh`) and confirm `/data/backups/lex-*.dump` + `.sha256` are created with `backup_completed` logged and zero credential leakage.
5. **Record Release Evidence:**
   - Capture commit SHA, Railway deployment ID, `/readyz` response, E2E/CI run URL, and backup verification output in the Milestone 1 closure note / issue `#8` before closing M1.

---

## 5. Rollback Procedure (Zero Data Loss)

### Scenario A: Application Regression After Cutover (Standard Rollback)
Because Lex database migrations are forward-only and backward-compatible, **do not drop or wipe PostgreSQL** during an application rollback:

1. **Preserve New Database Writes:** Leave `Postgres` running untouched; all newly created accounts, drafts, revisions, and audit events remain safely persisted.
2. **Capture Safety Snapshot (Recommended):**
   ```bash
   railway run --service lex --environment production -- ./scripts/backup-db.sh
   ```
3. **Rollback Container Deployment:**
   - In Railway (`lex` production service -> **Deployments**), click **Redeploy** on the previous healthy deployment (or revert the regression commit on `main` and push to trigger CI `deploy-production`).
4. **Verify Health:**
   - Probe `https://lex-production-c2d88c83.up.railway.app/readyz` -> `200 OK`.
   - Confirm staff can still sign in and read/resume drafts created before rollback.
5. **Public Reader Continuity:**
   - Throughout any Railway rollback or maintenance window, `https://town-of-provincetown.github.io/lex/Lex.html` on `gh-pages` continues serving the static public code reader uninterrupted.

### Scenario B: Database Corruption Emergency Restore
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
