# CPU – Real Workloads Benchmark

Measures real developer CPU performance inside freshly provisioned sandboxes across four representative open-source workloads in both **single-threaded** and **explicit parallel** modes.

This benchmark complements `cpu.bench.ts` (synthetic SHA-256 throughput) by exercising realistic mixed-integer, branching, JIT, allocation, parsing, multi-process test orchestration, and lossless compression workloads across all four explicit market size tiers (`small`, `medium`, `large`, `xlarge`).

## Design Principles & Neutrality

- **One pre-built bundle per architecture (`linux-x64`, `linux-arm64`)** — Node.js v22.23.5 LTS, `uv` 0.13.10 + managed CPython 3.12.10, all three workload repo checkouts, pre-installed `node_modules` and relocatable virtualenv, the 128 MiB zstd source corpus, and `zstd-bench.mjs` are shipped in a single `.tar.gz` archive per architecture. Each sandbox downloads one file once and verifies it with a single SHA-256 check (`cpu-real-workloads-bundles.json`), eliminating runtime registry calls to npm, PyPI, nodejs.org, python.org, and GitHub archive endpoints.
- **Identical commands across all providers and architectures** — no per-architecture compiler flags, tuning flags, or environment overrides.
- **Zero native addon compilation** — every workload is pure TypeScript, pure Python, or built into the pinned Node.js binary (`node:zlib` `libzstd`), eliminating distro package drift and native build failures on both `x86_64` and `arm64`.
- **Zero network during timed runs** — bundle download, SHA-256 verification, extraction, and warm-up execute in the untimed setup phase; `/proc/net/dev` non-loopback RX/TX byte deltas are recorded across the timed loop.
- **Explicit parallel worker counts & cgroup quota clamping** — `vitest`, `pytest-xdist`, and `zstd` never rely on host auto-detection (`-n auto` or Node's unbounded core count). Every sandbox receives its tier's requested vCPU count (`BENCH_TIER_VCPUS`), walks the cgroup v2 (`cpu.max`) or cgroup v1 (`cpu.cfs_quota_us` / `cpu.cfs_period_us`) hierarchy from `/proc/self/cgroup` up to the mount root, clamps `parallelWorkers = min(tierVcpus, cgroupCpus)` when a quota is configured, passes that exact integer to all three parallel workloads, and records `parallelWorkers`, `tierVcpus`, `cgroupCpus`, `usableCpus`, and `nprocRaw` in results.
- **Bounded runtime for the 90-minute CI budget** — runs 1 untimed warm-up + **3 timed passes** (down from 5), enforces a **120 s per-workload timeout** (`BENCH_WORKLOAD_TIMEOUT_SEC`) that terminates slow invocations cleanly, and caps each sandbox at **420 s** (`SANDBOX_RUN_TIMEOUT_MS`, with no retry on timeout) so even 4 tiers × 3 rounds (12 sandboxes) cannot exceed the 90-minute workflow job limit.
- **Zero partial scores** — if any workload fails, times out, or fails verification, the entire run is marked failed (`done: false`) with no partial score.

## Market Size Tiers

Defined in [`sizes.ts`](./sizes.ts) (`MARKET_SIZE_NAMES`):

| Tier | Requested vCPUs | Requested Memory |
| --- | ---: | ---: |
| `small` | 1 | 2048 MiB |
| `medium` | 2 | 4096 MiB |
| `large` | 4 | 8192 MiB |
| `xlarge` | 8 | 16384 MiB |

Providers without an offering at a given tier are marked `size_not_supported` rather than silently substituting another shape.

## Workloads

| # | Workload | Repository / Corpus | Mode(s) |
| --- | --- | --- | --- |
| 1 | **TypeScript Typecheck** (`tsc --noEmit`) | `kysely-org/kysely@v0.29.9` (MIT, pure TS) | Single-threaded (`tsc_single`) |
| 2 | **Node.js Unit Test Suite** (`vitest --pool=forks`) | `toss/es-toolkit@v1.53.2` (MIT, 195 pure-CPU `.spec.ts` files, 2,304 tests in `src/compat/{array,object,string,math}`) | `--maxWorkers=1` (`vitest_single`), `--maxWorkers=<parallelWorkers>` (`vitest_multi`) |
| 3 | **Python SQL Parser Test Suite** (`pytest` + `pytest-xdist`) | `tobymao/sqlglot@v30.35.0` (MIT, 100% pure Python, 1,164 tests across core parser/transpiler/generator/lineage/serde + 32 SQL dialects) | `-n 0` (`pytest_single`), `-n <parallelWorkers>` (`pytest_multi`) |
| 4 | **Zstd Compression** (`node:zlib` `zstdCompressSync`, level 14) | Deterministic 128 MiB (`8 × 16 MiB` chunks) source corpus materialized from `Python-3.12.10.tgz` + `kysely` + `sqlglot` archives | `1` thread (`zstd_single`), `<parallelWorkers>` `worker_threads` (`zstd_multi`) |

Notes on workload selection:
- `es-toolkit` targets the deterministic, zero-wall-clock-timer `src/compat/{array,object,string,math}` directories (excluding timer tests like `debounce`/`throttle`/`delay`).
- `sqlglot` excludes optional native-extension tests (`duckdb`/`pandas`/`pytz`) and single-item serial stress tests (`test_max_nodes`, `test_generator_memory`) so `pytest-xdist` scales cleanly up to 8 vCPUs.
- `zstd` uses Node.js 22's built-in `libzstd` over fixed 16 MiB chunks in a single `SharedArrayBuffer` with a persistent `worker_threads` pool so peak memory remains well under 350 MiB on `small` (2 GiB) while saturating up to 8 vCPUs on `xlarge`. Output byte count (`43,625,122` bytes) is verified on every run.

## Pre-Built Bundles & Publishing

Pinned release metadata lives in [`cpu-real-workloads-bundles.json`](./cpu-real-workloads-bundles.json) (and matches the standalone defaults in [`cpu-real-workloads.sh`](../scripts/cpu-real-workloads.sh)):

| Architecture | Filename | Size (bytes) | SHA-256 |
| --- | --- | ---: | --- |
| `linux-x64` | `cpu-real-workloads-v1-linux-x64.tar.gz` | `220059948` | `4c97537d7b16945583f47d93bd7605081fe3ea5c20960147c443d38fc3ae7133` |
| `linux-arm64` | `cpu-real-workloads-v1-linux-arm64.tar.gz` | `210019440` | `40269c1eb35732dd2fd8005f0ace0b00067d9ab606e865279b04fba2823e4728` |

### Building & Releasing Bundles

Run the `Build CPU Real-Workloads Bundles` workflow (`.github/workflows/cpu-real-workloads-bundle.yml`) via `workflow_dispatch` to natively build both `linux-x64` (`ubuntu-24.04`) and `linux-arm64` (`ubuntu-24.04-arm`), run an offline (`--network=none`) container smoke test on each, publish the GitHub Release, and print the exact `cpu-real-workloads-bundles.json` block in the job summary.

To build locally on Linux (or inside a Linux container):

```bash
bash benchmarks/stealth/scripts/build-cpu-real-workloads-bundle.sh \
  --tag cpu-real-workloads-v1 \
  --out-dir dist/cpu-real-workloads-bundles
```

If rebuilding produces new hashes, update [`cpu-real-workloads-bundles.json`](./cpu-real-workloads-bundles.json) and `DEFAULT_SHA256_X64` / `DEFAULT_SHA256_ARM64` in [`cpu-real-workloads.sh`](../scripts/cpu-real-workloads.sh) (verified automatically by `pnpm stealth:test:cpu-real-workloads`).

### Pinned Upstream Inputs Inside Each Bundle

- `node-v22.23.5-linux-x64.tar.gz` (`c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1`)
- `node-v22.23.5-linux-arm64.tar.gz` (`8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3`)
- `uv-x86_64-unknown-linux-musl.tar.gz` `0.13.10` (`5597970380083a340b7983af05a84824b4db1c62b7059c796935b7fd6dc95fd2`)
- `uv-aarch64-unknown-linux-musl.tar.gz` `0.13.10` (`68174084fe40b6300361c5b2038066120dc62c92920c22a0f31f6fc74b066b57`)
- Managed CPython `3.12.10` via `uv` (`UV_PYTHON_PREFERENCE=only-managed`)
- `kysely-org/kysely@v0.29.9` (`77cc2fe6815936421b7494107337b3578ef71931bf3b0989c77e43980e42605b`)
- `toss/es-toolkit@v1.53.2` (`56aba9a9a553d40f2e5291ba2adbb71abdf310b230fde70d3f795664c14aadb6`)
- `tobymao/sqlglot@v30.35.0` (`8b9504ed250c581e19696f8c2d7d6cc118b5ce022587889078cdf2d1998b222c`)
- `Python-3.12.10.tgz` (`15d9c623abfd2165fe816ea1fb385d6ed8cf3c664661ab357f1782e3036a6dac`) → `corpus.bin` (`134,217,728` B, SHA-256 `c33853a5648de1b995d4dc2f4883d1c9085889ae0bdbd465fb382e059ed0e07a`)
- npm packages: `typescript@5.9.3`, `@types/node@22.15.3`, `vitest@4.1.10`, `fast-check@4.8.0`, `happy-dom@20.9.0`
- Python packages: `pytest==8.3.5`, `pytest-xdist==3.6.1`, `python-dateutil==2.9.0.post0`

## Measurement Protocol

1. **Untimed setup**: download the single architecture-matched bundle (or read pre-staged `BENCH_BUNDLE_FILE`), verify its SHA-256 once, extract to `$WORK/bundle`, and update `sqlglot-venv/pyvenv.cfg` for the extraction path.
2. **Untimed warm-up**: run 1 full pass across all 7 workload modes, each guarded by the 120 s per-workload timeout.
3. **Timed loop**: run **3 timed iterations** across all 7 workload modes with zero network access, timing each workload monotonically via `/proc/uptime` (immune to wall-clock jumps on snapshot-restored VMs) and enforcing the 120 s per-workload timeout on every invocation.
4. **Per-workload statistics**: report `medianMs`, `minMs`, `maxMs`, `p95Ms`, and `spreadPct = (maxMs - minMs) / medianMs * 100` for every workload.

## Scoring Formula

Each workload's median duration $t_w$ is normalized against a fixed calibration reference $R_w$ (ms) so higher values are faster (`100` = calibration reference):

- **Single-threaded index (50% weight)** — geometric mean of the 4 single-threaded workloads:
  $$\text{singleThreadIndex} = 100 \times \left(\prod_{w \in \{\text{tsc\_single},\,\text{vitest\_single},\,\text{pytest\_single},\,\text{zstd\_single}\}} \frac{R_w}{t_w}\right)^{1/4}$$
- **Parallel index (50% weight)** — geometric mean of the 3 parallel workloads:
  $$\text{multiCoreIndex} = 100 \times \left(\prod_{w \in \{\text{vitest\_multi},\,\text{pytest\_multi},\,\text{zstd\_multi}\}} \frac{R_w}{t_w}\right)^{1/3}$$
- **Composite index (`realCpuIndex`)** — 50% / 50% geometric mean:
  $$\text{realCpuIndex} = \sqrt{\text{singleThreadIndex} \times \text{multiCoreIndex}}$$

For `@benchsdk/runner` platform scoring, `continuousScoring` (`precision: 'full'`, `groupBy: 'phase'`, reciprocal transform with `reference: 100`) weights `singleThreadIndex` at `0.50` (`median: 0.35`, `p95: 0.10`, `p99: 0.05`) and `multiCoreIndex` at `0.50` (`median: 0.35`, `p95: 0.10`, `p99: 0.05`), gated by `done: true`.

## Running

```bash
# Run across all configured providers and all 4 market size tiers
pnpm bench:cpu-real-workloads

# Run against specific providers (optional mirror base URL; SHA-256 stays pinned)
BENCH_BUNDLE_BASE_URL=https://github.com/computesdk/benchmarks/releases/download/cpu-real-workloads-v1 \
  pnpm bench:cpu-real-workloads --provider e2b,modal

# Run unit tests (includes bash cgroup v2/v1, worker capping, and timeout helper tests)
pnpm stealth:test:cpu-real-workloads
```
