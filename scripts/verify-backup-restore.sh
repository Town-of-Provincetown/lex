#!/usr/bin/env bash
set -euo pipefail

if [ -d /usr/lib/postgresql/18/bin ]; then
  export PATH="/usr/lib/postgresql/18/bin:$PATH"
fi

# Isolated backup & restore verification script for Lex.
# Usage: verify-backup-restore.sh [dump-file] [target-server-database-url]
# - If [dump-file] is omitted, dumps current $DATABASE_URL to a temporary directory.
# - Creates an isolated temporary database lex_restore_verify_<pid>, restores into it,
#   verifies schema_migrations, source_editions, provisions, documents, document_revisions,
#   and workspace_memberships integrity, and drops the temp DB in an EXIT trap.
# Never prints DATABASE_URL or credentials.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DUMP_ARG="${1:-}"
SERVER_DB_URL="${2:-${DATABASE_URL:-}}"

if [ -z "$SERVER_DB_URL" ]; then
  echo '{"event":"backup_verify_failed","error":"DATABASE_URL is not set"}' >&2
  exit 1
fi

for bin in psql pg_restore; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    printf '{"event":"backup_verify_failed","error":"Required binary not found: %s"}\n' "$bin" >&2
    exit 1
  fi
done

# Rewrite database path component in a postgres:// or postgresql:// URI without printing it.
rewrite_db_url() {
  local url="$1"
  local new_db="$2"
  local base query prefix
  base="${url%%\?*}"
  if [ "$base" = "$url" ]; then
    query=""
  else
    query="?${url#*\?}"
  fi
  prefix="${base%/*}"
  if [ -z "$prefix" ] || [[ "$prefix" == *":/" ]]; then
    printf '%s/%s%s' "$base" "$new_db" "$query"
  else
    printf '%s/%s%s' "$prefix" "$new_db" "$query"
  fi
}

TEMP_DB="lex_restore_verify_$$"
ADMIN_DB_URL="${PGADMIN_URL:-$(rewrite_db_url "$SERVER_DB_URL" "postgres")}"
TARGET_DB_URL="$(rewrite_db_url "$SERVER_DB_URL" "$TEMP_DB")"

TMP_DIR=""
CREATED_DB="false"

