#!/usr/bin/env bash
# Real-world CPU benchmark for a fresh sandbox.
#
# Downloads ONE pre-built, architecture-matched bundle (linux-x64 or linux-arm64)
# containing Node.js v22.23.5 LTS (built-in libzstd), uv 0.13.10 + managed
# CPython 3.12.10, pinned workload checkouts (kysely, es-toolkit, sqlglot),
# pre-installed node_modules + virtualenv, and the deterministic 128 MiB zstd
# source corpus. The bundle is verified with a single SHA-256 check in an
# untimed setup phase; timed execution performs zero network access:
#
#   1. tsc_single    - TypeScript 5.9.3 `tsc --noEmit` on kysely v0.29.9 (1T)
#   2. vitest_single - Vitest 4.1.10 pure-CPU unit suite on es-toolkit v1.53.2 (1 worker)
#      vitest_multi  - Same Vitest suite (--pool=forks --maxWorkers=PARALLEL_WORKERS)
#   3. pytest_single - CPython 3.12.10 + pytest 8.3.5 pure-Python suite on sqlglot v30.35.0 (-n 0)
#      pytest_multi  - Same pytest suite (pytest-xdist -n PARALLEL_WORKERS)
#   4. zstd_single   - Node 22.23.5 built-in libzstd (node:zlib zstdCompressSync, level 14)
#                      on a deterministic 128 MiB (8 x 16 MiB) source corpus (1 thread)
#      zstd_multi    - Same 8 x 16 MiB chunks compressed via PARALLEL_WORKERS worker_threads
#
# Protocol (parsed by benchmarks/stealth/sandbox/cpu-real-workloads.bench.ts):
#   BENCH_META  <key> <value>
#   BENCH_ITER  <workload> <iteration_1_based> <ms>
#   BENCH_DONE
#   BENCH_ERROR <stage> <detail>   (stderr + results file)
#
# Every structured line is mirrored to $RESULTS inside the sandbox so the host
# runner can recover lines if a provider drops mid-stream exec output chunks.
set -euo pipefail

# Monotonic clock in microseconds (/proc/uptime is immune to wall-clock jumps on
# snapshot-restored VMs; fall back to bash EPOCHREALTIME if unavailable).
now_us() {
  local up=""
  read -r up _ < /proc/uptime 2>/dev/null || up=""
  if [ -n "$up" ]; then
    printf '%s' "${up/./}0000"
  else
    local real="${EPOCHREALTIME/,/.}"
    printf '%s' "${real/./}"
  fi
}

