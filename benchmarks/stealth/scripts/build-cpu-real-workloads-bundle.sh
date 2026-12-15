#!/usr/bin/env bash
# Builds a self-contained, relocatable benchmark bundle for the host Linux
# architecture (linux-x64 or linux-arm64) containing:
#   - Pinned Node.js v22.23.5 LTS (includes built-in libzstd in node:zlib)
#   - Pinned uv 0.13.10 + managed CPython 3.12.10
#   - Pinned workload checkouts: kysely v0.29.9, es-toolkit v1.53.2, sqlglot v30.35.0
#   - Pre-installed node_modules for kysely (typescript, @types/node) and
#     es-toolkit (vitest, fast-check, happy-dom, typescript, @types/node)
#   - Pre-installed relocatable Python virtualenv for sqlglot
#     (pytest, pytest-xdist, python-dateutil)
#   - Verified deterministic 128 MiB (8 x 16 MiB) zstd source corpus
#   - zstd-bench.mjs worker_threads runner + manifest.json
#
# Usage:
#   bash benchmarks/stealth/scripts/build-cpu-real-workloads-bundle.sh \
#     [--tag cpu-real-workloads-v1] \
#     [--out-dir dist/cpu-real-workloads-bundles] \
#     [--skip-verify]
set -euo pipefail

BUNDLE_TAG="${BUNDLE_TAG:-cpu-real-workloads-v1}"
OUT_DIR="${OUT_DIR:-dist/cpu-real-workloads-bundles}"
SKIP_VERIFY=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --tag)
      BUNDLE_TAG="${2:?missing value for --tag}"
      shift 2
      ;;
    --out-dir)
      OUT_DIR="${2:?missing value for --out-dir}"
      shift 2
      ;;
    --skip-verify)
      SKIP_VERIFY=1
      shift
      ;;
    -h|--help)
      sed -n '2,20p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ ! "$BUNDLE_TAG" =~ ^[a-zA-Z0-9._-]+$ ]]; then
  echo "Invalid bundle tag: $BUNDLE_TAG" >&2
  exit 1
fi

# Pinned artifact versions & SHA-256 checksums.
NODE_VERSION="22.23.5"
UV_VERSION="0.13.10"
PYTHON_VERSION="3.12.10"
TSC_VERSION="5.9.3"
TYPES_NODE_VERSION="22.15.3"
VITEST_VERSION="4.1.10"
FAST_CHECK_VERSION="4.8.0"
HAPPY_DOM_VERSION="20.9.0"
PYTEST_VERSION="8.3.5"
PYTEST_XDIST_VERSION="3.6.1"
DATEUTIL_VERSION="2.9.0.post0"

KYSELY_TAG="v0.29.9"
KYSELY_SHA="77cc2fe6815936421b7494107337b3578ef71931bf3b0989c77e43980e42605b"
ES_TOOLKIT_TAG="v1.53.2"
ES_TOOLKIT_SHA="56aba9a9a553d40f2e5291ba2adbb71abdf310b230fde70d3f795664c14aadb6"
SQLGLOT_TAG="v30.35.0"
SQLGLOT_SHA="8b9504ed250c581e19696f8c2d7d6cc118b5ce022587889078cdf2d1998b222c"
PYTHON_SRC_SHA="15d9c623abfd2165fe816ea1fb385d6ed8cf3c664661ab357f1782e3036a6dac"

ZSTD_LEVEL=14
ZSTD_CORPUS_BYTES=134217728
ZSTD_CORPUS_SHA="c33853a5648de1b995d4dc2f4883d1c9085889ae0bdbd465fb382e059ed0e07a"
ZSTD_EXPECTED_OUT_BYTES=43625122

OS="$(uname -s)"
if [ "$OS" != "Linux" ]; then
  echo "Bundle builder must run on Linux (got $OS). Use a Linux container or GitHub Actions runner." >&2
  exit 1
fi

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)
    BUNDLE_ARCH="linux-x64"
    NODE_SHA="c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1"
    UV_ARCH="x86_64-unknown-linux-musl"
    UV_SHA="5597970380083a340b7983af05a84824b4db1c62b7059c796935b7fd6dc95fd2"
    ;;
  aarch64|arm64)
    BUNDLE_ARCH="linux-arm64"
    NODE_SHA="8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3"
    UV_ARCH="aarch64-unknown-linux-musl"
    UV_SHA="68174084fe40b6300361c5b2038066120dc62c92920c22a0f31f6fc74b066b57"
    ;;
  *)
    echo "Unsupported architecture: $ARCH" >&2
    exit 1
    ;;
