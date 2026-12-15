# Lex Operations Guide

This guide covers development, staging and production for Provincetown Lex (`Town-of-Provincetown/lex`).

---

## 1. Railway Resource Inventory

> **Security rule:** Only non-sensitive identifiers and public URLs are recorded here. Connection strings, signing keys, password hashes, SMTP credentials, and OIDC client secrets live exclusively in Railway environment variables and GitHub Actions secrets.

| Scope | Resource | Identifier / Value | Notes |
| --- | --- | --- | --- |
| Workspace | `harbormaster` (account `Provincetown-MA`) | — | Railway team workspace |
| Project | `lex` | `337a26cc-8d53-40f7-ac12-e93bf1c53d0f` | Pinned in [Railway IaC](../.railway/railway.ts) |
| Environment (`development`) | `development` | `9d385b53-e12c-4436-a50e-f3d7a65f3cc3` | First release check |
| Service (`development`) | `lex-development` | `76312b73-4599-4c41-8caf-a56f530a52b8` | Uses `Postgres-development` |
| Public URL (`development`) | `lex-development` domain | `https://lex-development-development.up.railway.app` | GitHub environment variable `LEX_DEVELOPMENT_URL` |
| Environment (`production`) | `production` | `7fef1070-6d65-413d-b894-49f68875d969` | Live municipal service |
| Service (`production`) | `lex` | `9b093310-f7cf-41f2-93d3-e650209e85d5` | Port `3000`, Dockerfile builder, `/readyz` health check |
| Public URL (`production`) | `lex` domain | `https://lex-production-c2d88c83.up.railway.app` | Canonical `LEX_ORIGIN` for production |
| Volume (`production`) | `lex-volume` | Mounted at `/data` | Stores daily/weekly DB backups under `/data/backups` |
| Database (`production`) | `Postgres` | PostgreSQL 18 service in `production` | Connected via `DATABASE_URL` |
| Environment (`staging`) | `staging` | `10bb5baf-d520-42c9-8c5d-4ec301bc46bd` | Pre-production integration & rehearsal |
| Service (`staging`) | `lex-staging` | `f783798e-73e1-49ef-8361-89543d253269` | Port `3000`, Dockerfile builder, `/readyz` health check |
| Public URL (`staging`) | `lex-staging` domain | `https://lex-staging-staging.up.railway.app` | Canonical `LEX_ORIGIN` for staging |
| Database (`staging`) | `Postgres-staging` | PostgreSQL 18 service in `staging` | Isolated PostgreSQL 18 instance for staging |

### Environment Isolation & Pre-Activation Credential Rotation
1. **Strict isolation:** `staging` (`Postgres-staging`, `lex-staging`) and `production` (`Postgres`, `lex`) share no database, no persistent volume, no session cookies, and no signing keys.
2. **Bootstrap credential rotation:** Prior to activating `production` and `staging`, all previously provisioned unused bootstrap credentials (`LEX_BOOTSTRAP_HASH` and `LEX_SIGN_KEY`) were rotated to fresh environment-specific values:
   - `LEX_SIGN_KEY`: independent `>= 32`-byte cryptographically random secret per environment.
   - `LEX_BOOTSTRAP_HASH`: independent scrypt PHC hash (`$scrypt$ln=14,r=8,p=1$...`) generated offline for initial platform administrator bootstrap (`LEX_BOOTSTRAP_EMAIL`).
   - `LEX_ORIGIN`: set to the exact HTTPS origin (`https://lex-staging-staging.up.railway.app` on staging; `https://lex-production-c2d88c83.up.railway.app` on production) to enforce `Secure` cookies and strict `Origin` CSRF validation.

---

