#!/usr/bin/env bash
# Cold OpenCode clone/install/typecheck benchmark for a fresh VM or sandbox.
# Supports Linux (apt, dnf, apk) and macOS (Darwin) on x86_64 or arm64/aarch64.

set -euo pipefail

REPO_URL="${BENCH_REPO_URL:-https://github.com/anomalyco/opencode.git}"
COMMIT="${BENCH_COMMIT:-08fb47373509ba64b13441061314eeacf4264f51}"
BUN_VERSION="${BENCH_BUN_VERSION:-1.3.14}"
NODE_VERSION="${BENCH_NODE_VERSION:-24.14.1}"
# Oldest preinstalled Node.js to keep; older ones are replaced by NODE_VERSION.
MIN_NODE_VERSION="${BENCH_MIN_NODE_VERSION:-22.19.0}"
ROOT="${BENCH_ROOT:-/tmp/opencode-provider-benchmark}"
KEEP_ROOT="${BENCH_KEEP_ROOT:-false}"
PROVIDER="${BENCH_PROVIDER:-unknown}"
REGION="${BENCH_REGION:-unknown}"

# Detect OS and architecture for Node.js and Bun downloads.
OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS" in
  Linux)
    BUN_OS="linux"
    case "$ARCH" in
      x86_64)
        NODE_ARCH="linux-x64"
        BUN_ARCH="x64"
        BUN_BASELINE_SUFFIX="-baseline"
        ;;
      aarch64|arm64)
        NODE_ARCH="linux-arm64"
        BUN_ARCH="aarch64"
        BUN_BASELINE_SUFFIX=""
        ;;
      *)
        printf 'BENCH_ERROR\tprepare\tunsupported_arch_%s\n' "$ARCH" >&2
        exit 1
        ;;
    esac
    ;;
  Darwin)
    BUN_OS="darwin"
    # Under Rosetta 2 on Apple Silicon, `uname -m` reports x86_64 even though
    # native arm64 binaries can run directly; switch to arm64 assets instead of
    # benchmarking translated x64 binaries.
    if [[ "$ARCH" == "x86_64" && "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" == "1" ]]; then
      ARCH="arm64"
    fi
    case "$ARCH" in
      x86_64)
        NODE_ARCH="darwin-x64"
        BUN_ARCH="x64"
        BUN_BASELINE_SUFFIX="-baseline"
        ;;
      aarch64|arm64)
        NODE_ARCH="darwin-arm64"
        BUN_ARCH="aarch64"
        BUN_BASELINE_SUFFIX=""
        ;;
      *)
        printf 'BENCH_ERROR\tprepare\tunsupported_arch_%s\n' "$ARCH" >&2
        exit 1
        ;;
    esac
    ;;
  *)
    printf 'BENCH_ERROR\tprepare\tunsupported_os_%s\n' "$OS" >&2
    exit 1
    ;;
esac

# Detect the C library on Linux. Alpine (and other minimal images) ship musl
# instead of glibc, and Bun publishes separate `-musl` release assets that must
# be used there — the default glibc binary segfaults on musl. Node.js has no
# official musl build, but Alpine images ship Node pre-installed, so prepare()
# reuses it.
BUN_MUSL_SUFFIX=""
if [[ "$OS" == "Linux" ]]; then
  if [ -f /lib/ld-musl-x86_64.so.1 ] || [ -f /lib/ld-musl-aarch64.so.1 ] || (ldd --version 2>&1 | grep -qi musl); then
    BUN_MUSL_SUFFIX="-musl"
  fi
fi

BUN_FILENAME="bun-${BUN_OS}-${BUN_ARCH}${BUN_MUSL_SUFFIX}${BUN_BASELINE_SUFFIX}.zip"
BUN_INTERNAL_PATH="bun-${BUN_OS}-${BUN_ARCH}${BUN_MUSL_SUFFIX}${BUN_BASELINE_SUFFIX}/bun"

# Detect the available package manager (apt-get on Debian/Ubuntu, dnf on
# RHEL/Fedora, apk on Alpine, or preinstalled toolchain on macOS).
PKG_MANAGER=""
if [[ "$OS" == "Darwin" ]]; then
  PKG_MANAGER="darwin"
elif command -v apt-get >/dev/null 2>&1; then
  PKG_MANAGER="apt"
elif command -v dnf >/dev/null 2>&1; then
  PKG_MANAGER="dnf"
elif command -v apk >/dev/null 2>&1; then
  PKG_MANAGER="apk"
else
  printf 'BENCH_ERROR\tprepare\tno_package_manager_found\n' >&2
  exit 1
fi

