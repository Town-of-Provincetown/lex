#!/usr/bin/env bash
set -euo pipefail

if [ -d /usr/lib/postgresql/18/bin ]; then
  export PATH="/usr/lib/postgresql/18/bin:$PATH"
fi

# Redacted PostgreSQL backup script for Lex.
# Usage: backup-db.sh [database-url] [backup-dir]
# Defaults: DATABASE_URL env var, BACKUP_DIR env var (default /data/backups).
# Never prints DATABASE_URL or credentials.

DB_URL="${1:-${DATABASE_URL:-}}"
BACKUP_DIR="${2:-${BACKUP_DIR:-/data/backups}}"
WEEKLY_DIR="$BACKUP_DIR/weekly"

if [ -z "$DB_URL" ]; then
  echo '{"event":"backup_failed","error":"DATABASE_URL is not set"}' >&2
  exit 1
fi

if ! command -v pg_dump >/dev/null 2>&1; then
  echo '{"event":"backup_failed","error":"pg_dump binary not found"}' >&2
  exit 1
fi

sha256_file() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target"
  else
    echo '{"event":"backup_failed","error":"No sha256 tool (sha256sum or shasum) found"}' >&2
    return 1
  fi
}

mkdir -p "$BACKUP_DIR" "$WEEKLY_DIR"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
DUMP_NAME="lex-${TS}.dump"
DUMP_PATH="${BACKUP_DIR}/${DUMP_NAME}"
SHA_PATH="${DUMP_PATH}.sha256"
TMP_DUMP="${DUMP_PATH}.tmp"
TMP_ERR="$(mktemp)"

cleanup() {
  rm -f "$TMP_DUMP" "$TMP_ERR"
}
trap cleanup EXIT

# Avoid collisions if invoked multiple times within the same second
if [ -e "$DUMP_PATH" ]; then
  DUMP_NAME="lex-${TS}-$$.dump"
  DUMP_PATH="${BACKUP_DIR}/${DUMP_NAME}"
  SHA_PATH="${DUMP_PATH}.sha256"
  TMP_DUMP="${DUMP_PATH}.tmp"
fi

if ! pg_dump --format=custom --no-owner --no-acl --file="$TMP_DUMP" "$DB_URL" 2>"$TMP_ERR"; then
  # Scrub any connection URI before logging
  ERR_MSG="$(sed -E 's#postgres(ql)?://[^[:space:]"'\'']+#postgresql://[REDACTED]#g' "$TMP_ERR" | tr '\n' ' ' | sed 's/"/\\"/g' | cut -c1-400)"
  printf '{"event":"backup_failed","error":"pg_dump failed: %s"}\n' "$ERR_MSG" >&2
  exit 1
fi

mv "$TMP_DUMP" "$DUMP_PATH"
(
  cd "$BACKUP_DIR"
  sha256_file "$DUMP_NAME" > "${DUMP_NAME}.sha256"
)

BYTES="$(wc -c < "$DUMP_PATH" | tr -d '[:space:]')"
SHA256="$(awk '{print $1}' "$SHA_PATH")"

# Weekly retention snapshot: copy on Sunday (UTC %u == 7) or if no weekly backup exists for current ISO week
DAY_OF_WEEK="$(date -u +%u)"
ISO_WEEK="$(date -u +%G%V)"
WEEK_MARKER="${WEEKLY_DIR}/.week-${ISO_WEEK}"
WEEKLY_COPIED="false"
if [ "$DAY_OF_WEEK" = "7" ] || [ ! -f "$WEEK_MARKER" ]; then
  cp "$DUMP_PATH" "${WEEKLY_DIR}/${DUMP_NAME}"
  cp "$SHA_PATH" "${WEEKLY_DIR}/${DUMP_NAME}.sha256"
  touch "$WEEK_MARKER"
  WEEKLY_COPIED="true"
fi

# Prune daily backups to keep the 7 newest dumps (never deleting the newly created dump)
DAILY_PRUNED=0
while IFS= read -r old_file; do
  [ -n "$old_file" ] || continue
  if [ "$old_file" = "$DUMP_PATH" ]; then
    continue
  fi
  rm -f "$old_file" "${old_file}.sha256"
  DAILY_PRUNED=$((DAILY_PRUNED + 1))
done < <(ls -1r "${BACKUP_DIR}"/lex-*.dump 2>/dev/null | tail -n +8 || true)

# Prune weekly backups to keep the 4 newest weekly dumps
WEEKLY_PRUNED=0
while IFS= read -r old_weekly; do
  [ -n "$old_weekly" ] || continue
  rm -f "$old_weekly" "${old_weekly}.sha256"
  WEEKLY_PRUNED=$((WEEKLY_PRUNED + 1))
done < <(ls -1r "${WEEKLY_DIR}"/lex-*.dump 2>/dev/null | tail -n +5 || true)

# Prune stale week markers older than 60 days
find "$WEEKLY_DIR" -maxdepth 1 -name '.week-*' -type f -mtime +60 -delete 2>/dev/null || true

printf '{"event":"backup_completed","file":"%s","bytes":%s,"sha256":"%s","weeklyCopied":%s,"dailyPruned":%s,"weeklyPruned":%s}\n' \
  "$DUMP_PATH" "$BYTES" "$SHA256" "$WEEKLY_COPIED" "$DAILY_PRUNED" "$WEEKLY_PRUNED"