elapsed_ms() {
  local t0="$1" t1="$2"
  local ms=$(( (10#$t1 - 10#$t0) / 1000 ))
  if [ "$ms" -lt 1 ]; then ms=1; fi
  printf '%s' "$ms"
}

# Walks the process's cgroup hierarchy from /proc/self/cgroup up to the mount
# root (cgroup v2 cpu.max and cgroup v1 cpu.cfs_quota_us/cpu.cfs_period_us) and
# prints the lowest positive CPU limit rounded up to whole workers (min 1), or
# empty string when unlimited / unavailable.
detect_cgroup_cpus() {
  local cg_root="${1:-/sys/fs/cgroup}"
  local proc_cgroup="${2:-/proc/self/cgroup}"
  local root="" rel="" dir="" quota="" period="" limit="" min_limit=""

  if [ -r "${cg_root}/cgroup.controllers" ] || [ -r "${cg_root}/cpu.max" ]; then
    root="$cg_root"
    if [ -r "$proc_cgroup" ]; then
      rel="$(awk -F: '$1 == "0" {sub(/^[^:]*:[^:]*:/, ""); print; exit}' "$proc_cgroup" 2>/dev/null || true)"
    fi
  elif [ -d "${cg_root}/cpu" ]; then
    root="${cg_root}/cpu"
    if [ -r "$proc_cgroup" ]; then
      rel="$(awk -F: '$2 ~ /(^|,)cpu(,|$)/ {sub(/^[^:]*:[^:]*:/, ""); print; exit}' "$proc_cgroup" 2>/dev/null || true)"
    fi
  else
    return 0
  fi

  if [ -n "$rel" ] && [ -d "${root}${rel%/}" ]; then
    dir="${root}${rel%/}"
  else
    dir="$root"
  fi

  while :; do
    quota=""
    period=""
    if [ -r "${dir}/cpu.max" ]; then
      read -r quota period < "${dir}/cpu.max" 2>/dev/null || true
    elif [ -r "${dir}/cpu.cfs_quota_us" ] && [ -r "${dir}/cpu.cfs_period_us" ]; then
      quota="$(cat "${dir}/cpu.cfs_quota_us" 2>/dev/null || true)"
      period="$(cat "${dir}/cpu.cfs_period_us" 2>/dev/null || true)"
    fi
    if [[ "${quota:-}" =~ ^[0-9]+$ ]] && [[ "${period:-}" =~ ^[0-9]+$ ]] && [ "$quota" -gt 0 ] && [ "$period" -gt 0 ]; then
      limit=$(( (quota + period - 1) / period ))
      if [ "$limit" -lt 1 ]; then limit=1; fi
      if [ -z "$min_limit" ] || [ "$limit" -lt "$min_limit" ]; then
        min_limit="$limit"
      fi
    fi
    if [ "$dir" = "$root" ] || [[ "$dir" != "$root"/* ]]; then
      break
    fi
    dir="${dir%/*}"
  done

  printf '%s' "$min_limit"
}

# Explicit parallel worker count: the tier's vCPU count capped at the cgroup
# CPU limit when one exists (minimum 1).
compute_parallel_workers() {
  local tier_vcpus="$1" cgroup_cpus="${2:-}"
  local workers="$tier_vcpus"
  if [ -n "$cgroup_cpus" ] && [[ "$cgroup_cpus" =~ ^[0-9]+$ ]] && [ "$cgroup_cpus" -ge 1 ] && [ "$cgroup_cpus" -lt "$workers" ]; then
    workers="$cgroup_cpus"
  fi
  if [ "$workers" -lt 1 ]; then workers=1; fi
  printf '%s' "$workers"
}

# Runs a command with a wall-clock timeout in seconds. Returns 124 on timeout.
# Distinguishes SIGKILL-after-timeout (elapsed >= limit) from early OOM kill (137).
TIMEOUT_STYLE=""
detect_timeout_style() {
  if [ -n "$TIMEOUT_STYLE" ]; then return 0; fi
  if ! command -v timeout >/dev/null 2>&1; then
    TIMEOUT_STYLE="bash"
  elif timeout --version >/dev/null 2>&1; then
    TIMEOUT_STYLE="gnu"
  elif timeout -k 1 1 true >/dev/null 2>&1; then
    TIMEOUT_STYLE="busybox-k"
  else
    TIMEOUT_STYLE="basic"
  fi
}

read_pgid() {
  local pid="${1:-$$}" stat=""
  if [ -r "/proc/$pid/stat" ]; then
    IFS= read -r stat < "/proc/$pid/stat" 2>/dev/null || true
    if [ -n "$stat" ]; then
      stat="${stat##*) }"
      set -- $stat
      printf '%s' "${3:-}"
      return 0
    fi
  fi
  if command -v ps >/dev/null 2>&1; then
    ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' \t' || true
  fi
}

run_with_timeout() {
  local limit_sec="$1"
  shift
  detect_timeout_style

  local t_start t_end elapsed_s rc=0 child_file=""
  t_start="$(now_us)"

  case "$TIMEOUT_STYLE" in
    gnu|busybox-k|basic)
      local cmd_pid=0
      case "$TIMEOUT_STYLE" in
        gnu)
          timeout --kill-after=10 "$limit_sec" "$@" 9>&- &
          ;;
        busybox-k)
          timeout -k 10 "$limit_sec" "$@" 9>&- &
          ;;
        basic)
          timeout "$limit_sec" "$@" 9>&- &
          ;;
      esac
      cmd_pid=$!
      if [ -n "${BENCH_ACTIVE_PID_FILE:-}" ]; then
        child_file="${BENCH_ACTIVE_PID_FILE}.child"
        printf '%s\n' "$cmd_pid" > "$child_file" 2>/dev/null || true
      fi
      wait "$cmd_pid" || rc=$?
      [ -n "$child_file" ] && rm -f "$child_file"
      ;;
    bash)
      local marker
      marker="$(mktemp "${TMPDIR:-/tmp}/cpu-rw-to.XXXXXX")"
      rm -f "$marker"
      "$@" 9>&- &
      local cmd_pid=$!
      if [ -n "${BENCH_ACTIVE_PID_FILE:-}" ]; then
        child_file="${BENCH_ACTIVE_PID_FILE}.child"
        printf '%s\n' "$cmd_pid" > "$child_file" 2>/dev/null || true
      fi
      (
        sleep "$limit_sec"
        : > "$marker"
        kill -TERM "$cmd_pid" 2>/dev/null || true
        sleep 5
        kill -KILL "$cmd_pid" 2>/dev/null || true
      ) 9>&- &
      local watch_pid=$!
      wait "$cmd_pid" || rc=$?
      [ -n "$child_file" ] && rm -f "$child_file"
      kill "$watch_pid" 2>/dev/null || true
      wait "$watch_pid" 2>/dev/null || true
      if [ -e "$marker" ]; then
        rm -f "$marker"
        return 124
      fi
      return "$rc"
      ;;
  esac

  if [ "$rc" -eq 124 ]; then
    return 124
  fi
  if [ "$rc" -eq 137 ] || [ "$rc" -eq 143 ]; then
    t_end="$(now_us)"
    elapsed_s=$(( (10#$t_end - 10#$t_start) / 1000000 ))
    if [ "$elapsed_s" -ge "$limit_sec" ]; then
      return 124
    fi
  fi
  return "$rc"
}

# Sum non-loopback RX and TX bytes from /proc/net/dev (prints "rx tx").
net_bytes() {
  if [ -r /proc/net/dev ]; then
    awk '
      NR > 2 {
        gsub(/^[ \t]+/, "", $0)
        split($0, a, ":")
        iface = a[1]
        if (iface == "lo") next
        split(a[2], f, /[ \t]+/)
        off = (f[1] == "" ? 1 : 0)
        rx += f[1 + off]
        tx += f[9 + off]
      }
      END { printf "%.0f %.0f\n", rx + 0, tx + 0 }
    ' /proc/net/dev
  else
    printf '0 0\n'
  fi
}

cleanup_bench_lock() {
  local terminate_child="${1:-0}" cpid="" cpgid="" my_pgid=""
  if [ "$terminate_child" -eq 1 ] && [ -n "${BENCH_ACTIVE_PID_FILE:-}" ] && [ -r "${BENCH_ACTIVE_PID_FILE}.child" ]; then
    read -r cpid < "${BENCH_ACTIVE_PID_FILE}.child" 2>/dev/null || true
    if [[ "$cpid" =~ ^[0-9]+$ ]] && [ "$cpid" -gt 1 ]; then
      cpgid="$(read_pgid "$cpid")"
      my_pgid="$(read_pgid "$$")"
      if [[ "$cpgid" =~ ^[0-9]+$ ]] && [ "$cpgid" -gt 1 ] && [ "$cpgid" != "$my_pgid" ]; then
        kill -TERM "-$cpgid" 2>/dev/null || true
        kill -KILL "-$cpgid" 2>/dev/null || true
      elif [ "$cpid" != "$my_pgid" ]; then
        kill -TERM "-$cpid" "$cpid" 2>/dev/null || true
        kill -KILL "-$cpid" "$cpid" 2>/dev/null || true
      else
        kill -TERM "$cpid" 2>/dev/null || true
      fi
    fi
  fi
  [ -n "${BENCH_ACTIVE_PID_FILE:-}" ] && rm -f "$BENCH_ACTIVE_PID_FILE" "${BENCH_ACTIVE_PID_FILE}.child"
  [ -n "${BENCH_ACTIVE_LOCK_FILE:-}" ] && rm -f "$BENCH_ACTIVE_LOCK_FILE"
  exec 9>&- 2>/dev/null || true
}

record_bench_pidfile() {
  local pid_file="$1" pgid=""
  pgid="$(read_pgid "$$")"
  BENCH_ACTIVE_PID_FILE="$pid_file"
  printf '%s %s\n' "$$" "${pgid:-}" > "$pid_file" 2>/dev/null || true
}

install_bench_lock_traps() {
  trap 'cleanup_bench_lock 0' EXIT
  trap 'cleanup_bench_lock 1; exit 130' INT
  trap 'cleanup_bench_lock 1; exit 143' TERM
}

# Acquire an exclusive non-blocking lock so overlapping retries cannot race on $WORK or $RESULTS.
acquire_bench_lock() {
  local lock_file="${1:-/tmp/cpu-real-workloads.lock}"
  local pid_file="${2:-${BENCH_PID_FILE:-${lock_file%.lock}.pid}}"
  if command -v flock >/dev/null 2>&1; then
    exec 9>>"$lock_file"
    if ! flock -n 9; then
      exec 9>&- 2>/dev/null || true
      return 1
    fi
    printf '%s\n' "$$" > "$lock_file"
    record_bench_pidfile "$pid_file"
    install_bench_lock_traps
    return 0
  fi
  if ( set -o noclobber; printf '%s\n' "$$" > "$lock_file" ) 2>/dev/null; then
    BENCH_ACTIVE_LOCK_FILE="$lock_file"
    record_bench_pidfile "$pid_file"
    install_bench_lock_traps
    return 0
  fi
  local existing_pid=""
  existing_pid="$(cat "$lock_file" 2>/dev/null || true)"
  if [ -n "$existing_pid" ] && ! kill -0 "$existing_pid" 2>/dev/null; then
    rm -f "$lock_file"
    if ( set -o noclobber; printf '%s\n' "$$" > "$lock_file" ) 2>/dev/null; then
      BENCH_ACTIVE_LOCK_FILE="$lock_file"
      record_bench_pidfile "$pid_file"
      install_bench_lock_traps
      return 0
    fi
  fi
  return 1
}

# Allow unit tests to source helper functions without executing the benchmark.
if [ "${BENCH_LIB_ONLY:-0}" = "1" ]; then
  return 0 2>/dev/null || exit 0
fi

LOCK_FILE="${BENCH_LOCK_FILE:-/tmp/cpu-real-workloads.lock}"
if ! acquire_bench_lock "$LOCK_FILE"; then
  printf 'BENCH_ERROR\tsetup\tconcurrent_run_active\n' >&2
  exit 1
fi

RESULTS=/tmp/cpu-real-workloads-results.txt
: > "$RESULTS"
out() { printf "$@" | tee -a "$RESULTS"; }
err() { printf "$@" | tee -a "$RESULTS" >&2; }

WORK="${BENCH_WORK_DIR:-/tmp/cpu-real-workloads}"
ITERATIONS="${BENCH_ITERATIONS:-3}"
WORKLOAD_TIMEOUT_SEC="${BENCH_WORKLOAD_TIMEOUT_SEC:-120}"
DOWNLOAD_TIMEOUT_SEC="${BENCH_DOWNLOAD_TIMEOUT_SEC:-180}"

BUNDLE_TAG="${BENCH_BUNDLE_TAG:-cpu-real-workloads-v1}"
BUNDLE_BASE_URL="${BENCH_BUNDLE_BASE_URL:-https://github.com/computesdk/benchmarks/releases/download/${BUNDLE_TAG}}"
DEFAULT_SHA256_X64="4c97537d7b16945583f47d93bd7605081fe3ea5c20960147c443d38fc3ae7133"
DEFAULT_SHA256_ARM64="40269c1eb35732dd2fd8005f0ace0b00067d9ab606e865279b04fba2823e4728"

VITEST_VERSION="4.1.10"
PYTEST_VERSION="8.3.5"
ZSTD_LEVEL=14
ZSTD_CORPUS_BYTES=134217728
ZSTD_EXPECTED_OUT_BYTES=43625122

# Suppress background telemetry, update checks, and inherited test runner flags.
export CI=true
export DO_NOT_TRACK=1
export NO_UPDATE_NOTIFIER=1
export NPM_CONFIG_UPDATE_NOTIFIER=false
export NPM_CONFIG_FUND=false
export NPM_CONFIG_AUDIT=false
export VITEST_DISABLE_UPDATE_CHECK=1
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
export UV_NO_SYNC=1
export PYTHONDONTWRITEBYTECODE=1
unset PYTEST_ADDOPTS NODE_OPTIONS VITEST_MAX_THREADS VITEST_MIN_THREADS || true

if ! [[ "$ITERATIONS" =~ ^[0-9]+$ ]] || [ "$ITERATIONS" -lt 1 ]; then
  err 'BENCH_ERROR\tsetup\tinvalid_iterations_%s\n' "$ITERATIONS"
  exit 1
fi
if ! [[ "$WORKLOAD_TIMEOUT_SEC" =~ ^[0-9]+$ ]] || [ "$WORKLOAD_TIMEOUT_SEC" -lt 1 ]; then
  err 'BENCH_ERROR\tsetup\tinvalid_workload_timeout_%s\n' "$WORKLOAD_TIMEOUT_SEC"
  exit 1
fi
if ! [[ "$DOWNLOAD_TIMEOUT_SEC" =~ ^[0-9]+$ ]] || [ "$DOWNLOAD_TIMEOUT_SEC" -lt 1 ]; then
  err 'BENCH_ERROR\tsetup\tinvalid_download_timeout_%s\n' "$DOWNLOAD_TIMEOUT_SEC"
  exit 1
fi

# Architecture selection — identical workloads & commands on x86_64 and arm64.
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)
    BUNDLE_ARCH="linux-x64"
    ARCH_DEFAULT_SHA="${BENCH_BUNDLE_SHA256_X64:-$DEFAULT_SHA256_X64}"
    ;;
  aarch64|arm64)
    BUNDLE_ARCH="linux-arm64"
    ARCH_DEFAULT_SHA="${BENCH_BUNDLE_SHA256_ARM64:-$DEFAULT_SHA256_ARM64}"
    ;;
  *)
    err 'BENCH_ERROR\tsetup\tunsupported_arch_%s\n' "$ARCH"
    exit 1
    ;;
esac

BUNDLE_FILENAME="${BUNDLE_TAG}-${BUNDLE_ARCH}.tar.gz"
BUNDLE_URL="${BENCH_BUNDLE_URL:-${BUNDLE_BASE_URL%/}/${BUNDLE_FILENAME}}"
BUNDLE_SHA256="${BENCH_BUNDLE_SHA256:-$ARCH_DEFAULT_SHA}"

if ! [[ "$BUNDLE_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
  err 'BENCH_ERROR\tsetup\tinvalid_bundle_sha256_config\n'
  exit 1
fi

# Verify core host utilities needed for untimed setup.
SHA256_CMD=""
if command -v sha256sum >/dev/null 2>&1; then
  SHA256_CMD="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  SHA256_CMD="shasum -a 256"
else
  err 'BENCH_ERROR\tsetup\tno_sha256_tool\n'
  exit 1
fi

verify_sha256() {
  local file="$1" expected="$2" actual
  actual="$($SHA256_CMD "$file" | awk '{print $1}')"
  if [ "$actual" != "$expected" ]; then
    err 'BENCH_ERROR\tsetup\tsha256_mismatch_%s_got_%s\n' "$(basename "$file")" "$actual"
    return 1
  fi
}

download_tool() {
  if command -v curl >/dev/null 2>&1; then
    printf 'curl'
  elif command -v wget >/dev/null 2>&1; then
    printf 'wget'
  else
    printf ''
  fi
}

NEED_NET_TOOL=1
if [ -n "${BENCH_BUNDLE_FILE:-}" ]; then
  NEED_NET_TOOL=0
fi

DL_TOOL="$(download_tool)"
if { [ "$NEED_NET_TOOL" -eq 1 ] && [ -z "$DL_TOOL" ]; } || ! command -v tar >/dev/null 2>&1 || ! command -v gzip >/dev/null 2>&1; then
  if [ "$NEED_NET_TOOL" -eq 1 ]; then
    if command -v apt-get >/dev/null 2>&1; then
      DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates curl tar gzip >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y -q ca-certificates curl tar gzip >/dev/null 2>&1 || true
    elif command -v apk >/dev/null 2>&1; then
      apk add --no-cache -q ca-certificates curl tar gzip >/dev/null 2>&1 || true
    fi
    DL_TOOL="$(download_tool)"
  fi
fi
if [ "$NEED_NET_TOOL" -eq 1 ] && [ -z "$DL_TOOL" ]; then
  err 'BENCH_ERROR\tsetup\tmissing_curl_or_wget\n'
  exit 1
fi
if ! command -v tar >/dev/null 2>&1 || ! command -v gzip >/dev/null 2>&1; then
  err 'BENCH_ERROR\tsetup\tmissing_tar_or_gzip\n'
  exit 1
fi

# Detect observed CPU count (nproc honors cpuset affinity) and cgroup v2/v1 CPU
# quota limit across the full cgroup hierarchy.
NPROC_RAW=""
if command -v nproc >/dev/null 2>&1; then
  NPROC_RAW="$(nproc)"
fi
if [ -z "${NPROC_RAW:-}" ] || ! [[ "$NPROC_RAW" =~ ^[0-9]+$ ]] || [ "$NPROC_RAW" -lt 1 ]; then
  NPROC_RAW="$(getconf _NPROCESSORS_ONLN 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null || echo 1)"
fi

CGROUP_CPUS="$(detect_cgroup_cpus)"
USABLE_CPUS="$NPROC_RAW"
if [ -n "$CGROUP_CPUS" ] && [ "$CGROUP_CPUS" -lt "$USABLE_CPUS" ]; then
  USABLE_CPUS="$CGROUP_CPUS"
fi

TIER_VCPUS="${BENCH_TIER_VCPUS:-$USABLE_CPUS}"
if ! [[ "$TIER_VCPUS" =~ ^[0-9]+$ ]] || [ "$TIER_VCPUS" -lt 1 ]; then
  err 'BENCH_ERROR\tsetup\tinvalid_tier_vcpus_%s\n' "$TIER_VCPUS"
  exit 1
fi

PARALLEL_WORKERS="$(compute_parallel_workers "$TIER_VCPUS" "$CGROUP_CPUS")"

# Detect memory honoring cgroup v2/v1 limits when lower than /proc/meminfo.
MEM_KIB="$(grep -m1 '^MemTotal:' /proc/meminfo 2>/dev/null | awk '{print $2}' || echo 0)"
CGROUP_MEM_BYTES=""
if [ -r /sys/fs/cgroup/memory.max ]; then
  CGROUP_MEM_BYTES="$(cat /sys/fs/cgroup/memory.max 2>/dev/null || true)"
elif [ -r /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
  CGROUP_MEM_BYTES="$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || true)"
fi
if [[ "${CGROUP_MEM_BYTES:-}" =~ ^[0-9]+$ ]] && [ "$CGROUP_MEM_BYTES" -gt 0 ]; then
  CGROUP_MEM_KIB=$(( CGROUP_MEM_BYTES / 1024 ))
  if [ "$MEM_KIB" -eq 0 ] || [ "$CGROUP_MEM_KIB" -lt "$MEM_KIB" ]; then
    MEM_KIB="$CGROUP_MEM_KIB"
  fi
fi

# Emit hardware & environment metadata.
model="$(grep -m1 -E '^(model name|Model|cpu model)\b' /proc/cpuinfo 2>/dev/null | cut -d: -f2- | xargs || true)"
[ -z "${model:-}" ] && model="$ARCH"
out 'BENCH_META\tcpu_model\t%s\n' "$model"
out 'BENCH_META\tarchitecture\t%s\n' "$ARCH"
out 'BENCH_META\tkernel\t%s\n' "$(uname -sr)"
out 'BENCH_META\tnproc_raw\t%s\n' "$NPROC_RAW"
out 'BENCH_META\tcgroup_cpus\t%s\n' "${CGROUP_CPUS:-none}"
out 'BENCH_META\tusable_cpus\t%s\n' "$USABLE_CPUS"
out 'BENCH_META\tlogical_cpus\t%s\n' "$USABLE_CPUS"
out 'BENCH_META\ttier_vcpus\t%s\n' "$TIER_VCPUS"
out 'BENCH_META\tparallel_workers\t%s\n' "$PARALLEL_WORKERS"
out 'BENCH_META\tmemory_kib\t%s\n' "$MEM_KIB"
out 'BENCH_META\titerations\t%s\n' "$ITERATIONS"
out 'BENCH_META\tworkload_timeout_sec\t%s\n' "$WORKLOAD_TIMEOUT_SEC"
out 'BENCH_META\tbundle_tag\t%s\n' "$BUNDLE_TAG"
out 'BENCH_META\tbundle_arch\t%s\n' "$BUNDLE_ARCH"
out 'BENCH_META\tzstd_level\t%s\n' "$ZSTD_LEVEL"
out 'BENCH_META\tzstd_corpus_bytes\t%s\n' "$ZSTD_CORPUS_BYTES"

# ==============================================================================
# UNTIMED SETUP — SINGLE BUNDLE DOWNLOAD + SINGLE SHA-256 CHECK + EXTRACT
# ==============================================================================
setup_t0="$(now_us)"
rm -rf "$WORK"
mkdir -p "$WORK"
cd "$WORK"

dl_t0="$(now_us)"
REMOVE_ARCHIVE=0
if [ -n "${BENCH_BUNDLE_FILE:-}" ]; then
  if [ ! -r "$BENCH_BUNDLE_FILE" ]; then
    err 'BENCH_ERROR\tsetup\tmissing_local_bundle_%s\n' "$BENCH_BUNDLE_FILE"
    exit 1
  fi
  BUNDLE_ARCHIVE="$BENCH_BUNDLE_FILE"
else
  BUNDLE_ARCHIVE="$WORK/${BUNDLE_FILENAME}"
  REMOVE_ARCHIVE=1
  if [ "$DL_TOOL" = "curl" ]; then
    if ! curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 30 --max-time "$DOWNLOAD_TIMEOUT_SEC" "$BUNDLE_URL" -o "$BUNDLE_ARCHIVE"; then
      err 'BENCH_ERROR\tsetup\tbundle_download_failed\n'
      exit 1
    fi
  else
    if ! wget -q --tries=3 --timeout=30 "$BUNDLE_URL" -O "$BUNDLE_ARCHIVE"; then
      err 'BENCH_ERROR\tsetup\tbundle_download_failed\n'
      exit 1
    fi
  fi
fi
dl_t1="$(now_us)"

if ! verify_sha256 "$BUNDLE_ARCHIVE" "$BUNDLE_SHA256"; then
  exit 1
fi
out 'BENCH_META\tbundle_sha256\t%s\n' "$BUNDLE_SHA256"

extract_t0="$(now_us)"
if ! tar -xzf "$BUNDLE_ARCHIVE" -C "$WORK"; then
  err 'BENCH_ERROR\tsetup\tbundle_extract_failed\n'
  exit 1
fi
if [ "$REMOVE_ARCHIVE" -eq 1 ]; then
  rm -f "$BUNDLE_ARCHIVE"
fi
extract_t1="$(now_us)"

BUNDLE_DIR="$WORK/bundle"
NODE_BIN_DIR="$BUNDLE_DIR/node/bin"
NODE_BIN="$NODE_BIN_DIR/node"
UV_BIN="$BUNDLE_DIR/uv/uv"
PYTHON_BIN="$BUNDLE_DIR/sqlglot-venv/bin/python"
KYSELY_DIR="$BUNDLE_DIR/kysely"
ES_TOOLKIT_DIR="$BUNDLE_DIR/es-toolkit"
SQLGLOT_DIR="$BUNDLE_DIR/sqlglot"
TSC_JS="$BUNDLE_DIR/kysely-deps/node_modules/typescript/bin/tsc"
VITEST_JS="$BUNDLE_DIR/est-deps/node_modules/vitest/vitest.mjs"
ZSTD_JS="$BUNDLE_DIR/zstd-bench.mjs"
CORPUS_BIN="$BUNDLE_DIR/corpus.bin"

for required in "$NODE_BIN" "$PYTHON_BIN" "$TSC_JS" "$VITEST_JS" "$ZSTD_JS" "$CORPUS_BIN"; do
  if [ ! -e "$required" ]; then
    err 'BENCH_ERROR\tsetup\tbundle_missing_%s\n' "$(basename "$required")"
    exit 1
  fi
done

# Relocate virtualenv pyvenv.cfg home path to this extraction directory.
if [ -r "$BUNDLE_DIR/cpython-bin-relpath.txt" ] && [ -w "$BUNDLE_DIR/sqlglot-venv/pyvenv.cfg" ]; then
  rel_bin="$(tr -d '\r\n' < "$BUNDLE_DIR/cpython-bin-relpath.txt")"
  sed "s|^home = .*|home = ${BUNDLE_DIR}/${rel_bin}|" "$BUNDLE_DIR/sqlglot-venv/pyvenv.cfg" > "$BUNDLE_DIR/sqlglot-venv/pyvenv.cfg.tmp"
  mv -f "$BUNDLE_DIR/sqlglot-venv/pyvenv.cfg.tmp" "$BUNDLE_DIR/sqlglot-venv/pyvenv.cfg"
fi

export PATH="$NODE_BIN_DIR:$BUNDLE_DIR/uv:$BUNDLE_DIR/sqlglot-venv/bin:$PATH"
export UV_PYTHON_INSTALL_DIR="$BUNDLE_DIR/uv-python"

setup_t1="$(now_us)"
out 'BENCH_META\tbundle_download_ms\t%s\n' "$(elapsed_ms "$dl_t0" "$dl_t1")"
out 'BENCH_META\tbundle_extract_ms\t%s\n' "$(elapsed_ms "$extract_t0" "$extract_t1")"
out 'BENCH_META\tsetup_ms\t%s\n' "$(elapsed_ms "$setup_t0" "$setup_t1")"
out 'BENCH_META\tnode_version\t%s\n' "$("$NODE_BIN" -v)"
if [ -x "$UV_BIN" ]; then
  out 'BENCH_META\tuv_version\t%s\n' "$("$UV_BIN" --version | awk '{print $2}')"
fi
out 'BENCH_META\tpython_version\t%s\n' "$("$PYTHON_BIN" --version | awk '{print $2}')"
out 'BENCH_META\ttsc_version\t%s\n' "$("$NODE_BIN" "$TSC_JS" --version | awk '{print $2}')"
out 'BENCH_META\tvitest_version\t%s\n' "$VITEST_VERSION"
out 'BENCH_META\tpytest_version\t%s\n' "$PYTEST_VERSION"

# ==============================================================================
# WORKLOAD DEFINITIONS (ZERO NETWORK, EXPLICIT WORKER COUNTS, PER-WORKLOAD CAP)
# ==============================================================================
# Pure-CPU, zero-wall-clock-timer subset of es-toolkit (195 spec files, 2,304 tests).
EST_DIRS=(
  src/compat/array
  src/compat/object
  src/compat/string
  src/compat/math
)

# 100% pure-Python sqlglot test modules (1,164 tests across core parser,
# transpiler, generator, tokens, lineage, diff, schema, serde, transforms, and
# 32 SQL dialects).
SQLGLOT_TESTS=(
  tests/test_parser.py
  tests/test_transpile.py
  tests/test_generator.py
  tests/test_tokens.py
  tests/test_lineage.py
  tests/test_diff.py
  tests/test_schema.py
  tests/test_serde.py
  tests/test_transforms.py
  tests/test_anonymize.py
  tests/test_errors.py
  tests/test_helper.py
  tests/test_jsonpath.py
  tests/test_time.py
  tests/test_typing.py
  tests/dialects
)

run_tsc_single() {
  (cd "$KYSELY_DIR" && run_with_timeout "$WORKLOAD_TIMEOUT_SEC" "$NODE_BIN" "$TSC_JS" --noEmit >/dev/null)
}

run_vitest_single() {
  (cd "$ES_TOOLKIT_DIR" && run_with_timeout "$WORKLOAD_TIMEOUT_SEC" "$NODE_BIN" "$VITEST_JS" run --pool=forks --maxWorkers=1 --reporter=dot "${EST_DIRS[@]}" >/dev/null)
}

run_vitest_multi() {
  (cd "$ES_TOOLKIT_DIR" && run_with_timeout "$WORKLOAD_TIMEOUT_SEC" "$NODE_BIN" "$VITEST_JS" run --pool=forks --maxWorkers="$PARALLEL_WORKERS" --reporter=dot "${EST_DIRS[@]}" >/dev/null)
}

run_pytest_single() {
  (cd "$SQLGLOT_DIR" && PYTHONPATH=. run_with_timeout "$WORKLOAD_TIMEOUT_SEC" "$PYTHON_BIN" -m pytest -q --tb=short -n 0 -o cache_dir="$WORK/pytest-cache-s" \
    --ignore=tests/dialects/test_bigquery.py --ignore=tests/dialects/test_dialect.py \
    -k "not test_max_nodes and not test_generator_memory" \
    "${SQLGLOT_TESTS[@]}" >/dev/null)
}

run_pytest_multi() {
  (cd "$SQLGLOT_DIR" && PYTHONPATH=. run_with_timeout "$WORKLOAD_TIMEOUT_SEC" "$PYTHON_BIN" -m pytest -q --tb=short -n "$PARALLEL_WORKERS" -o cache_dir="$WORK/pytest-cache-m" \
    --ignore=tests/dialects/test_bigquery.py --ignore=tests/dialects/test_dialect.py \
    -k "not test_max_nodes and not test_generator_memory" \
    "${SQLGLOT_TESTS[@]}" >/dev/null)
}

LAST_ZSTD_OUT_BYTES=""
run_zstd_bench() {
  local workers="$1" zstd_out="" parsed_bytes=""
  zstd_out="$(run_with_timeout "$WORKLOAD_TIMEOUT_SEC" "$NODE_BIN" "$ZSTD_JS" "$ZSTD_LEVEL" "$workers" "$CORPUS_BIN" "$ZSTD_EXPECTED_OUT_BYTES")" || return $?
  parsed_bytes="$(printf '%s\n' "$zstd_out" | awk -F= '/^ZSTD_OUT_BYTES=/{val=$2} END{print val}')"
  if [[ "$parsed_bytes" =~ ^[0-9]+$ ]]; then
    LAST_ZSTD_OUT_BYTES="$parsed_bytes"
    return 0
  fi
  LAST_ZSTD_OUT_BYTES=""
  return 1
}

run_zstd_single() {
  run_zstd_bench 1
}

run_zstd_multi() {
  run_zstd_bench "$PARALLEL_WORKERS"
}

if [ "$PARALLEL_WORKERS" -le 1 ]; then
  # On 1-vCPU tiers (PARALLEL_WORKERS=1), *_multi uses 1 worker and is identical
  # to *_single; skip duplicate execution and emit the _single sample for both.
  WORKLOADS=(
    tsc_single
    vitest_single
    pytest_single
    zstd_single
  )
else
  WORKLOADS=(
    tsc_single
    vitest_single
    vitest_multi
    pytest_single
    pytest_multi
    zstd_single
    zstd_multi
  )
fi

# ==============================================================================
# UNTIMED WARM-UP (1 PASS PER WORKLOAD)
# ==============================================================================
for w in "${WORKLOADS[@]}"; do
  rc=0
  "run_${w}" || rc=$?
  if [ "$rc" -eq 124 ]; then
    err 'BENCH_ERROR\twarmup_%s\ttimeout_after_%ss\n' "$w" "$WORKLOAD_TIMEOUT_SEC"
    exit 1
  elif [ "$rc" -ne 0 ]; then
    err 'BENCH_ERROR\twarmup_%s\tworkload_failed_exit_%s\n' "$w" "$rc"
    exit 1
  fi
done

# ==============================================================================
# TIMED ITERATIONS (ZERO NETWORK)
# ==============================================================================
read -r net_rx0 net_tx0 <<< "$(net_bytes)"

for iter in $(seq 1 "$ITERATIONS"); do
  for w in "${WORKLOADS[@]}"; do
    t0="$(now_us)"
    rc=0
    "run_${w}" || rc=$?
    if [ "$rc" -eq 124 ]; then
      err 'BENCH_ERROR\t%s\titer_%s_timeout_after_%ss\n' "$w" "$iter" "$WORKLOAD_TIMEOUT_SEC"
      exit 1
    elif [ "$rc" -ne 0 ]; then
      err 'BENCH_ERROR\t%s\titer_%s_failed_exit_%s\n' "$w" "$iter" "$rc"
      exit 1
    fi
    t1="$(now_us)"
    ms="$(elapsed_ms "$t0" "$t1")"
    out 'BENCH_ITER\t%s\t%s\t%s\n' "$w" "$iter" "$ms"
    if [ "$PARALLEL_WORKERS" -le 1 ] && [ "$w" != "tsc_single" ]; then
      out 'BENCH_ITER\t%s\t%s\t%s\n' "${w%_single}_multi" "$iter" "$ms"
    fi
  done
done

read -r net_rx1 net_tx1 <<< "$(net_bytes)"
net_rx_delta=$(( net_rx1 >= net_rx0 ? net_rx1 - net_rx0 : 0 ))
net_tx_delta=$(( net_tx1 >= net_tx0 ? net_tx1 - net_tx0 : 0 ))
net_total_delta=$(( net_rx_delta + net_tx_delta ))

out 'BENCH_META\tzstd_out_bytes\t%s\n' "$LAST_ZSTD_OUT_BYTES"
out 'BENCH_META\ttimed_net_rx_bytes\t%s\n' "$net_rx_delta"
out 'BENCH_META\ttimed_net_tx_bytes\t%s\n' "$net_tx_delta"
out 'BENCH_META\ttimed_net_bytes\t%s\n' "$net_total_delta"
out 'BENCH_DONE\n'
