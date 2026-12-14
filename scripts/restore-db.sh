#!/usr/bin/env bash
set -euo pipefail

if [ -d /usr/lib/postgresql/18/bin ]; then
  export PATH="/usr/lib/postgresql/18/bin:$PATH"
fi

# Redacted PostgreSQL restore script for Lex.
# Usage: restore-db.sh <dump-file> [target-database-url]
# Never prints target DATABASE_URL or credentials.

DUMP_FILE="${1:-}"
TARGET_URL="${2:-${DATABASE_URL:-}}"

if [ -z "$DUMP_FILE" ] || [ -z "$TARGET_URL" ]; then
  echo '{"event":"restore_failed","error":"Usage: restore-db.sh <dump-file> <target-database-url>"}' >&2
  exit 1
fi

if [ ! -f "$DUMP_FILE" ]; then
  printf '{"event":"restore_failed","error":"Dump file not found: %s"}\n' "$DUMP_FILE" >&2
  exit 1
fi

if ! command -v pg_restore >/dev/null 2>&1; then
  echo '{"event":"restore_failed","error":"pg_restore binary not found"}' >&2
  exit 1
fi

compute_sha256() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print $1}'
  else
    echo '{"event":"restore_failed","error":"No sha256 tool (sha256sum or shasum) found"}' >&2
    return 1
  fi
}

SHA_FILE="${DUMP_FILE}.sha256"
SHA_VERIFIED="false"
if [ -f "$SHA_FILE" ]; then
  EXPECTED_SHA="$(awk 'NR==1{print $1}' "$SHA_FILE")"
  ACTUAL_SHA="$(compute_sha256 "$DUMP_FILE")"
  if [ -z "$EXPECTED_SHA" ] || [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
    printf '{"event":"restore_failed","error":"SHA-256 checksum mismatch for %s"}\n' "$DUMP_FILE" >&2
    exit 1
  fi
  SHA_VERIFIED="true"
fi

TMP_ERR="$(mktemp)"
cleanup() {
  rm -f "$TMP_ERR"
}
trap cleanup EXIT

if ! pg_restore --clean --if-exists --no-owner --no-acl --dbname="$TARGET_URL" "$DUMP_FILE" 2>"$TMP_ERR"; then
  ERR_MSG="$(sed -E 's#postgres(ql)?://[^[:space:]"'\'']+#postgresql://[REDACTED]#g' "$TMP_ERR" | tr '\n' ' ' | sed 's/"/\\"/g' | cut -c1-400)"
  printf '{"event":"restore_failed","error":"pg_restore failed: %s"}\n' "$ERR_MSG" >&2
  exit 1
fi

printf '{"event":"restore_completed","file":"%s","sha256Verified":%s}\n' "$DUMP_FILE" "$SHA_VERIFIED"