esac

for tool in curl tar gzip sha256sum find sed readlink realpath; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Missing required host tool: $tool" >&2
    exit 1
  fi
done

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/cpu-rw-build.XXXXXX")"
VERIFY_DIR=""
cleanup() {
  rm -rf "$STAGE"
  if [ -n "$VERIFY_DIR" ]; then
    rm -rf "$VERIFY_DIR"
  fi
}
trap cleanup EXIT INT TERM

DL="$STAGE/downloads"
BUNDLE="$STAGE/bundle"
mkdir -p "$DL" "$BUNDLE" "$OUT_DIR"

verify_sha256() {
  local file="$1" expected="$2" actual
  actual="$(sha256sum "$file" | awk '{print $1}')"
  if [ "$actual" != "$expected" ]; then
    echo "SHA-256 mismatch for $(basename "$file"): expected $expected, got $actual" >&2
    return 1
  fi
}

fetch_verified() {
  local url="$1" dest="$2" expected="$3"
  echo "Downloading $(basename "$dest") from $url"
  curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 30 "$url" -o "$dest"
  verify_sha256 "$dest" "$expected"
}

export CI=true
export DO_NOT_TRACK=1
export NO_UPDATE_NOTIFIER=1
export NPM_CONFIG_UPDATE_NOTIFIER=false
export NPM_CONFIG_FUND=false
export NPM_CONFIG_AUDIT=false
export NPM_CONFIG_CACHE="$STAGE/npm-cache"
export UV_CACHE_DIR="$STAGE/uv-cache"
export UV_PYTHON_INSTALL_DIR="$BUNDLE/uv-python"
export UV_PYTHON_PREFERENCE=only-managed
export UV_NO_SYNC=1
export PYTHONDONTWRITEBYTECODE=1

echo "==> Fetching and verifying pinned upstream archives for ${BUNDLE_ARCH}"
dl_pids=()
fetch_verified "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-${BUNDLE_ARCH}.tar.gz" "$DL/node.tgz" "$NODE_SHA" & dl_pids+=("$!")
fetch_verified "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${UV_ARCH}.tar.gz" "$DL/uv.tgz" "$UV_SHA" & dl_pids+=("$!")
fetch_verified "https://github.com/kysely-org/kysely/archive/refs/tags/${KYSELY_TAG}.tar.gz" "$DL/kysely.tgz" "$KYSELY_SHA" & dl_pids+=("$!")
fetch_verified "https://github.com/toss/es-toolkit/archive/refs/tags/${ES_TOOLKIT_TAG}.tar.gz" "$DL/es-toolkit.tgz" "$ES_TOOLKIT_SHA" & dl_pids+=("$!")
fetch_verified "https://github.com/tobymao/sqlglot/archive/refs/tags/${SQLGLOT_TAG}.tar.gz" "$DL/sqlglot.tgz" "$SQLGLOT_SHA" & dl_pids+=("$!")
fetch_verified "https://www.python.org/ftp/python/${PYTHON_VERSION}/Python-${PYTHON_VERSION}.tgz" "$DL/python-src.tgz" "$PYTHON_SRC_SHA" & dl_pids+=("$!")

dl_fail=0
for pid in "${dl_pids[@]}"; do
  wait "$pid" || dl_fail=1
done
if [ "$dl_fail" -ne 0 ]; then
  echo "One or more upstream archive downloads or checksum checks failed." >&2
  exit 1
fi

echo "==> Extracting Node.js v${NODE_VERSION} and uv ${UV_VERSION}"
mkdir -p "$BUNDLE/node" "$BUNDLE/uv"
tar -xzf "$DL/node.tgz" -C "$BUNDLE/node" --strip-components=1
tar -xzf "$DL/uv.tgz" -C "$BUNDLE/uv" --strip-components=1
export PATH="$BUNDLE/node/bin:$BUNDLE/uv:$PATH"

echo "==> Extracting workload repositories"
mkdir -p "$BUNDLE/kysely" "$BUNDLE/es-toolkit" "$BUNDLE/sqlglot"
tar -xzf "$DL/kysely.tgz" -C "$BUNDLE/kysely" --strip-components=1
tar -xzf "$DL/es-toolkit.tgz" -C "$BUNDLE/es-toolkit" --strip-components=1
tar -xzf "$DL/sqlglot.tgz" -C "$BUNDLE/sqlglot" --strip-components=1

