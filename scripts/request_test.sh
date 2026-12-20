#!/usr/bin/env bash
# Simulate GitHub read-after-dispatch lag without touching a repository.
set -euo pipefail
helper="$(dirname "$0")/request.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export tmp GITHUB_RUN_ID=123 GITHUB_REPOSITORY=Town-of-Provincetown/pierkeeper GITHUB_SERVER_URL=https://github.com
gh() {
  case "$*" in
    */dispatches*) echo sent >> "$tmp/writes"; echo 456 ;;
    */actions/runs/456*)
      echo read >> "$tmp/reads"
      if [[ $scenario == lag && $(wc -l < "$tmp/reads") -gt 2 ]]; then echo success
      elif [[ $scenario == failure ]]; then echo failure
      elif [[ $scenario == denied ]]; then echo 'gh: Forbidden (HTTP 403)' >&2; return 1
      else echo 'gh: Not Found (HTTP 404)' >&2; return 1; fi ;;
    *) return 1 ;;
  esac
}
git() {
  case "$*" in
    *refs/heads/production) echo "${observed:-recorded}"; return ;;
    *refs/heads/development) echo "${source_tip:-candidate}"; return ;;
    *refs/tags/production-hold) echo "${locked:-candidate}"; return ;;
  esac
  [[ "$*" == 'ls-remote --exit-code origin refs/heads/staging' ]] || return 1
  printf 'new\trefs/heads/staging\n'
}
sleep() { :; }
export -f gh git sleep
for scenario in lag absent denied failure; do
  export scenario
  : > "$tmp/reads"
  : > "$tmp/writes"
  result=success
  bash "$helper" staging new new old > "$tmp/log" 2>&1 || result=failure
  test "$(wc -l < "$tmp/writes")" -eq 1
  reads=$(wc -l < "$tmp/reads")
  case "$scenario" in
    lag) test "$result" = success && test "$reads" -eq 3 || exit 1 ;;
    absent) test "$result" = failure && test "$reads" -eq 7 || exit 1 ;;
    *) test "$result" = failure && test "$reads" -eq 1 || exit 1 ;;
  esac
done
echo "Delayed run visibility, missing run, denied access and controller failure passed. Each dispatched once."

# Simulate an interrupted status read after a protected production update.
export scenario=absent
check_production() {
  : > "$tmp/writes"
  local result=success
  bash "$helper" production candidate recorded old > "$tmp/log" 2>&1 || result=failure
  test "$result" = "$1"
  test "$(wc -l < "$tmp/writes")" -eq 1
}
check_production success
observed=old check_production failure
observed=newer check_production failure
locked=other check_production failure
source_tip=newer check_production failure
echo "Only the exact protected production update recovered."
