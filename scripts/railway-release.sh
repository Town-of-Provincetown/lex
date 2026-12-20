#!/usr/bin/env bash
set -euo pipefail
compatible() {
  # Only presentation and documentation changes qualify. This includes persisted
  # PostgreSQL data, archive mappings, volumes, dependencies and reader formats.
  git diff --quiet "$1" "$2" -- . ':(exclude)docs/**' ':(exclude)README.md' ':(exclude)prototype/src/*.css'
}
decision() {
  [[ $1 =~ ^[0-9a-f]{40}$ && $2 =~ ^[0-9a-f]{40}$ ]] || return 1
  if [[ $3 == "$1" ]]; then echo unchanged
  elif [[ $3 == "$2" ]] && compatible "$1" "$2"; then echo restore
  else return 1; fi
}
matches_deployment() {
  jq -e --arg previous "$1" '
    .[0] | .id != null and .id != $previous and .status == "SUCCESS" and
    (.meta.serviceManifest |
      .build.builder == "DOCKERFILE" and .deploy.healthcheckPath == "/readyz" and
      .deploy.healthcheckTimeout == 60 and .deploy.restartPolicyType == "ON_FAILURE" and
      .deploy.restartPolicyMaxRetries == 5)
  ' >/dev/null
}
# A CLI error can arrive after Railway has accepted the upload.
# Confirm the same new deployment on both sides of the revision check.
live_release() {
  local first last
  first=$(latest_deployment) || return 1
  matches_deployment "$2" <<<"$first" || return 1
  [[ $(ready) == "$1" ]] || return 1
  last=$(latest_deployment) || return 1
  matches_deployment "$2" <<<"$last" || return 1
  [[ $(jq -er '.[0].id' <<<"$first") == "$(jq -er '.[0].id' <<<"$last")" ]] || return 1
  verified_id=$(jq -er '.[0].id' <<<"$last")
}
test -s Dockerfile
if [[ $1 == test ]]; then
  sample='[{"id":"new","status":"SUCCESS","meta":{"serviceManifest":{"build":{"builder":"DOCKERFILE"},"deploy":{"healthcheckPath":"/readyz","healthcheckTimeout":60,"restartPolicyType":"ON_FAILURE","restartPolicyMaxRetries":5}}}}]'
  matches_deployment old <<<"$sample"
  if matches_deployment new <<<"$sample" || matches_deployment old <<<"${sample/DOCKERFILE/RAILPACK}" ||
     matches_deployment old <<<"${sample/SUCCESS/BUILDING}" || matches_deployment old <<<"${sample/readyz/health}"; then exit 1; fi
  latest_deployment() { echo "$sample"; }
  ready() { echo revision; }
  live_release revision old
  test "$verified_id" = new
  if live_release wrong old || live_release revision new; then exit 1; fi
  echo 'Deployment identity, status, Dockerfile and readiness cases passed.'
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  git init -q "$tmp"
  cd "$tmp"
  git config user.name test
  git config user.email test@example.invalid
  git commit -qm base --allow-empty
  old=$(git rev-parse HEAD)
  echo ok > README.md
  git add README.md
  git commit -qm compatible
  new=$(git rev-parse HEAD)
  test "$(decision "$old" "$new" "$new")" = restore
  test "$(decision "$old" "$new" "$old")" = unchanged
  echo migration > schema.sql
  git add schema.sql
  git commit -qm incompatible
  if decision "$old" "$new" "$(git rev-parse HEAD)" || decision "$old" "$(git rev-parse HEAD)" "$(git rev-parse HEAD)" || decision "$old" "$new" unknown; then exit 1; fi
  echo 'Compatible, unchanged, stale, unknown and schema cases passed.'
  exit 0
fi
: "${RAILWAY_TOKEN:?Required environment token missing}"
stage=$1
case $stage in
  development) service=lex-development; url=${LEX_DEVELOPMENT_URL:?Missing development URL} ;;
  staging) service=lex-staging; url=https://lex-staging-staging.up.railway.app ;;
  production) service=lex; url=https://lex-production-c2d88c83.up.railway.app ;;
  *) exit 2 ;;
esac
tip() { git ls-remote --exit-code origin "refs/heads/$1" | cut -f1; }
ready() {
  curl -fsS --max-time 10 "$url/readyz" | jq -er 'select(.ok and .status=="ready" and .collectionsSeeded==4) | .revision | select(type=="string" and test("^[0-9a-f]{40}$"))'
}
latest_deployment() {
  railway deployment list --environment "$stage" --service "$service" --limit 1 --json
}
deploy() {
  local previous
  previous=$(latest_deployment | jq -er '.[0].id') || return 1
  printf '%s\n' "$1" > server/release.txt || return 1
  railway up --ci --service "$service" --environment "$stage" || echo "Checking whether Railway accepted the upload"
  for i in {1..30}; do
    if live_release "$1" "$previous"; then return 0; fi
    sleep 5
  done
  echo "::error::Could not verify $stage revision and Railway deployment settings."
  return 1
}
hold=refs/tags/production-hold
test "$(tip development)" = "$GITHUB_SHA"
base=$(tip "$stage")
git merge-base --is-ancestor "$base" "$GITHUB_SHA"
if [[ $stage != production ]]; then
  node --experimental-strip-types .railway/apply.mjs "$stage" "$service"
  test "$(tip development)" = "$GITHUB_SHA"
  deploy "$GITHUB_SHA"
  test "$(tip development)" = "$GITHUB_SHA"
  if [[ $stage == staging ]]; then bash scripts/request.sh staging "$GITHUB_SHA" "$GITHUB_SHA" "$base"; fi
  exit 0
fi
test "$(tip staging)" = "$GITHUB_SHA"
test -z "$(git ls-remote origin "$hold")"
test "$(ready)" = "$base"
git push origin "$GITHUB_SHA:$hold"
node --experimental-strip-types .railway/apply.mjs "$stage" "$service"
test "$(tip development)" = "$GITHUB_SHA"
test "$(tip staging)" = "$GITHUB_SHA"
test "$(tip production)" = "$base"
test "$(ready)" = "$base"
if deploy "$GITHUB_SHA"; then
  test "$(tip development)" = "$GITHUB_SHA"
  test "$(tip staging)" = "$GITHUB_SHA"
  test "$(git ls-remote origin "$hold" | cut -f1)" = "$GITHUB_SHA"
  bash scripts/request.sh production "$GITHUB_SHA" "$GITHUB_SHA" "$base"
  test "$(tip production)" = "$GITHUB_SHA"
  test "$(tip development)" = "$GITHUB_SHA"
  test "$(tip staging)" = "$GITHUB_SHA"
  test "$(ready)" = "$GITHUB_SHA"
  test "$(latest_deployment | jq -er '.[0] | select(.status=="SUCCESS") | .id')" = "$verified_id"
  git push --force-with-lease="$hold:$GITHUB_SHA" origin ":$hold"
  exit 0
fi
echo "::error::Lex production held. Inspect server revision, backup and migration state."
test "$(tip production)" = "$base"
test "$(git ls-remote origin "$hold"|cut -f1)" = "$GITHUB_SHA"
current=$(ready)
action=$(decision "$base" "$GITHUB_SHA" "$current")
if [[ $action == restore ]]; then
  git switch --detach "$base"
  # Recovery starts the prior server without migration or seed writes.
  grep -q '^CMD .*node server/db/migrate.js' Dockerfile
  sed -i '/^CMD /c\CMD ["node","server/index.js"]' Dockerfile
  test "$(ready)" = "$GITHUB_SHA"
  deploy "$base"
fi
test "$(ready)" = "$base"
exit 1