echo "==> Materializing and verifying 128 MiB zstd source corpus"
set +o pipefail
(gzip -dc "$DL/python-src.tgz"; gzip -dc "$DL/kysely.tgz"; gzip -dc "$DL/sqlglot.tgz") 2>/dev/null \
  | head -c "$ZSTD_CORPUS_BYTES" > "$BUNDLE/corpus.bin"
set -o pipefail
verify_sha256 "$BUNDLE/corpus.bin" "$ZSTD_CORPUS_SHA"

rm -rf "$DL"

echo "==> Installing pinned npm dependencies for kysely"
mkdir -p "$BUNDLE/kysely-deps"
printf '{"name":"kysely-bench-deps","private":true}\n' > "$BUNDLE/kysely-deps/package.json"
npm --prefix "$BUNDLE/kysely-deps" install --save-exact --no-audit --no-fund --ignore-scripts \
  "typescript@${TSC_VERSION}" "@types/node@${TYPES_NODE_VERSION}"
ln -s ../kysely-deps/node_modules "$BUNDLE/kysely/node_modules"

echo "==> Installing pinned npm dependencies for es-toolkit"
mkdir -p "$BUNDLE/est-deps"
printf '{"name":"es-toolkit-bench-deps","private":true}\n' > "$BUNDLE/est-deps/package.json"
npm --prefix "$BUNDLE/est-deps" install --save-exact --no-audit --no-fund --ignore-scripts --legacy-peer-deps \
  "vitest@${VITEST_VERSION}" "fast-check@${FAST_CHECK_VERSION}" "happy-dom@${HAPPY_DOM_VERSION}" \
  "typescript@${TSC_VERSION}" "@types/node@${TYPES_NODE_VERSION}"
ln -s ../est-deps/node_modules "$BUNDLE/es-toolkit/node_modules"

echo "==> Installing managed CPython ${PYTHON_VERSION} and relocatable virtualenv via uv"
uv python install "$PYTHON_VERSION"
uv venv --relocatable --python "$PYTHON_VERSION" --python-preference only-managed "$BUNDLE/sqlglot-venv"
uv pip install --no-compile --python "$BUNDLE/sqlglot-venv/bin/python" \
  "pytest==${PYTEST_VERSION}" "pytest-xdist==${PYTEST_XDIST_VERSION}" \
  "python-dateutil==${DATEUTIL_VERSION}"

# Normalize any absolute symlink anywhere inside $BUNDLE that points into
# $BUNDLE so the archive can be extracted to any directory path.
while IFS= read -r -d '' link; do
  target="$(readlink "$link")"
  case "$target" in
    "$BUNDLE/"*)
      rel="$(realpath -m --relative-to="$(dirname "$link")" "$target")"
      ln -sfn "$rel" "$link"
      ;;
  esac
done < <(find "$BUNDLE" -type l -print0)

# Record the managed CPython directory name and normalize pyvenv.cfg home path
# to a deterministic placeholder (rewritten at extraction time by the runner).
CPYTHON_BIN_DIR="$(find "$BUNDLE/uv-python" -maxdepth 2 -type d -name bin | head -n 1)"
if [ -z "$CPYTHON_BIN_DIR" ]; then
  echo "Failed to locate managed CPython bin directory under $BUNDLE/uv-python" >&2
  exit 1
fi
CPYTHON_REL_BIN="${CPYTHON_BIN_DIR#"$BUNDLE/"}"
printf '%s\n' "$CPYTHON_REL_BIN" > "$BUNDLE/cpython-bin-relpath.txt"
sed -i "s|^home = .*|home = /BUNDLE_ROOT/${CPYTHON_REL_BIN}|" "$BUNDLE/sqlglot-venv/pyvenv.cfg"

# Strip Python bytecode caches to keep archive size small and deterministic.
find "$BUNDLE" -type d -name '__pycache__' -exec rm -rf {} + 2>/dev/null || true
find "$BUNDLE" -type f \( -name '*.pyc' -o -name '*.pyo' \) -delete 2>/dev/null || true

