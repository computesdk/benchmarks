#!/usr/bin/env bash
#
# Keep an organization's vault keys out of the job environment.
#
# Run as the first step after checkout in every job of a workflow that
# declares keys (`# computesdk:secrets=` under
# `# computesdk:secrets-env=declared`):
#
#   - name: Keep vault keys out of the job environment
#     run: bash benchmarks/scripts/stash-org-secrets.sh
#
# ComputeSDK Actions exports every declared key an organization holds to the
# whole job. Our workflows, though, give each step only the keys it asks for:
# a provider's key reaches that provider's matrix leg and nothing else, and
# no install script ever sees one. So this step moves each declared key that
# is set into a private file under $RUNNER_TEMP, masks it, and blanks it for
# every later step. load-vault-secrets.sh then hands a step only the keys
# that step requests (see its organization-vault branch).
#
# The names come from the generated declaration blocks in
# .github/workflows/*.yml (benchmarks/scripts/workflow-secret-names.mjs), so
# a key the workflows don't name is never touched.

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
marker='# Keys an organization running this from its own vault may hold'
stash="${RUNNER_TEMP:-/tmp}/computesdk-org-vault"
umask 077
mkdir -p "$stash"
chmod 700 "$stash"

shopt -s nullglob
workflows=("$root"/.github/workflows/*.yml "$root"/.github/workflows/*.yaml)
names=$(awk -v marker="$marker" '
  index($0, marker) == 1 { inblock = 1; next }
  inblock && /^# computesdk:secrets=/ {
    sub(/^# computesdk:secrets=/, ""); gsub(/[ \t]/, "");
    n = split($0, parts, ","); for (i = 1; i <= n; i++) if (parts[i] != "") print parts[i];
    next
  }
  { inblock = 0 }
' "${workflows[@]}" | sort -u)

moved=0
for name in $names; do
  [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
  value="${!name-}"
  [ -n "$value" ] || continue
  echo "::add-mask::$value"
  printf '%s' "$value" > "$stash/$name"
  # An empty value for every later step; the next step's env is built from
  # GITHUB_ENV on top of the job's.
  echo "$name=" >> "${GITHUB_ENV:-/dev/null}"
  moved=$((moved + 1))
done
echo "::notice::stash-org-secrets.sh: kept ${moved} vault key(s) out of the job environment"