## 2. Runtime Environment Variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `PORT` | Yes (default `3000`) | HTTP listen port |
| `NODE_ENV` | Yes | `production` on Railway, `development` / `test` locally |
| `DATABASE_URL` | Yes | PostgreSQL 18 connection string (`PGSSLMODE` supported) |
| `LEX_ORIGIN` | Yes | Canonical HTTPS origin (must start with `https://` in production) |
| `LEX_SIGN_KEY` | Yes (`>= 32` bytes) | HMAC-SHA256 key for `lex_session` and OIDC state cookies |
| `LEX_BOOTSTRAP_EMAIL` | Bootstrap only | Initial platform admin email |
| `LEX_BOOTSTRAP_HASH` | Bootstrap only | Scrypt PHC hash for initial platform admin |
| `LEX_OIDC_ISSUER`, `LEX_OIDC_CLIENT_ID`, `LEX_OIDC_CLIENT_SECRET`, `LEX_OIDC_REDIRECT_URI` | Optional | Enables optional OIDC/SSO login alongside local email/password |
| `LEX_MAILER_MODE` | Optional | `smtp` \| `outbox` (dev/test only) \| `disabled` |
| `SMTP_URL`, `LEX_MAIL_FROM` | When `smtp` | Outbound invite and recovery email transport |
| `LEX_BACKUP_SCHEDULER` | Optional (`1` on prod) | Launches `scripts/backup-scheduler.js` inside container at `03:00 UTC` daily |
| `BACKUP_DIR` | Optional (default `/data/backups`) | Backup target directory (`lex-volume` on production) |
| `LEX_PUBLISH_MODE` | Optional (default `auto`) | `auto` \| `github_app` \| `github_token` \| `local_git` \| `disabled` |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_INSTALLATION_ID`, `GITHUB_REPO`, `GITHUB_BRANCH` | When `github_app` | External GitHub App credentials scoped to `jurisdictions/provincetown/**` pushes |
| `LEX_GITHUB_TOKEN` (or `GITHUB_TOKEN`), `GITHUB_REPO`, `GITHUB_BRANCH` | When `github_token` | Scoped repository token alternative when GitHub App credentials are not used |
| `LEX_PUBLISH_GIT_DIR` | When `local_git` | Bare local Git repository path (e.g. `/data/git/lex.git` on `lex-volume`) for autonomous volume-backed persistence |
| `LEX_PUBLIC_VERIFY_URL` | Optional | Override base URL used by fresh-reader verification (`<url>/Lex.html?rev=...`) |
| `LEX_PROTOTYPE_DIR`, `LEX_PROTOTYPE_OUT_DIR` | Optional | Override reader artifact input/output directories (isolated temp dirs during tests) |

---

## 3. Identity Provider Choice & Staff Onboarding

Lex uses a **built-in local email/password identity provider** as its primary authentication mechanism, with an **optional OIDC/SSO adapter** when town-managed SSO is configured. **No GitHub account, personal access token, or repository membership is required** for any Lex role (`owner`, `editor`, `reviewer`, `reader`, or platform administrator).

### Built-in Local IdP
- Passwords are hashed using Node `crypto.scrypt` (`N=16384, r=8, p=1, keylen=64`, 16-byte random salt, PHC format `$scrypt$ln=14,r=8,p=1$<salt>$<hash>`) and verified with `crypto.timingSafeEqual`.
- Identities map in `auth_identities (provider='local', provider_subject=user.id)`.
- Staff onboarding and recovery flows:
  1. Platform administrator creates an invited user via `#account` (`POST /api/admin/users`) or a workspace owner invites a user via `#account` (`POST /api/workspaces/:id/invitations`).
  2. Lex generates a single-use token delivered via URL hash fragment (`/#setup/<token>`, `/#invite/<token>`, `/#reset/<token>`) — never in query strings, keeping tokens out of access logs and `Referer` headers.
  3. Staff activate their account (`POST /api/auth/setup`) or reset passwords (`POST /api/auth/recovery/request` + `POST /api/auth/recovery/confirm`) directly inside Lex.

### Optional OIDC / SSO Adapter
- Activated automatically when `LEX_OIDC_ISSUER`, `LEX_OIDC_CLIENT_ID`, `LEX_OIDC_CLIENT_SECRET`, and `LEX_OIDC_REDIRECT_URI` are all set.
- `GET /api/auth/oidc/start` generates PKCE `code_verifier`, `state`, and `nonce` protected by an HMAC-signed cookie.
- `GET /api/auth/oidc/callback` verifies state, exchanges the authorization code, checks `iss`, `aud`, `exp`, `nonce`, and `email_verified === true`, and binds `( 'oidc:' + issuer, sub )` in `auth_identities`.

### Session & Access Controls
- **Sessions:** `lex_session` cookie (`HttpOnly`, `Path=/`, `SameSite=Lax`, `Secure` on HTTPS) with 7-day sliding renewal and 30-day hard `absolute_expires_at`, revocable on sign-out (`POST /api/auth/logout`), password reset, or admin user disable.
- **CSRF:** Mutating `/api/*` endpoints require both `X-CSRF-Token` (kept in JS memory, never `localStorage`) and same-origin `Origin`/`Referer` verification; unauthenticated auth endpoints (`/api/auth/login`, `/api/auth/recovery/*`, `/api/auth/setup`) enforce strict same-origin `Origin` checks and per-IP/per-email rate limiting (`429`).
- **Workspaces & RBAC:** Personal drafts (`scope_type='personal'`) are private to `owner_user_id` regardless of team workspace roles. Team workspace capabilities (`structural_editing`, `amendment_drafting`, `submit`, `review`, `approval`, `certify_amendment`, `public_release`, `publish_amendment`, `admin`) support per-collection overrides (`capabilities.collections[g|p|h|z]`) and are enforced server-side alongside `workspaces.release_policy` (`allowSelfApproval`, `requireSeparatePublisher`, `requireSeparateAmendmentCertifier`, and per-collection role allowlists).

---

## 4. Branching, CI Gating & Release Mapping

| Branch | Verification and release |
| --- | --- |
| `development` | Pushes start `ci.yml`. Reader, database, API, browser and backup checks precede deployment to `lex-development`. Pull requests run tests only. |
| `staging` | The staging job deploys to `lex-staging`, verifies the running revision and fast-forwards this branch. |
| `production` (default) | After staging, verify the previous revision, deploy to `lex`, verify the new revision and fast-forward. The public reader follows via `alpha.yml`. |

- **GitHub Pages** uses GitHub Actions. Allow the `production` branch in the `github-pages` environment. The workflow checks the CI result, production branch tip and running revision before publishing changes. Manual runs only republish identical bytes. Check the SHA-256 digests at the site root and `/lex/Lex.html` against the build.
- **Editorial review** stays in Lex at `#publish`. The manual `editorial.yml` workflow is retired and removed.
- **Railway releases** run only through [Lex CI & Deploy](../.github/workflows/ci.yml). Leave GitHub source auto-deploy disconnected. Use the matching environment's `RAILWAY_TOKEN` in each of `lex-development`, `lex-staging` and `lex-production`.
- **Static build isolation:** `prototype/src/build.py` reads only `prototype/src/` and `jurisdictions/provincetown/`. Private drafts, `decision_note`, `certification_note`, user accounts, M2 POST 555 CMR 3.00 baselines/amendments/exports, and PostgreSQL state are never included in the Pages artifact, `jurisdictions/provincetown/`, or public caches (`/api/*` sends `Cache-Control: no-store, private` and `Vary: Cookie`, except anonymous `GET /api/public/history` which serves `Cache-Control: public, max-age=30, must-revalidate` with private fields stripped).

### Preview Railway configuration

Use Node 22.18+ and Railway CLI 5.89.1 in the Lex checkout. Use your signed-in CLI for the three previews. A project token can inspect only its own environment.

```bash
npm ci --prefix .railway --ignore-scripts
node --experimental-strip-types --test .railway/railway.test.mjs
for stage in development staging production; do
  railway config plan --project 337a26cc-8d53-40f7-ac12-e93bf1c53d0f --environment "$stage" --detailed-exit-code
done
```

After rollout expect exit 0 for each environment. Exit 2 indicates pending changes. Inspect the plan before proceeding. The [release script](../scripts/railway-release.sh) checks and applies a pinned plan before uploading the tested revision. Only app health check and restart settings may change automatically. Production keeps the existing `lex-volume` mounted at `/data`. Leave service variables in Railway and PostgreSQL outside the `lex` partial. See [Decision 0008](decisions/0008-railway-iac.md).

Railway detects the root `Dockerfile`. The stored service builder can read `RAILPACK`. Before promotion, the release script requires a new successful deployment whose manifest shows `DOCKERFILE`, the expected readiness check and the restart policy. The live revision must match the tested commit.

If a plan fails, inspect staged dashboard edits, the active deployment and the live revision. Resolve the cause and re-plan. Leave any production hold in place until the incident is reconciled. Correct settings through development and the same release gates. Never authorize a destructive apply to clear a failed release.

---

## 5. Backups, Retention & Restore Verification

### Automated Daily Backups
- **Schedule:** `03:00 UTC` daily.
  - Enabled in production via `LEX_BACKUP_SCHEDULER=1` (managed cleanly inside `server/index.js` via `scripts/backup-scheduler.js`, stopped on `SIGTERM`) or a dedicated Railway cron job running `node scripts/backup-scheduler.js --run-once`.
- **Format & Integrity:** `scripts/backup-db.sh` runs `pg_dump --format=custom --no-owner --no-acl` into an atomic temporary file, renames to `$BACKUP_DIR/lex-<YYYYMMDDTHHMMSSZ>.dump`, and writes a SHA-256 sidecar (`<file>.dump.sha256`).
- **Retention Policy:**
  - **Daily:** Keeps the **7 newest** `lex-*.dump` files in `$BACKUP_DIR` (never deleting the newly created dump).
  - **Weekly:** Copies Sunday UTC (or first-of-ISO-week) dumps into `$BACKUP_DIR/weekly/` and keeps the **4 newest** weekly dumps.
- **Staging:** Uses `BACKUP_DIR=/tmp/backups` (ephemeral rehearsal) unless a dedicated staging volume is mounted.

### Weekly Automated & Manual Restore Verification
- **CI schedule:** `.github/workflows/backup-verify.yml` runs every Sunday at `04:15 UTC` (`cron: '15 4 * * 0'`) and on `workflow_dispatch`.
  - Verifies backup + isolated restore on a seeded ephemeral Postgres 18 database.
  - When `PRODUCTION_DATABASE_URL` secret is configured, dumps production read-only and restores into the isolated CI PostgreSQL 18 container (never creating or dropping temporary databases on the live production Postgres server).
- **Manual isolated verification:**
  ```bash
  # Dumps DATABASE_URL, creates lex_restore_verify_<pid>, restores, asserts integrity, and drops temp DB:
  ./scripts/verify-backup-restore.sh

  # Or verify a specific existing dump file against a target PostgreSQL server:
  ./scripts/verify-backup-restore.sh /data/backups/lex-20261214T030000Z.dump "$TARGET_SERVER_URL"
  ```
- **Manual restore:**
  ```bash
  ./scripts/restore-db.sh /data/backups/lex-20261214T030000Z.dump "$TARGET_DATABASE_URL"
  ```
  `restore-db.sh` verifies `.sha256` before invoking `pg_restore --clean --if-exists --no-owner --no-acl`.

---

## 6. Health Checks, Alerts & Redacted Logging

### Health Endpoints & Alert Thresholds
| Signal | Endpoint / Event | Expected Healthy State | Alert Condition & Action |
| --- | --- | --- | --- |
| Liveness | `GET /healthz` | `200 OK` `{ ok: true, status: "alive" }` | Non-200 or unreachable -> container restart (`ON_FAILURE`, max 5 retries) |
| Readiness | `GET /readyz` | `200 OK` `{ ok: true, status: "ready", migrationVersion, sourceEditions, collectionsSeeded: 4 }` | `503` or `collectionsSeeded !== 4` for `>= 60s` -> page operator; check Postgres connectivity, pending migrations (`>= 3`), and reader build artifacts (`sourceEditions` is `>= 4` as `#20` adds enacted editions) |
| Release channel | `GET /api/publications/capabilities` | `200 OK` `{ configured, mode, reason }` | `configured: false` (`mode: "disabled"`) indicates neither `GITHUB_APP_*`, `GITHUB_TOKEN`, nor `LEX_PUBLISH_GIT_DIR` is provisioned; `POST /api/publications` returns `503` without exposing env var names |
| Backup job | `backup_completed` / `backup_failed` JSON log | Daily `backup_completed` after `03:00 UTC` | Any `backup_failed` event or missing daily backup `> 26h` -> run `scripts/backup-db.sh` manually and check `/data` disk space |
| Weekly verify | `.github/workflows/backup-verify.yml` | Weekly green run | Workflow failure -> inspect `verify-backup-restore.sh` output and re-run rehearsal |
| HTTP 5xx / DB errors | Structured JSON logs (`level: "error"`) | `5xx` rate `< 1%` | Spike in `Database request error` or `Unhandled request error` -> check Railway logs and Postgres health |

### Redacted Structured Logging (`server/lib/logger.js`)
- Logs are newline-delimited JSON containing `ts`, `level`, `msg`, and safe metadata (`method`, `path`, `status`, `durationMs`, `event`, `file`, `bytes`, `sha256`).
- The logger recursively redacts sensitive keys (`authorization`, `cookie`, `set-cookie`, `password`, `passwordHash`, `token`, `secret`, `csrf`, `overlayGroups`, `editorialEvents`, `text_content`, `payload`, `privatekey`, `githubappprivatekey`, `githubtoken`, `lexgithubtoken`, `installationtoken`, `decisionnote`, `certificationnote`, `DATABASE_URL`, `LEX_SIGN_KEY`, `LEX_BOOTSTRAP_HASH`, `SMTP_URL`), scrubs inline `postgresql://` URIs, `Bearer` tokens, `lex_session=` cookies, and `$scrypt$` hashes, and strips PostgreSQL internal fields (`detail`, `hint`, `where`, `parameters`, `schema`, `table`, `column`) from both logs and HTTP error responses.
- Backup scripts (`backup-db.sh`, `restore-db.sh`, `verify-backup-restore.sh`) never print `DATABASE_URL` or credentials.

---

## 7. Milestone 3 Publication Engine, Credentials & Recovery Procedures

### External Release Channel Setup (`GITHUB_APP_*` vs `LEX_PUBLISH_MODE=local_git`)
`server/config.js` resolves `LEX_PUBLISH_MODE` (`auto` default):
1. **`github_app`** (recommended for pushing commits to `Town-of-Provincetown/lex`): Set `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (PEM), `GITHUB_INSTALLATION_ID`, and `GITHUB_REPO=Town-of-Provincetown/lex` (optional `GITHUB_BRANCH=production`). The server mints short-lived RS256 installation tokens, asserts `force: false`, and restricts commits strictly to `jurisdictions/provincetown/**`.
2. **`github_token`**: Set `LEX_GITHUB_TOKEN` (or `GITHUB_TOKEN`) and `GITHUB_REPO` when a scoped repository token is used instead of a GitHub App.
3. **`local_git`**: Set `LEX_PUBLISH_GIT_DIR` (for example `/data/git/lex.git` on Railway's `lex-volume` `/data` mount) for autonomous volume-backed bare-Git archival and atomic reader rebuilds without external GitHub secrets. These independent archives retain their local `main` default. Set `GITHUB_BRANCH` to override the selected backend’s default.
4. **`disabled`**: When no credentials are configured, `/api/publications/capabilities` reports `{ configured: false, mode: "disabled", reason: "Public release channel credentials are not configured on this server." }` and `POST /api/publications` returns `503` without leaking secret names.

> **Production Credential Queue:** If live production (`lex`) or staging (`lex-staging`) should push directly to `Town-of-Provincetown/lex`, provision `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_INSTALLATION_ID`, and `GITHUB_REPO` in Railway variables (or set `LEX_PUBLISH_GIT_DIR=/data/git/lex.git` on `lex-volume` for local volume-backed `local_git` persistence).

### Publication Recovery & Git/DB Reconciliation
1. **Startup orphan job recovery (`recoverOrphanedJobs` in `server/index.js`):** On process boot, any `publication_jobs` left in `status IN ('queued', 'committed', 'deploying')` are transitioned to `status = 'failed'`, `error_code = 'SERVER_RESTARTED'`, `error_message = 'Publication interrupted by server restart; safe to retry.'` while preserving `committed_unverified` and `result_git_commit`. This releases the per-collection in-flight partial unique index so operators/publishers can retry cleanly.
2. **`committed_unverified` retry without duplicate commits:** If deployment or fresh-reader verification (`/Lex.html?rev=<sha>`) fails after the Git commit succeeded, `buildAndSwapReader` restores the previous verified `index.html` and `Lex.html` via atomic rename, keeping the last good reader live, and marks the job `failed` with `committed_unverified = true`. Calling `POST /api/publications/:jobId/retry` (or clicking **Retry publication** in `#publish`) skips the Git commit step when `committed_unverified && result_git_commit` is true, rebuilds/verifies the reader, and finalizes `source_editions`, `public_editions`, and `editorial_events` idempotently without creating a second Git commit or duplicate `editorial_events`.
3. **Boot reader sync & Git/DB reconciliation (`syncPublicReaderOnBoot` & `reconcileCollectionHistory`):** On startup, `server/index.js` activates any `adopted_pending_effective` editions whose `effective_date <= CURRENT_DATE` (`ensureEffectiveEditionsActivated`) and compares `prototype/Lex.html` against PostgreSQL `public_editions` / `source_editions.published_head_sha` (and `LEX_PUBLISH_GIT_DIR` HEAD when in `local_git` mode), atomically rebuilding `index.html` and `Lex.html` if out of sync. `git-archive-service.js` (`reconcileCollectionHistory`) reconciles existing Git `history/*.json` revisions into PostgreSQL idempotently without rewriting commit history and aborts on tampered SHA-256 digests or missing/ambiguous IDs.
4. **Production smoke-test isolation:** Live production verification must remain strictly read-only/non-mutating. Never publish test drafts, private `decision_note`/`certification_note` values, or M2 POST 555 CMR 3.00 baselines, amendment drafts, or DOCX exports into `jurisdictions/provincetown/`, the Pages artifact, or production smoke checks.
