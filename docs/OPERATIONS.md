# Lex Operations Guide

This document covers the production and staging infrastructure, identity provider configuration, release topology, backup/restore verification, health alerting, and log redaction policies for Provincetown Lex (`Town-of-Provincetown/lex`).

---

## 1. Railway Resource Inventory

> **Security rule:** Only non-sensitive identifiers and public URLs are recorded here. Connection strings, signing keys, password hashes, SMTP credentials, and OIDC client secrets live exclusively in Railway environment variables and GitHub Actions secrets.

| Scope | Resource | Identifier / Value | Notes |
| --- | --- | --- | --- |
| Workspace | `harbormaster` (account `Provincetown-MA`) | — | Railway team workspace |
| Project | `lex` | `337a26cc-8d53-40f7-ac12-e93bf1c53d0f` | Hosts `production` and `staging` environments |
| Environment (`production`) | `production` | `7fef1070-6d65-413d-b894-49f68875d969` | Live municipal service |
| Service (`production`) | `lex` | `9b093310-f7cf-41f2-93d3-e650209e85d5` | Port `3000`, Dockerfile builder (`railway.toml`), `/readyz` healthcheck |
| Public URL (`production`) | `lex` domain | `https://lex-production-c2d88c83.up.railway.app` | Canonical `LEX_ORIGIN` for production |
| Volume (`production`) | `lex-volume` | Mounted at `/data` | Stores daily/weekly DB backups under `/data/backups` |
| Database (`production`) | `Postgres` | PostgreSQL 18 service in `production` | Connected via `DATABASE_URL` |
| Environment (`staging`) | `staging` | `10bb5baf-d520-42c9-8c5d-4ec301bc46bd` | Pre-production integration & rehearsal |
| Service (`staging`) | `lex-staging` | `f783798e-73e1-49ef-8361-89543d253269` | Port `3000`, Dockerfile builder (`railway.toml`) |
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
- **Workspaces & RBAC:** Personal drafts (`scope_type='personal'`) are private to `owner_user_id` regardless of team workspace roles. Team workspace capabilities (`structural_editing`, `amendment_drafting`, `review`, `approval`, `public_release`, `admin`) are enforced server-side and coordinated with `#15` (`workspaces.release_policy` separating drafting from approval and public release).

---

## 4. Branching, CI Gating & Release Mapping

| Branch / Target | Automated Verification | Deployment Target |
| --- | --- | --- |
| `design/structure-mode` | `.github/workflows/ci.yml` (`reader-and-server-tests`: `build:reader`, `test:reader` 6 suites + `publish.cjs --verify`, `db:migrate`, `db:seed`, `npm test`, `npm run test:e2e`, `verify-backup-restore.sh`) + `.github/workflows/alpha.yml` (`build` + `server-verify`) | Railway `staging` (`lex-staging`, `https://lex-staging-staging.up.railway.app`) and `gh-pages` (`https://town-of-provincetown.github.io/lex/Lex.html`) |
| `main` | `.github/workflows/ci.yml` (`reader-and-server-tests`) | Railway `production` (`lex`, `https://lex-production-c2d88c83.up.railway.app`) |
| `main` (manual workflow) | `.github/workflows/editorial.yml` -> `alpha.yml` (`workflow_call`) | Retained for public editorial batches until `#19` retires the manual GitHub approval route |

- **CI deploy gating:** Un-gated Railway branch auto-deploy should remain disabled (or Wait-for-CI enabled) so `deploy-staging` and `deploy-production` in `.github/workflows/ci.yml` only run after all reader, DB, API, E2E, and backup-verify checks pass.
- **Static build isolation:** `prototype/src/build.py` reads only `prototype/src/` and `jurisdictions/provincetown/`. Private drafts, user accounts, and PostgreSQL state are never included in `gh-pages` or public caches (`/api/*` sends `Cache-Control: no-store, private` and `Vary: Cookie`).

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
| Readiness | `GET /readyz` | `200 OK` `{ ok: true, status: "ready", migrationVersion, sourceEditions: 4 }` | `503` or probe failure for `>= 60s` -> page operator; check Postgres connectivity, pending migrations, and reader build artifacts |
| Backup job | `backup_completed` / `backup_failed` JSON log | Daily `backup_completed` after `03:00 UTC` | Any `backup_failed` event or missing daily backup `> 26h` -> run `scripts/backup-db.sh` manually and check `/data` disk space |
| Weekly verify | `.github/workflows/backup-verify.yml` | Weekly green run | Workflow failure -> inspect `verify-backup-restore.sh` output and re-run rehearsal |
| HTTP 5xx / DB errors | Structured JSON logs (`level: "error"`) | `5xx` rate `< 1%` | Spike in `Database request error` or `Unhandled request error` -> check Railway logs and Postgres health |

### Redacted Structured Logging (`server/lib/logger.js`)
- Logs are newline-delimited JSON containing `ts`, `level`, `msg`, and safe metadata (`method`, `path`, `status`, `durationMs`, `event`, `file`, `bytes`, `sha256`).
- The logger recursively redacts sensitive keys (`authorization`, `cookie`, `set-cookie`, `password`, `passwordHash`, `token`, `secret`, `csrf`, `overlayGroups`, `editorialEvents`, `text_content`, `payload`, `DATABASE_URL`, `LEX_SIGN_KEY`, `LEX_BOOTSTRAP_HASH`, `SMTP_URL`), scrubs inline `postgresql://` URIs, `Bearer` tokens, `lex_session=` cookies, and `$scrypt$` hashes, and strips PostgreSQL internal fields (`detail`, `hint`, `where`, `parameters`, `schema`, `table`, `column`) from both logs and HTTP error responses.
- Backup scripts (`backup-db.sh`, `restore-db.sh`, `verify-backup-restore.sh`) never print `DATABASE_URL` or credentials.