# Portable phase duration storage (compatible with macOS stock bash 3.2,
# which does not support `declare -A`).
set_phase_ms() {
  printf -v "PHASE_MS_$1" '%s' "$2"
}

get_phase_ms() {
  local var="PHASE_MS_$1"
  printf '%s' "${!var:-}"
}

# Return a nanosecond epoch timestamp. GNU coreutils `date` supports %N and
# yields a 19-digit value. BusyBox `date` (Alpine) and BSD `date` (macOS) do
# not expand %N; fall back to bash 5 EPOCHREALTIME, zsh/datetime, perl
# Time::HiRes, or python3 time_ns().
timestamp() {
  local ns
  ns="$(date +%s%N 2>/dev/null || true)"
  if [[ "$ns" == *[!0-9]* || ${#ns} -lt 19 ]]; then
    if [[ -n "${EPOCHREALTIME:-}" ]]; then
      local real="${EPOCHREALTIME/,/.}"
      local frac="${real#*.}000000000"
      ns="${real%.*}${frac:0:9}"
    elif command -v zsh >/dev/null 2>&1; then
      ns="$(LC_ALL=C zsh -f -c 'zmodload zsh/datetime; r=${EPOCHREALTIME/,/.}; f=${r#*.}000000000; printf "%s%s" "${r%.*}" "${f:0:9}"')"
    elif command -v perl >/dev/null 2>&1; then
      ns="$(LC_ALL=C perl -MTime::HiRes=time -e 'printf "%.0f", time()*1e9')"
    elif command -v python3 >/dev/null 2>&1; then
      ns="$(python3 -c 'import time; print(time.time_ns())')"
    fi
  fi
  printf '%s' "$ns"
}

phase() {
  local name="$1"
  shift
  local start end elapsed
  start="$(timestamp)"
  set +e
  "$@"
  local status=$?
  set -e
  end="$(timestamp)"
  elapsed="$(( (end - start) / 1000000 ))"
  set_phase_ms "$name" "$elapsed"
  printf 'BENCH_PHASE\t%s\t%s\n' "$name" "$elapsed"
  if [[ "$status" -ne 0 ]]; then printf 'BENCH_FAIL\t%s\n' "$name"; fi
  return "$status"
}

seconds() {
  awk -v milliseconds="${1:-0}" 'BEGIN { printf "%.3fs", milliseconds / 1000 }'
}

cpu_model() {
  if [[ "$OS" == "Darwin" ]]; then
    sysctl -n machdep.cpu.brand_string 2>/dev/null || printf 'Apple Silicon'
  else
    awk -F: '/model name/{gsub(/^[ \t]+/, "", $2); print $2; exit}' /proc/cpuinfo
  fi
}

memory_kib() {
  if [[ "$OS" == "Darwin" ]]; then
    sysctl -n hw.memsize | awk '{printf "%.0f", $1 / 1024}'
  else
    awk '/MemTotal/{print $2}' /proc/meminfo
  fi
}

memory_gib() {
  if [[ "$OS" == "Darwin" ]]; then
    sysctl -n hw.memsize | awk '{printf "%.2f GiB", $1 / 1073741824}'
  else
    awk '/MemTotal/{printf "%.2f GiB", $2 / 1048576}' /proc/meminfo
  fi
}

render_table() {
  local result="$1"
  local typecheck="—"
  local workload="—"
  local clone_ms install_ms typecheck_ms
  clone_ms="$(get_phase_ms clone)"
  install_ms="$(get_phase_ms install)"
  typecheck_ms="$(get_phase_ms typecheck)"
  if [[ -n "$typecheck_ms" ]]; then
    typecheck="$(seconds "$typecheck_ms")"
  fi
  if [[ "$result" == "✅" ]]; then
    workload="$(seconds "$(( ${clone_ms:-0} + ${install_ms:-0} + ${typecheck_ms:-0} ))")"
  elif [[ -n "$typecheck_ms" ]]; then
    typecheck="${typecheck} (failed)"
  fi
  local memory
  memory="$(memory_gib)"
  local model
  model="$(cpu_model)"
  printf '\n| Provider | CPU / RAM | Region / CPU | Clone | Install | Typecheck | Workload total | Result |\n'
  printf '|---|---|---|---:|---:|---:|---:|---|\n'
  printf '| **%s** | %s CPU / %s | %s, %s | %s | %s | %s | %s | %s |\n' \
    "$PROVIDER" \
    "$(getconf _NPROCESSORS_ONLN)" \
    "$memory" \
    "$REGION" \
    "$model" \
    "$(seconds "${clone_ms:-0}")" \
    "$(seconds "${install_ms:-0}")" \
    "$typecheck" \
    "$workload" \
    "$result"
}

LOCAL_NODE_PREFIX=""
USE_SUDO=false
apt_state=""
prepared_debian=false
if [[ "$OS" != Darwin && "$(id -u)" -ne 0 ]]; then
  if command -v sudo >/dev/null && { [[ "$PKG_MANAGER" != apt ]] || sudo -n -l >/dev/null 2>&1; }; then
    USE_SUDO=true
  elif [[ "$PKG_MANAGER" == apt ]]; then
    prepared_debian=true
  else
    printf 'BENCH_ERROR\tprepare\troot_or_sudo_required\n' >&2
    exit 1
  fi
fi

run_priv() {
  if [[ "$USE_SUDO" == "true" ]]; then
    sudo "$@"
  else
    "$@"
  fi
}

prepare() {
  case "$PKG_MANAGER" in
    darwin)
      local tool
      for tool in curl git unzip; do
        if ! command -v "$tool" >/dev/null 2>&1; then
          printf 'BENCH_ERROR\tprepare\tmissing_tool_%s\n' "$tool" >&2
          return 1
        fi
      done
      if ! xcode-select -p >/dev/null 2>&1; then
        printf 'BENCH_ERROR\tprepare\tmissing_xcode_command_line_tools\n' >&2
        return 1
      fi
      ;;
    apt)
      local apt=(run_priv env DEBIAN_FRONTEND=noninteractive apt-get)
      local install_options=()
      if [[ "$prepared_debian" == true ]]; then
        # Refresh signed indexes and run the same install resolution. A prepared
        # image passes only when dpkg has nothing to install or upgrade.
        apt_state="$(mktemp -d)" || return 1
        mkdir -p "$apt_state/lists/partial" "$apt_state/archives/partial" || return 1
        cp /var/lib/dpkg/status "$apt_state/status" || return 1
        apt+=(-o "Dir::State=$apt_state" -o "Dir::State::status=$apt_state/status"
              -o "Dir::Cache=$apt_state" -o "Dir::Log=$apt_state"
              -o 'Dir::Cache::pkgcache=' -o 'Dir::Cache::srcpkgcache=')
        install_options=(--no-download -o 'DPkg::Pre-Invoke::=/bin/false')
      fi
      "${apt[@]}" -o APT::Update::Error-Mode=any update -qq || return 1
      if ! "${apt[@]}" install -y -qq "${install_options[@]}" \
          bash build-essential ca-certificates curl git python3 python3-setuptools unzip; then
        [[ "$prepared_debian" != true ]] || printf 'BENCH_ERROR\tprepare\tdebian_image_requires_package_changes\n' >&2
        return 1
      fi
      ;;
    dnf)
      run_priv dnf makecache --quiet
      run_priv dnf install -y --allowerasing \
        bash gcc gcc-c++ make ca-certificates curl git python3 python3-setuptools unzip
      ;;
    apk)
      # build-base is Alpine's meta-package for gcc/g++/make/libc-dev.
      run_priv apk add --no-cache \
        bash build-base ca-certificates curl git python3 py3-setuptools unzip
      ;;
  esac

  # setuptools is optional - only needed for node-gyp native module compilation,
  # not for the clone/install/typecheck benchmark. Skip the check entirely.

  # Install the pinned Node.js when none is available or the preinstalled one is
  # older than MIN_NODE_VERSION. Some sandboxes (e.g. Vercel) ship a recent Node;
  # keep that. Older ones (E2B `base` ships 20.9) break the native-addon build:
  # `bunx node-gyp@latest` pulls undici 8, which needs Node >= 22.19.
  if ! node_is_recent_enough; then
    if [[ "$prepared_debian" == true ]]; then
      printf 'BENCH_ERROR\tprepare\tdebian_image_requires_compatible_node\n' >&2
      return 1
    fi
    local existing
    existing="$(node_version_string)"
    if [ -n "$existing" ]; then
      printf 'BENCH_META\tpreinstalled_node_version\t%s\n' "$existing"
    fi
    local archive="node-v${NODE_VERSION}-${NODE_ARCH}.tar.gz"
    local prefix
    if [[ "$OS" == "Darwin" && "$(id -u)" -ne 0 ]]; then
      prefix="${TMPDIR:-/tmp}/dax-bench-node-v${NODE_VERSION}-${NODE_ARCH}"
      LOCAL_NODE_PREFIX="$prefix"
    else
      prefix="/opt/node-v${NODE_VERSION}-${NODE_ARCH}"
    fi
    if ! curl -fsSL "https://nodejs.org/download/release/v${NODE_VERSION}/${archive}" -o "/tmp/${archive}"; then
      printf 'BENCH_ERROR\tprepare\tnode_download_failed\n' >&2
      return 1
    fi
    run_priv rm -rf "$prefix"
    run_priv mkdir -p "$prefix"
    if ! run_priv tar -xzf "/tmp/${archive}" --strip-components=1 -C "$prefix"; then
      printf 'BENCH_ERROR\tprepare\tnode_extract_failed\n' >&2
      return 1
    fi
    if [[ "$OS" != "Darwin" || "$(id -u)" -eq 0 ]]; then
      for executable in node npm npx corepack; do
        run_priv ln -sfn "$prefix/bin/$executable" "/usr/local/bin/$executable"
      done
    fi
    # A preinstalled node earlier in PATH (/usr/bin, nvm, ...) would still win
    # over the /usr/local/bin symlinks, so put the pinned one first.
    export PATH="$prefix/bin:$PATH"
    hash -r
  fi
  if ! command -v node >/dev/null 2>&1; then
    printf 'BENCH_ERROR\tprepare\tnode_not_found\n' >&2
    return 1
  fi
  if ! node_is_recent_enough; then
    printf 'BENCH_ERROR\tprepare\tnode_too_old_%s\n' "$(node_version_string)" >&2
    return 1
  fi
}