cleanup() {
  if [ "$CREATED_DB" = "true" ]; then
    psql "$ADMIN_DB_URL" -v ON_ERROR_STOP=1 -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${TEMP_DB}' AND pid <> pg_backend_pid();" >/dev/null 2>&1 || true
    psql "$ADMIN_DB_URL" -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS \"${TEMP_DB}\";" >/dev/null 2>&1 || true
  fi
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

DUMP_FILE="$DUMP_ARG"
if [ -z "$DUMP_FILE" ]; then
  TMP_DIR="$(mktemp -d)"
  BACKUP_JSON="$("${SCRIPT_DIR}/backup-db.sh" "$SERVER_DB_URL" "$TMP_DIR")"
  DUMP_FILE="$(ls -1 "${TMP_DIR}"/lex-*.dump | head -n 1)"
  if [ -z "$DUMP_FILE" ] || [ ! -f "$DUMP_FILE" ]; then
    echo '{"event":"backup_verify_failed","error":"Temporary backup did not produce a dump file"}' >&2
    exit 1
  fi
fi

# Create isolated verification database
psql "$ADMIN_DB_URL" -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"${TEMP_DB}\";" >/dev/null
CREATED_DB="true"

# Restore dump into isolated database (also validates .sha256 if present)
"${SCRIPT_DIR}/restore-db.sh" "$DUMP_FILE" "$TARGET_DB_URL" >/dev/null

# Verify restored schema, seed invariants, and relational integrity
VERIFY_ROW="$(psql "$TARGET_DB_URL" -X -A -t -v ON_ERROR_STOP=1 <<'SQL'
SELECT
  (SELECT COALESCE(MAX(version), 0) FROM schema_migrations),
  (SELECT COUNT(DISTINCT collection_code) FROM source_editions),
  (SELECT COUNT(*) FROM source_editions),
  (SELECT COUNT(DISTINCT collection_code) FROM public_editions WHERE edition_status = 'effective'),
  (SELECT COUNT(*) FROM public_editions),
  (SELECT COUNT(*) FROM provisions),
  (SELECT COUNT(*) FROM documents),
  (SELECT COUNT(*) FROM document_revisions),
  (SELECT COUNT(*) FROM workspace_memberships),
  (SELECT COUNT(*) FROM baseline_editions),
  (SELECT COUNT(*) FROM amendment_drafts),
  (SELECT COUNT(*) FROM amendment_revisions),
  (SELECT COUNT(*) FROM amendment_suggestions),
  (SELECT COUNT(*) FROM revision_approvals),
  (SELECT COUNT(*) FROM structure_submissions),
  (SELECT COUNT(*) FROM publication_jobs),
  (SELECT COUNT(*) FROM enacted_amendments),
  (SELECT COUNT(*) FROM documents d LEFT JOIN document_revisions r ON d.current_revision_id = r.id WHERE d.current_revision_id IS NOT NULL AND r.id IS NULL),
  (SELECT COUNT(*) FROM document_revisions r LEFT JOIN documents d ON r.document_id = d.id WHERE d.id IS NULL),
  (SELECT COUNT(*) FROM workspace_memberships wm LEFT JOIN workspaces w ON wm.workspace_id = w.id LEFT JOIN users u ON wm.user_id = u.id WHERE w.id IS NULL OR u.id IS NULL),
  (SELECT COUNT(*) FROM baseline_editions be LEFT JOIN workspaces w ON be.workspace_id = w.id WHERE w.id IS NULL),
  (SELECT COUNT(*) FROM amendment_drafts ad LEFT JOIN baseline_editions be ON ad.baseline_edition_id = be.id LEFT JOIN amendment_revisions ar ON ad.current_revision_id = ar.id WHERE be.id IS NULL OR (ad.current_revision_id IS NOT NULL AND ar.id IS NULL)),
  (SELECT COUNT(*) FROM amendment_revisions ar LEFT JOIN amendment_drafts ad ON ar.draft_id = ad.id WHERE ad.id IS NULL),
  (SELECT COUNT(*) FROM amendment_suggestions s LEFT JOIN amendment_drafts ad ON s.draft_id = ad.id LEFT JOIN amendment_revisions ar ON s.anchored_revision_id = ar.id WHERE ad.id IS NULL OR ar.id IS NULL),
  (SELECT COUNT(*) FROM revision_approvals ra LEFT JOIN amendment_drafts ad ON ra.draft_id = ad.id LEFT JOIN amendment_revisions ar ON ra.revision_id = ar.id WHERE ad.id IS NULL OR ar.id IS NULL),
  (SELECT COUNT(*) FROM structure_submissions ss LEFT JOIN workspaces w ON ss.workspace_id = w.id LEFT JOIN document_revisions dr ON ss.document_revision_id = dr.id LEFT JOIN source_editions se ON ss.source_edition_id = se.id LEFT JOIN documents d ON ss.document_id = d.id WHERE w.id IS NULL OR dr.id IS NULL OR se.id IS NULL OR (ss.document_id IS NOT NULL AND d.id IS NULL)),
  (SELECT COUNT(*) FROM publication_jobs pj LEFT JOIN workspaces w ON pj.workspace_id = w.id LEFT JOIN source_editions se ON pj.source_edition_id = se.id LEFT JOIN structure_submissions ss ON pj.submission_id = ss.id LEFT JOIN enacted_amendments ea ON pj.enacted_amendment_id = ea.id WHERE w.id IS NULL OR se.id IS NULL OR (pj.submission_id IS NOT NULL AND ss.id IS NULL) OR (pj.enacted_amendment_id IS NOT NULL AND ea.id IS NULL)),
  (SELECT COUNT(*) FROM public_editions pe LEFT JOIN source_editions se ON pe.source_edition_id = se.id LEFT JOIN public_editions p2 ON pe.parent_edition_id = p2.id WHERE (pe.source_edition_id IS NOT NULL AND se.id IS NULL) OR (pe.parent_edition_id IS NOT NULL AND p2.id IS NULL)),
  (SELECT COUNT(*) FROM enacted_amendments ea LEFT JOIN workspaces w ON ea.workspace_id = w.id LEFT JOIN source_editions se ON ea.base_source_edition_id = se.id WHERE w.id IS NULL OR se.id IS NULL);
SQL
)"

IFS='|' read -r MIG_VER SOURCE_COLLECTIONS EDITIONS_CNT PUBLIC_EFFECTIVE_COLLECTIONS PUBLIC_EDITIONS_CNT PROVISIONS_CNT DOCS_CNT REVS_CNT MEMBERS_CNT \
  BASELINES_CNT DRAFTS_CNT AMEND_REVS_CNT SUGGESTIONS_CNT APPROVALS_CNT \
  SUBMISSIONS_CNT PUB_JOBS_CNT ENACTED_CNT \
  ORPHAN_DOCS ORPHAN_REVS ORPHAN_MEMBERS \
  ORPHAN_BASELINES ORPHAN_DRAFTS ORPHAN_AMEND_REVS ORPHAN_SUGGESTIONS ORPHAN_APPROVALS \
  ORPHAN_SUBMISSIONS ORPHAN_PUB_JOBS ORPHAN_PUBLIC_EDITIONS ORPHAN_ENACTED <<<"$VERIFY_ROW"