# Write deterministic Node.js zstd compression runner using built-in libzstd
# (node:zlib zstdCompressSync) over fixed 16 MiB chunks in a SharedArrayBuffer.
cat > "$BUNDLE/zstd-bench.mjs" <<'ZSTD_EOF'
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const CHUNK_BYTES = 16 * 1024 * 1024;

if (!isMainThread) {
  const { sab, level } = workerData;
  const view = new Uint8Array(sab);
  parentPort.on('message', (msg) => {
    if (msg === null) {
      parentPort.close();
      return;
    }
    const { offset, length } = msg;
    const chunk = view.subarray(offset, offset + length);
    const out = zlib.zstdCompressSync(chunk, {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: level },
    });
    parentPort.postMessage(out.byteLength);
  });
} else {
  const level = Number(process.argv[2]);
  const workers = Math.max(1, Number(process.argv[3]));
  const corpusPath = process.argv[4];
  const expectedOutBytes = Number(process.argv[5]);

  if (typeof zlib.zstdCompressSync !== 'function') {
    throw new Error('node:zlib zstdCompressSync is unavailable');
  }

  const stat = fs.statSync(corpusPath);
  if (stat.size % CHUNK_BYTES !== 0 || stat.size === 0) {
    throw new Error(`unexpected corpus byte length: ${stat.size}`);
  }
  const chunkCount = stat.size / CHUNK_BYTES;

  let totalOut = 0;
  if (workers === 1) {
    const raw = fs.readFileSync(corpusPath);
    for (let i = 0; i < chunkCount; i++) {
      const chunk = raw.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
      const out = zlib.zstdCompressSync(chunk, {
        params: { [zlib.constants.ZSTD_c_compressionLevel]: level },
      });
      totalOut += out.byteLength;
    }
  } else {
    const sab = new SharedArrayBuffer(stat.size);
    const view = new Uint8Array(sab);
    const fd = fs.openSync(corpusPath, 'r');
    try {
      let pos = 0;
      while (pos < stat.size) {
        const n = fs.readSync(fd, view, pos, Math.min(CHUNK_BYTES, stat.size - pos), pos);
        if (n <= 0) throw new Error(`unexpected EOF at ${pos}`);
        pos += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    const poolSize = Math.min(workers, chunkCount);
    let nextChunk = 0;

    await new Promise((resolve, reject) => {
      let active = poolSize;
      let failed = false;
      const pool = [];
      const fail = (err) => {
        if (failed) return;
        failed = true;
        for (const w of pool) w.terminate().catch(() => {});
        reject(err);
      };

      for (let i = 0; i < poolSize; i++) {
        const w = new Worker(new URL(import.meta.url), { workerData: { sab, level } });
        pool.push(w);
        const dispatch = () => {
          if (failed) return;
          if (nextChunk < chunkCount) {
            const idx = nextChunk++;
            w.postMessage({ offset: idx * CHUNK_BYTES, length: CHUNK_BYTES });
          } else {
            w.postMessage(null);
          }
        };
        w.on('message', (byteLength) => {
          totalOut += byteLength;
          dispatch();
        });
        w.on('error', fail);
        w.on('exit', (code) => {
          if (code !== 0) {
            fail(new Error(`zstd worker exited with code ${code}`));
            return;
          }
          active -= 1;
          if (active === 0 && !failed) resolve();
        });
        dispatch();
      }
    });
  }

  if (expectedOutBytes > 0 && totalOut !== expectedOutBytes) {
    throw new Error(`unexpected zstd output bytes: got ${totalOut}, expected ${expectedOutBytes}`);
  }
  process.stdout.write(`ZSTD_OUT_BYTES=${totalOut}\n`);
}
ZSTD_EOF

cat > "$BUNDLE/manifest.json" <<MANIFEST_EOF
{
  "tag": "${BUNDLE_TAG}",
  "arch": "${BUNDLE_ARCH}",
  "versions": {
    "node": "${NODE_VERSION}",
    "uv": "${UV_VERSION}",
    "python": "${PYTHON_VERSION}",
    "typescript": "${TSC_VERSION}",
    "typesNode": "${TYPES_NODE_VERSION}",
    "vitest": "${VITEST_VERSION}",
    "fastCheck": "${FAST_CHECK_VERSION}",
    "happyDom": "${HAPPY_DOM_VERSION}",
    "pytest": "${PYTEST_VERSION}",
    "pytestXdist": "${PYTEST_XDIST_VERSION}",
    "pythonDateutil": "${DATEUTIL_VERSION}",
    "kysely": "${KYSELY_TAG}",
    "esToolkit": "${ES_TOOLKIT_TAG}",
    "sqlglot": "${SQLGLOT_TAG}"
  },
  "inputs": {
    "nodeSha256": "${NODE_SHA}",
    "uvSha256": "${UV_SHA}",
    "kyselySha256": "${KYSELY_SHA}",
    "esToolkitSha256": "${ES_TOOLKIT_SHA}",
    "sqlglotSha256": "${SQLGLOT_SHA}",
    "pythonSrcSha256": "${PYTHON_SRC_SHA}"
  },
  "zstd": {
    "level": ${ZSTD_LEVEL},
    "corpusBytes": ${ZSTD_CORPUS_BYTES},
    "corpusSha256": "${ZSTD_CORPUS_SHA}",
    "expectedOutBytes": ${ZSTD_EXPECTED_OUT_BYTES}
  }
}
MANIFEST_EOF

# Ensure there are no absolute symlinks pointing into the build staging directory.
bad_links="$(find "$BUNDLE" -type l -exec sh -c '
  stage="$1"; shift
  for l in "$@"; do
    t="$(readlink "$l")"
    case "$t" in
      "$stage"*) printf "%s -> %s\n" "$l" "$t" ;;
    esac
  done
' _ "$STAGE" {} +)"
if [ -n "$bad_links" ]; then
  echo "Found non-relocatable symlinks inside bundle:" >&2
  printf '%s\n' "$bad_links" >&2
  exit 1
fi

OUT_NAME="${BUNDLE_TAG}-${BUNDLE_ARCH}.tar.gz"
OUT_FILE="${OUT_DIR%/}/${OUT_NAME}"
TMP_OUT="${OUT_FILE}.tmp"

echo "==> Packing deterministic archive ${OUT_NAME}"
tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner -cf - -C "$STAGE" bundle \
  | gzip -n -6 > "$TMP_OUT"
mv -f "$TMP_OUT" "$OUT_FILE"

BUNDLE_SHA="$(sha256sum "$OUT_FILE" | awk '{print $1}')"
BUNDLE_BYTES="$(wc -c < "$OUT_FILE" | tr -d ' ')"
printf '%s  %s\n' "$BUNDLE_SHA" "$OUT_NAME" > "${OUT_FILE}.sha256"

if [ "$SKIP_VERIFY" -eq 0 ]; then
  echo "==> Verifying relocated extraction of ${OUT_NAME}"
  VERIFY_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cpu-rw-verify.XXXXXX")"
  tar -xzf "$OUT_FILE" -C "$VERIFY_DIR"
  VB="$VERIFY_DIR/bundle"
  rel_bin="$(cat "$VB/cpython-bin-relpath.txt")"
  sed -i "s|^home = .*|home = ${VB}/${rel_bin}|" "$VB/sqlglot-venv/pyvenv.cfg"

  broken="$(find "$VB" -xtype l 2>/dev/null || true)"
  if [ -n "$broken" ]; then
    echo "Broken symlinks found after relocation:" >&2
    printf '%s\n' "$broken" >&2
    exit 1
  fi

  test "$("$VB/node/bin/node" -v)" = "v${NODE_VERSION}"
  "$VB/uv/uv" --version | grep -q "${UV_VERSION}"
  test "$("$VB/sqlglot-venv/bin/python" --version | awk '{print $2}')" = "${PYTHON_VERSION}"
  "$VB/node/bin/node" "$VB/kysely-deps/node_modules/typescript/bin/tsc" --version | grep -q "${TSC_VERSION}"
  "$VB/node/bin/node" "$VB/est-deps/node_modules/vitest/vitest.mjs" --version | grep -q "${VITEST_VERSION}"
  "$VB/sqlglot-venv/bin/python" -m pytest --version | grep -q "${PYTEST_VERSION}"
  "$VB/node/bin/node" -e "import('node:zlib').then(z => { if (typeof z.zstdCompressSync !== 'function') process.exit(1); })"
  verify_sha256 "$VB/corpus.bin" "$ZSTD_CORPUS_SHA"
  echo "==> Relocation & version verification passed"
fi

echo "Built:  $OUT_FILE"
echo "Size:   $BUNDLE_BYTES bytes"
echo "SHA256: $BUNDLE_SHA"
