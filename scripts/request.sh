#!/usr/bin/env bash
# Run inside the release job after its own checks. The release key stays
# in a different job on the locked town-promotion branch.
set -euo pipefail
target=${1:?target} candidate=${2:?candidate} revision=${3:?revision} base=${4:?base}
branch=$target
if [[ $target == recover ]]; then branch=production; fi
case "$branch" in staging|production) ;; *) exit 2 ;; esac
if [[ "$revision" == "$base" ]]; then
  test "$(git ls-remote origin "refs/heads/$branch" | cut -f1)" = "$revision"
  exit 0
fi
workflow=alpha.yml
if [[ $GITHUB_REPOSITORY == */macmillan ]]; then workflow=alpha-build.yml; fi
api="repos/$GITHUB_REPOSITORY/actions"
id=$(gh api -X POST -H 'X-GitHub-Api-Version: 2026-03-10' "$api/workflows/$workflow/dispatches" \
  -f ref=town-promotion -f "inputs[target]=$target" -f "inputs[parent]=$GITHUB_RUN_ID" \
  -f "inputs[candidate]=$candidate" -f "inputs[revision]=$revision" -f "inputs[base]=$base" \
  --jq .workflow_run_id)
[[ $id =~ ^[0-9]+$ ]]
echo "Controller $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$id"
# GitHub can return a run ID before the status endpoint can see the run.
# Only retry the read. A second dispatch could race the first branch update.
# The controller can finish its protected write before the status read fails.
# Never dispatch twice. The publisher still has to verify the live release.
confirm_production() {
  [[ $target == production ]] || exit 1
  for ref in heads/development tags/production-hold heads/production; do
    expected=$candidate
    if [[ $ref == heads/production ]]; then expected=$revision; fi
    actual=$(git ls-remote --exit-code origin "refs/$ref" | cut -f1)
    test "$actual" = "$expected"
  done
  echo "Confirmed protected production update $revision after lost controller confirmation."
  exit 0
}
misses=0
for attempt in {1..75}; do
  if ! state=$(gh api "$api/runs/$id" --jq '.conclusion // .status' 2>&1); then
    case "$state" in
      *"HTTP 404"*|*"HTTP 502"*|*"HTTP 503"*|*"HTTP 504"*)
        if (( ++misses <= 6 )); then sleep 4; continue; fi ;;
    esac
    echo "Cannot read controller run $id" >&2
    confirm_production
  fi
  misses=0
  case "$state" in
    success) break ;;
    queued|pending|waiting|in_progress|requested) sleep 4 ;;
    *) echo "Controller stopped with $state" >&2; confirm_production ;;
  esac
done
test "$state" = success || confirm_production
for attempt in {1..10}; do
  observed=$(git ls-remote --exit-code origin "refs/heads/$branch" | cut -f1)
  if [[ "$observed" == "$revision" ]]; then exit 0; fi
  test "$observed" = "$base"
  sleep 2
done
echo "Git did not confirm $revision on $branch" >&2
exit 1