if [ "${MIG_VER:-0}" -lt 3 ]; then
  printf '{"event":"backup_verify_failed","error":"Expected schema_migrations version >= 3, got %s"}\n' "${MIG_VER:-0}" >&2
  exit 1
fi
if [ "${SOURCE_COLLECTIONS:-0}" -ne 4 ]; then
  printf '{"event":"backup_verify_failed","error":"Expected source_editions distinct collections = 4, got %s"}\n' "${SOURCE_COLLECTIONS:-0}" >&2
  exit 1
fi
if [ "${PUBLIC_EFFECTIVE_COLLECTIONS:-0}" -ne 4 ]; then
  printf '{"event":"backup_verify_failed","error":"Expected effective public_editions distinct collections = 4, got %s"}\n' "${PUBLIC_EFFECTIVE_COLLECTIONS:-0}" >&2
  exit 1
fi
if [ "${PROVISIONS_CNT:-0}" -lt 4798 ]; then
  printf '{"event":"backup_verify_failed","error":"Expected provisions count >= 4798, got %s"}\n' "${PROVISIONS_CNT:-0}" >&2
  exit 1
fi
if [ "${ORPHAN_DOCS:-0}" -ne 0 ] || [ "${ORPHAN_REVS:-0}" -ne 0 ] || [ "${ORPHAN_MEMBERS:-0}" -ne 0 ] || \
   [ "${ORPHAN_BASELINES:-0}" -ne 0 ] || [ "${ORPHAN_DRAFTS:-0}" -ne 0 ] || [ "${ORPHAN_AMEND_REVS:-0}" -ne 0 ] || \
   [ "${ORPHAN_SUGGESTIONS:-0}" -ne 0 ] || [ "${ORPHAN_APPROVALS:-0}" -ne 0 ] || \
   [ "${ORPHAN_SUBMISSIONS:-0}" -ne 0 ] || [ "${ORPHAN_PUB_JOBS:-0}" -ne 0 ] || \
   [ "${ORPHAN_PUBLIC_EDITIONS:-0}" -ne 0 ] || [ "${ORPHAN_ENACTED:-0}" -ne 0 ]; then
  printf '{"event":"backup_verify_failed","error":"Integrity check failed (orphanDocs=%s, orphanRevs=%s, orphanMembers=%s, orphanBaselines=%s, orphanDrafts=%s, orphanAmendRevs=%s, orphanSuggestions=%s, orphanApprovals=%s, orphanSubmissions=%s, orphanPubJobs=%s, orphanPublicEditions=%s, orphanEnacted=%s)"}\n' \
    "${ORPHAN_DOCS:-0}" "${ORPHAN_REVS:-0}" "${ORPHAN_MEMBERS:-0}" \
    "${ORPHAN_BASELINES:-0}" "${ORPHAN_DRAFTS:-0}" "${ORPHAN_AMEND_REVS:-0}" \
    "${ORPHAN_SUGGESTIONS:-0}" "${ORPHAN_APPROVALS:-0}" \
    "${ORPHAN_SUBMISSIONS:-0}" "${ORPHAN_PUB_JOBS:-0}" \
    "${ORPHAN_PUBLIC_EDITIONS:-0}" "${ORPHAN_ENACTED:-0}" >&2
  exit 1
fi

printf '{"event":"backup_verify_passed","tempDb":"%s","migrationVersion":%s,"sourceCollections":%s,"sourceEditions":%s,"publicEffectiveCollections":%s,"publicEditions":%s,"provisions":%s,"documents":%s,"documentRevisions":%s,"workspaceMemberships":%s,"baselineEditions":%s,"amendmentDrafts":%s,"amendmentRevisions":%s,"amendmentSuggestions":%s,"revisionApprovals":%s,"structureSubmissions":%s,"publicationJobs":%s,"enactedAmendments":%s}\n' \
  "$TEMP_DB" "$MIG_VER" "$SOURCE_COLLECTIONS" "$EDITIONS_CNT" "$PUBLIC_EFFECTIVE_COLLECTIONS" "$PUBLIC_EDITIONS_CNT" "$PROVISIONS_CNT" "$DOCS_CNT" "$REVS_CNT" "$MEMBERS_CNT" \
  "$BASELINES_CNT" "$DRAFTS_CNT" "$AMEND_REVS_CNT" "$SUGGESTIONS_CNT" "$APPROVALS_CNT" \
  "$SUBMISSIONS_CNT" "$PUB_JOBS_CNT" "$ENACTED_CNT"
