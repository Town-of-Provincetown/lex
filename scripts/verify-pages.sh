#!/usr/bin/env bash
set -euo pipefail

# Check the entry and the page that forwards old links, so deep links survive publication.
site=https://town-of-provincetown.github.io/lex
attempts=${1:-1}
matches() {
  local url="$site/$1?rev=$GITHUB_SHA&run=$GITHUB_RUN_ID&attempt=$attempt"
  local digest
  digest=$(curl -fsSL --max-time 20 "$url" | sha256sum) || return 1
  [[ ${digest%% *} == "$2" ]]
}

assets_match() {
  local digest path
  while read -r digest path; do
    matches "$path" "$digest" || return 1
  done <<< "$(printf '%s' "$ASSET_HASHES" | base64 -d)"
}

for ((attempt=1; attempt<=attempts; attempt++)); do
  if matches '' "$ENTRY_SHA" && matches Lex.html "$FORWARD_SHA" &&
      matches woodblock.json "$MANIFEST_SHA" && assets_match &&
      { [[ -z ${PUBLICATION:-} ]] || matches publication.txt "$(printf '%s\n' "$PUBLICATION" | sha256sum | cut -d' ' -f1)"; }; then
    echo "Verified all public files against the build of $GITHUB_SHA"
    exit 0
  fi
  if (( attempt < attempts )); then sleep 10; fi
done
echo 'The public Pages artifact differs from the tested build.' >&2
exit 1