# Prints the active Node.js version without the leading "v" (e.g. 20.9.0), or
# nothing when node is missing or does not run.
node_version_string() {
  command -v node >/dev/null 2>&1 || return 0
  node --version 2>/dev/null | tr -d 'v\r' | head -n 1
}

# Succeeds when the active Node.js is >= MIN_NODE_VERSION. Pure shell integer
# comparison: busybox/minimal images may lack `sort -V`.
node_is_recent_enough() {
  local have
  have="$(node_version_string)"
  [ -n "$have" ] || return 1
  local IFS=.
  local -a h m
  read -r -a h <<<"$have"
  read -r -a m <<<"$MIN_NODE_VERSION"
  local i hv mv
  for i in 0 1 2; do
    hv="${h[$i]:-0}"; hv="${hv%%[!0-9]*}"; hv="${hv:-0}"
    mv="${m[$i]:-0}"
    if (( 10#$hv > 10#$mv )); then return 0; fi
    if (( 10#$hv < 10#$mv )); then return 1; fi
  done
  return 0
}

download_bun() {
  curl -fsSL \
    "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${BUN_FILENAME}" \
    -o "$ROOT/bun.zip"
}

unpack_bun() {
  unzip -q -j "$ROOT/bun.zip" "$BUN_INTERNAL_PATH" -d "$BUN_INSTALL/bin"
  chmod +x "$BUN_INSTALL/bin/bun"
}

clone_repo() {
  mkdir "$ROOT/repo"
  cd "$ROOT/repo"
  git init -q
  git remote add origin "$REPO_URL"
  git fetch -q --depth=1 origin "$COMMIT"
  git checkout -q --detach FETCH_HEAD
  test "$(git rev-parse HEAD)" = "$COMMIT"
}

install_dependencies() {
  cd "$ROOT/repo"
  bun install || return $?
  git diff --exit-code -- bun.lock package.json
}

typecheck() {
  cd "$ROOT/repo"
  bun typecheck
}

disk() {
  du -skx "$ROOT" | awk '{print $1 * 1024}'
}

clear_caches() {
  rm -rf "$ROOT"
  run_priv sync
  if [[ "$OS" == "Linux" ]] && run_priv sh -c 'echo 3 > /proc/sys/vm/drop_caches' 2>/dev/null; then
    printf 'BENCH_CACHE\tguest_page_cache\tdropped\n'
  else
    printf 'BENCH_CACHE\tguest_page_cache\tunavailable\n'
  fi
  printf 'BENCH_CACHE\tworkspace\tfresh\n'
  printf 'BENCH_CACHE\tbun\tempty\n'
  printf 'BENCH_CACHE\tturbo\tempty\n'
}

cleanup() {
  local status=$?
  [[ -z "$apt_state" ]] || rm -rf -- "$apt_state"
  if [[ "$KEEP_ROOT" != "true" ]]; then
    rm -rf "$ROOT"
    if [[ -n "$LOCAL_NODE_PREFIX" ]]; then
      rm -rf "$LOCAL_NODE_PREFIX"
    fi
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

# The workload is sized for 8 vCPUs. A sandbox that can use more would get an
# unfair speedup, so it fails before any timed phase. Usable CPUs are the CPUs
# this process may run on (nproc honors CPU affinity), lowered by a cgroup CPU
# quota when one is set (containers that see the host's CPUs but are throttled
# to fewer).
usable_cpus() {
  if [[ "$OS" == "Darwin" ]]; then
    sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN
    return
  fi
  local cpus quota period limit rel dir root
  cpus="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN)"
  # Every level from this process's cgroup up to the mount root can set a quota;
  # the lowest one applies. The process's cgroup is often below the mount root.
  if [[ -r /sys/fs/cgroup/cgroup.controllers ]]; then
    root=/sys/fs/cgroup
    rel="$(awk -F: '$1 == "0" {sub(/^[^:]*:[^:]*:/, ""); print; exit}' /proc/self/cgroup 2>/dev/null)"
  else
    root=/sys/fs/cgroup/cpu
    rel="$(awk -F: '$2 ~ /(^|,)cpu(,|$)/ {sub(/^[^:]*:[^:]*:/, ""); print; exit}' /proc/self/cgroup 2>/dev/null)"
  fi
  dir="$root${rel%/}"
  while :; do
    quota="" period=""
    if [[ -r "$dir/cpu.max" ]]; then
      read -r quota period < "$dir/cpu.max" || true
    elif [[ -r "$dir/cpu.cfs_quota_us" && -r "$dir/cpu.cfs_period_us" ]]; then
      quota="$(cat "$dir/cpu.cfs_quota_us")"
      period="$(cat "$dir/cpu.cfs_period_us")"
    fi
    if [[ "$quota" =~ ^[0-9]+$ && "$period" =~ ^[0-9]+$ && "$period" -gt 0 ]]; then
      limit=$(( (quota + period - 1) / period ))
      if [[ "$limit" -lt "$cpus" ]]; then cpus="$limit"; fi
    fi
    [[ "$dir" == "$root" || "$dir" != "$root"/* ]] && break
    dir="${dir%/*}"
  done
  printf '%s' "$cpus"
}
MAX_CPUS="${BENCH_MAX_CPUS:-8}"
USABLE_CPUS="$(usable_cpus)"
printf 'BENCH_META\tusable_cpus\t%s\n' "$USABLE_CPUS"
if [[ "$USABLE_CPUS" -gt "$MAX_CPUS" ]]; then
  printf 'BENCH_ERROR\tcpu_check\t%s usable CPUs exceeds the %s CPU maximum\n' "$USABLE_CPUS" "$MAX_CPUS" >&2
  exit 1
fi

total_start="$(timestamp)"
if ! phase prepare prepare; then
  render_table "❌ prepare"
  exit 1
fi

phase cache_clear clear_caches
mkdir -p "$ROOT/bun/bin" "$ROOT/home" "$ROOT/bun-cache"
export HOME="$ROOT/home"
export BUN_INSTALL="$ROOT/bun"
export BUN_INSTALL_CACHE_DIR="$ROOT/bun-cache"
export PATH="$BUN_INSTALL/bin:$PATH"
export CI=true
export OPENCODE_DISABLE_SHARE=true
export TURBO_TELEMETRY_DISABLED=1

printf 'BENCH_META\tcommit\t%s\n' "$COMMIT"
printf 'BENCH_META\tarchitecture\t%s\n' "$(uname -m)"
printf 'BENCH_META\tkernel\t%s\n' "$(uname -sr)"
printf 'BENCH_META\tcpu_model\t%s\n' "$(cpu_model)"
printf 'BENCH_META\tmemory_kib\t%s\n' "$(memory_kib)"

if ! phase bun_download download_bun; then
  render_table "❌ Bun download"
  exit 1
fi
if ! phase bun_unpack unpack_bun; then
  render_table "❌ Bun unpack"
  exit 1
fi
printf 'BENCH_META\tbun_version\t%s\n' "$(bun --version)"
printf 'BENCH_META\tnode_version\t%s\n' "$(node --version)"

if ! phase clone clone_repo; then
  render_table "❌ clone"
  exit 1
fi
printf 'BENCH_DISK\tafter_clone\t%s\n' "$(disk)"
if ! phase install install_dependencies; then
  render_table "❌ install"
  exit 1
fi
printf 'BENCH_DISK\tafter_install\t%s\n' "$(disk)"
if ! phase typecheck typecheck; then
  render_table "❌ typecheck"
  exit 1
fi
printf 'BENCH_DISK\tafter_typecheck\t%s\n' "$(disk)"
printf 'BENCH_DONE\t%s\n' "$(git -C "$ROOT/repo" rev-parse HEAD)"
total_end="$(timestamp)"
printf 'BENCH_PHASE\ttotal\t%s\n' "$(( (total_end - total_start) / 1000000 ))"
render_table "✅"
