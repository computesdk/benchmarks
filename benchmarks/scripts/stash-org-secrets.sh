#!/usr/bin/env bash
#
# Keep an organization's vault keys out of the job environment, and out of
# the matrix legs that don't use them.
#
# The first step after checkout in every job of a workflow that declares keys
# (`# computesdk:secrets=` under `# computesdk:secrets-env=declared`), kept
# there by benchmarks/scripts/workflow-secret-names.mjs:
#
#   - name: Keep vault keys out of the job environment
#     env:
#       ORG_VAULT_JOB: sandbox-tti-benchmarks.yml#bench
#       ORG_VAULT_LEG: ${{ matrix.provider }}
#     run: bash benchmarks/scripts/stash-org-secrets.sh
#
# ComputeSDK Actions exports every declared key an organization holds to the
# whole job. From our Namespace vault, though, a step gets only the keys it
# asks for, and a key one provider's leg loads never reaches another leg,
# where every provider package runs in-process. So this step:
#
#   - blanks every declared key for every later step;
#   - keeps, in private files under $RUNNER_TEMP, only the keys this job's
#     loader calls can ask for in this leg (workflow-vault-keys.json): the
#     keys every leg loads, plus this leg's own. A job that loads no keys
#     keeps none.
#
# load-vault-secrets.sh then hands each step only the kept keys it requests.

set -euo pipefail

# `--keep-only FILE`: a later step that knows exactly which keys its leg
# loads (daily-benchmarks builds that list per leg) drops every other kept
# key. Nothing stashed, nothing to do.
if [ "${1:-}" = "--keep-only" ]; then
  list="${2:?--keep-only needs a file of key names}"
  stash="${RUNNER_TEMP:-/tmp}/computesdk-org-vault"
  [ -d "$stash" ] || exit 0
  dropped=0
  for file in "$stash"/*; do
    [ -f "$file" ] || continue
    if ! grep -qxF "${file##*/}" "$list"; then
      rm -f "$file"
      dropped=$((dropped + 1))
    fi
  done
  echo "::notice::stash-org-secrets.sh: dropped ${dropped} vault key(s) this leg doesn't load"
  exit 0
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
map="${ORG_VAULT_MAP:-$root/benchmarks/scripts/workflow-vault-keys.json}"
job="${ORG_VAULT_JOB:?ORG_VAULT_JOB (<workflow file>#<job id>) is required}"
leg="${ORG_VAULT_LEG:-}"
workflow="${job%%#*}"
job_id="${job#*#}"
stash="${RUNNER_TEMP:-/tmp}/computesdk-org-vault"

if ! jq -e --arg w "$workflow" --arg j "$job_id" '.[$w][$j] != null' "$map" >/dev/null; then
  echo "::error::stash-org-secrets.sh: ${job} is not in ${map##*/}; run node benchmarks/scripts/workflow-secret-names.mjs" >&2
  exit 1
fi

# Every name any job of this workflow declares, and the ones this leg keeps.
# No leg (a job without a provider matrix) or the "all" leg keeps them all.
declared=$(jq -r --arg w "$workflow" '[.[$w][] | keys[]] | unique[]' "$map")
kept=$(jq -r --arg w "$workflow" --arg j "$job_id" --arg leg "$leg" '
  .[$w][$j] | to_entries[]
  | select($leg == "" or $leg == "all" or (.value | index("*")) or (.value | index($leg)))
  | .key
' "$map")

umask 077
rm -rf "$stash"
mkdir -p "$stash"

moved=0
dropped=0
for name in $declared; do
  [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
  value="${!name-}"
  [ -n "$value" ] || continue
  echo "::add-mask::$value"
  if grep -qxF "$name" <<< "$kept"; then
    printf '%s' "$value" > "$stash/$name"
    moved=$((moved + 1))
  else
    dropped=$((dropped + 1))
  fi
  # An empty value for every later step: GITHUB_ENV applies on top of the
  # job's environment.
  echo "$name=" >> "${GITHUB_ENV:-/dev/null}"
done
echo "::notice::stash-org-secrets.sh: kept ${moved} vault key(s) for this leg, dropped ${dropped}; none stay in the job environment"
