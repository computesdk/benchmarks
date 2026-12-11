#!/usr/bin/env bash
# A prepared image still has to refresh trusted indexes before cold work starts.
set -euo pipefail
script="$(cd "$(dirname "$0")" && pwd)/dax-benchmark.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
arch="$(dpkg --print-architecture)"
release="$work/repo/dists/test"
mkdir -p "$release/main/binary-$arch" "$work/sourceparts"
packages="main/binary-$arch/Packages"
: >"$release/$packages"
cat >"$release/Release" <<EOF
Origin: Dax test
Suite: test
Codename: test
Date: $(date -Ru)
Architectures: $arch
Components: main
SHA256:
 $(sha256sum <"$release/$packages" | cut -d' ' -f1) 0 $packages
EOF
printf 'deb file:%s/repo test main\n' "$work" >"$work/sources.list"
cat >"$work/apt.conf" <<EOF
Dir::Etc::sourcelist "$work/sources.list";
Dir::Etc::sourceparts "$work/sourceparts";
Acquire::Retries "0";
EOF
chmod -R a+rX "$work"

# Keep the benchmark's CPU admission check active on larger CI runners.
cpus="$(python3 -c 'import os; print(",".join(map(str, sorted(os.sched_getaffinity(0))[:8])))')"
as_user=(taskset --cpu-list "$cpus" setpriv --no-new-privs)
if [[ "$(id -u)" == 0 ]]; then
  as_user+=(--reuid=65534 --regid=65534 --clear-groups)
fi
if "${as_user[@]}" env APT_CONFIG="$work/apt.conf" LC_ALL=C bash "$script" >"$work/stdout" 2>"$work/stderr"; then
  echo "The benchmark accepted an unsigned package index" >&2
  exit 1
fi
if ! grep -Fq 'is not signed' "$work/stderr"; then
  cat "$work/stdout" "$work/stderr" >&2
  exit 1
fi
grep -Fxq $'BENCH_FAIL\tprepare' "$work/stdout"
if grep -Eq '^BENCH_(PHASE[[:space:]]+cache_clear|DONE)' "$work/stdout"; then
  echo "Cold workload started after package preparation failed" >&2
  exit 1
fi
