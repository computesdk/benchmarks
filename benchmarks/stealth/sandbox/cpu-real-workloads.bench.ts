/**
 * CPU – Real Workloads benchmark: measures real developer CPU performance
 * inside a freshly created sandbox across four representative open-source
 * workloads in both single-threaded and explicit parallel modes:
 *
 *   1. TypeScript typecheck (`tsc --noEmit` on `kysely`) — single-threaded
 *   2. Node.js unit test suite (`vitest --pool=forks` on `es-toolkit`) — 1 worker & parallel
 *   3. Python SQL parser test suite (`pytest` / `pytest-xdist` on `sqlglot`) — `-n 0` & `-n <workers>`
 *   4. Zstd compression (`node:zlib` `zstdCompressSync`, level 14, 128 MiB = 8×16 MiB
 *      deterministic source corpus) — 1 thread & `<workers>` `worker_threads`
 *
 * Untimed setup downloads ONE pre-built, architecture-matched bundle
 * (`linux-x64` or `linux-arm64`, pinned in `cpu-real-workloads-bundles.json`)
 * containing Node.js v22.23.5 LTS, uv 0.13.10 + managed CPython 3.12.10, the
 * three repo checkouts (`kysely`, `es-toolkit`, `sqlglot`), pre-installed
 * `node_modules` and virtualenv, and the deterministic 128 MiB zstd corpus.
 * The archive is verified with a single SHA-256 check, extracted once, and
 * warmed up (1 untimed pass). Three timed iterations then run with zero
 * network access (verified via `/proc/net/dev` byte deltas) and a strict
 * per-workload time cap (`WORKLOAD_TIMEOUT_SEC`).
 *
 * Parallel worker count is always passed explicitly to `vitest`,
 * `pytest-xdist`, and `zstd` workers: the tier's vCPU count capped at the
 * sandbox's cgroup v2 (`cpu.max`) or cgroup v1 (`cpu.cfs_quota_us` /
 * `cpu.cfs_period_us`) CPU limit when set, and recorded as `parallelWorkers`.
 *
 * Timed boundary: only the in-sandbox timed workload medians are scored.
 * Sandbox create, untimed setup, warm-up, and destroy never enter the composite.
 *
 * One `phases` arm is declared per market size tier (small/medium/large/xlarge
 * — see sizes.ts) with explicit CPU and memory bounds. Both requested tier
 * bounds (`expectedVcpus`, `expectedMemoryMb`) and observed sandbox hardware
 * (`vcpus`, `usableCpus`, `cgroupCpus`, `parallelWorkers`, `memoryKiB`,
 * `cpuModel`, `architecture`, `kernel`) are recorded.
 *
 * Run:
 *   pnpm bench:cpu-real-workloads
 *   pnpm bench:cpu-real-workloads --provider e2b,modal
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineBenchmarkConfig, defineTask, TaskError } from '@benchsdk/runner';
import type { JsonObject, TaskStepRecord } from '@benchsdk/client';
import { continuousScoring } from './performance-runtime-scoring.js';
import { drainLateCleanups, trackLateCleanup, withTimeout } from '../src/util/timeout.js';
import { formatError } from '../src/util/error.js';
import { sandboxId } from '../src/util/sandbox-id.js';
import { providers } from './providers.js';
import type { ProviderConfig } from './types.js';
import { templateNotProvisionedReason } from './size-templates.js';
import {
  getSandboxOptionsWithResources,
  MARKET_SIZES,
  MARKET_SIZE_NAMES,
  PROVIDER_SIZE_OPTIONS,
  type MarketSize,
} from './sizes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BENCH_SCRIPT_PATH = path.resolve(__dirname, '../scripts/cpu-real-workloads.sh');
export const BUNDLE_MANIFEST_PATH = path.resolve(__dirname, './cpu-real-workloads-bundles.json');

// Per-sandbox timeout ceiling: 4 tiers × 3 rounds = 12 sandboxes × 7.25 min = 87 min
// worst-case across create + run + destroy, keeping a full matrix run inside
// the 90-minute CI job limit.
export const SANDBOX_CREATE_TIMEOUT_MS = 120_000;
export const SANDBOX_RUN_TIMEOUT_MS = 420_000;
export const SANDBOX_TOTAL_TIMEOUT_MS = 435_000;
const destroyTimeoutMs = 15_000;
const OUTPUT_TAIL_LINES = 40;
const ERROR_MAX_CHARS = 1200;

export type BundleArch = 'linux-x64' | 'linux-arm64';

export interface BundleEntry {
  filename: string;
  sha256: string;
  sizeBytes: number;
}

export interface BundleManifest {
  tag: string;
  baseUrl: string;
  bundles: Record<BundleArch, BundleEntry>;
}

export function loadBundleManifest(manifestPath: string = BUNDLE_MANIFEST_PATH): BundleManifest {
  const raw = fs.readFileSync(manifestPath, 'utf8');
  return JSON.parse(raw) as BundleManifest;
}

export function bundleArchForMachine(arch: string | undefined): BundleArch | undefined {
  if (arch === 'x86_64') return 'linux-x64';
  if (arch === 'aarch64' || arch === 'arm64') return 'linux-arm64';
  return undefined;
}

/**
 * Explicit parallel worker count passed to vitest, pytest-xdist, and zstd:
 * the tier's vCPU count capped at the cgroup CPU limit when one is configured.
 */
export function computeExpectedParallelWorkers(tierVcpus: number, cgroupCpus?: number): number {
  let workers = tierVcpus;
  if (cgroupCpus !== undefined && cgroupCpus >= 1 && cgroupCpus < workers) {
    workers = cgroupCpus;
  }
  return Math.max(1, workers);
}

export const WORKLOAD_NAMES = [
  'tsc_single',
  'vitest_single',
  'vitest_multi',
  'pytest_single',
  'pytest_multi',
  'zstd_single',
  'zstd_multi',
] as const;

export type WorkloadName = (typeof WORKLOAD_NAMES)[number];

export const SINGLE_THREAD_WORKLOADS: readonly WorkloadName[] = [
  'tsc_single',
  'vitest_single',
  'pytest_single',
  'zstd_single',
];

export const MULTI_CORE_WORKLOADS: readonly WorkloadName[] = [
  'vitest_multi',
  'pytest_multi',
  'zstd_multi',
];

export const EXPECTED_ITERATIONS = 3;
export const WORKLOAD_TIMEOUT_SEC = 120;
export const EXPECTED_ZSTD_LEVEL = 14;
export const EXPECTED_ZSTD_CORPUS_BYTES = 134_217_728;
export const EXPECTED_ZSTD_OUT_BYTES = 43_625_122;

/**
 * Calibration reference medians (ms) for a baseline 2 vCPU / 4 GiB Linux VM.
 * A machine matching these reference medians scores exactly 100 on
 * `singleThreadIndex`, `multiCoreIndex`, and `realCpuIndex`, and 50 on the
 * continuous reciprocal transform (uncapped above and below).
 */
export const REFERENCE_MS: Record<WorkloadName, number> = {
  tsc_single: 4_000,
  vitest_single: 20_000,
  vitest_multi: 12_000,
  pytest_single: 10_000,
  pytest_multi: 6_000,
  zstd_single: 10_000,
  zstd_multi: 5_200,
};

export interface WorkloadStats {
  samplesMs: number[];
  medianMs: number;
  minMs: number;
  maxMs: number;
  p95Ms: number;
  /** (maxMs - minMs) / medianMs * 100 */
  spreadPct: number;
}

export interface CompositeScores {
  singleThreadIndex: number;
  multiCoreIndex: number;
  realCpuIndex: number;
}

export interface RealCpuTimingResult {
  totalMs: number;
  setupMs?: number;
  bundleDownloadMs?: number;
  bundleExtractMs?: number;
  bundleTag?: string;
  bundleArch?: string;
  bundleSha256?: string;
  iterations?: number;
  workloadTimeoutSec?: number;
  /** Per-workload summary statistics across the timed iterations. */
  workloads?: Record<WorkloadName, WorkloadStats>;
  /** Flat median metrics (ms) for runner display & downstream aggregation. */
  tscSingleMs?: number;
  vitestSingleMs?: number;
  vitestMultiMs?: number;
  pytestSingleMs?: number;
  pytestMultiMs?: number;
  zstdSingleMs?: number;
  zstdMultiMs?: number;
  /** Parallel speedup ratios (singleMedian / multiMedian). */
  vitestScaling?: number;
  pytestScaling?: number;
  zstdScaling?: number;
  /** Worst-case run-to-run spread (%) across all 7 workloads. */
  maxSpreadPct?: number;
  /** Geometric-mean composite indices (100 = calibration reference). */
  singleThreadIndex?: number;
  multiCoreIndex?: number;
  realCpuIndex?: number;
  /** Non-loopback network byte deltas during the timed loop (0 = zero network). */
  timedNetRxBytes?: number;
  timedNetTxBytes?: number;
  timedNetBytes?: number;
  /** Observed sandbox hardware, CPU quota, and explicit parallel worker count. */
  vcpus?: number;
  usableCpus?: number;
  nprocRaw?: number;
  cgroupCpus?: number;
  tierVcpus?: number;
  parallelWorkers?: number;
  cpuModel?: string;
  architecture?: string;
  kernel?: string;
  memoryKiB?: number;
  nodeVersion?: string;
  uvVersion?: string;
  pythonVersion?: string;
  tscVersion?: string;
  vitestVersion?: string;
  pytestVersion?: string;
  done: boolean;
  error?: string;
}

export interface RealCpuRunOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ParsedBenchOutput {
  /** workload -> (1-based iteration -> duration ms) */
  iterations: Record<string, Record<number, number>>;
  meta: Record<string, string>;
  done: boolean;
  benchError: string | null;
}

export interface EvaluateOptions {
  expectedVcpus?: number;
  manifest?: BundleManifest;
}

function isWorkloadName(value: string): value is WorkloadName {
  return (WORKLOAD_NAMES as readonly string[]).includes(value);
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function nonNegativeInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && /timed out/i.test(err.message);
}

/** Linear-interpolated percentile (0..1) on a non-empty sorted ascending array. */
export function percentileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new Error('cannot compute percentile of empty array');
  if (sorted.length === 1) return sorted[0];
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export function computeWorkloadStats(samplesMs: readonly number[]): WorkloadStats {
  if (samplesMs.length === 0) {
    throw new Error('cannot compute workload stats with zero samples');
  }
  for (const v of samplesMs) {
    if (!Number.isFinite(v) || v <= 0) {
      throw new Error(`invalid nonpositive or nonfinite sample: ${v}`);
    }
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const minMs = sorted[0];
  const maxMs = sorted[sorted.length - 1];
  const medianMs = percentileSorted(sorted, 0.5);
  const p95Ms = round2(percentileSorted(sorted, 0.95));
  const spreadPct = round2(((maxMs - minMs) / medianMs) * 100);
  return {
    samplesMs: [...samplesMs],
    medianMs,
    minMs,
    maxMs,
    p95Ms,
    spreadPct,
  };
}

/**
 * Computes the 50% single-threaded / 50% parallel geometric-mean composite
 * indices (`100` = calibration reference; higher is faster).
 */
export function computeCompositeScores(
  medians: Record<WorkloadName, number>,
  references: Record<WorkloadName, number> = REFERENCE_MS,
): CompositeScores {
  const geoMeanRatio = (keys: readonly WorkloadName[]): number => {
    let logSum = 0;
    for (const key of keys) {
      const observed = medians[key];
      const ref = references[key];
      if (!Number.isFinite(observed) || observed <= 0) {
        throw new Error(`invalid observed median for ${key}: ${observed}`);
      }
      if (!Number.isFinite(ref) || ref <= 0) {
        throw new Error(`invalid reference median for ${key}: ${ref}`);
      }
      logSum += Math.log(ref / observed);
    }
    return 100 * Math.exp(logSum / keys.length);
  };

  const singleThreadIndex = geoMeanRatio(SINGLE_THREAD_WORKLOADS);
  const multiCoreIndex = geoMeanRatio(MULTI_CORE_WORKLOADS);
  const realCpuIndex = Math.sqrt(singleThreadIndex * multiCoreIndex);

  return {
    singleThreadIndex,
    multiCoreIndex,
    realCpuIndex,
  };
}

export function parseBenchOutput(output: string): ParsedBenchOutput {
  const parsed: ParsedBenchOutput = {
    iterations: {},
    meta: {},
    done: false,
    benchError: null,
  };

  const storeMeta = (name: string, value: string) => {
    if (Object.hasOwn(parsed.meta, name) && parsed.meta[name] !== value) {
      parsed.benchError ??= `conflicting benchmark meta record: ${name}`;
    }
    parsed.meta[name] = value;
  };

  for (const raw of output.split('\n')) {
    // Strip CR — some providers return CRLF line endings.
    const line = raw.replace(/\r+$/, '');
    if (line.startsWith('BENCH_ITER\t')) {
      const parts = line.split('\t');
      const workload = parts[1];
      const iter = positiveInteger(parts[2]);
      const ms = positiveInteger(parts[3]);
      if (parts.length !== 4 || !isWorkloadName(workload) || iter === undefined || ms === undefined) {
        parsed.benchError ??= `invalid BENCH_ITER record: ${line}`;
      } else {
        parsed.iterations[workload] ??= {};
        if (Object.hasOwn(parsed.iterations[workload], iter) && parsed.iterations[workload][iter] !== ms) {
          parsed.benchError ??= `conflicting BENCH_ITER record: ${workload}#${iter}`;
        }
        parsed.iterations[workload][iter] = ms;
      }
    } else if (line.startsWith('BENCH_META\t')) {
      const parts = line.split('\t');
      if (
        (parts[1] === 'logical_cpus' || parts[1] === 'usable_cpus' || parts[1] === 'parallel_workers') &&
        parts.length !== 3
      ) {
        parsed.benchError ??= `invalid ${parts[1]} record`;
      } else if (parts.length >= 3) {
        storeMeta(parts[1], parts.slice(2).join('\t'));
      }
    } else if (line.startsWith('BENCH_DONE')) {
      if (line === 'BENCH_DONE') parsed.done = true;
      else parsed.benchError ??= 'invalid BENCH_DONE record';
    } else if (line === 'BENCH_ERROR' || line.startsWith('BENCH_ERROR\t')) {
      parsed.benchError ??= line.split('\t').slice(1).join(': ') || 'benchmark reported BENCH_ERROR';
    }
  }

  return parsed;
}

export function benchOutputComplete(
  parsed: ParsedBenchOutput,
  expectedIterations: number = EXPECTED_ITERATIONS,
): boolean {
  const hasCpus = parsed.meta.usable_cpus !== undefined || parsed.meta.logical_cpus !== undefined;
  if (!parsed.done || !hasCpus || parsed.meta.parallel_workers === undefined) return false;
  for (const workload of WORKLOAD_NAMES) {
    const iters = parsed.iterations[workload];
    if (!iters) return false;
    for (let i = 1; i <= expectedIterations; i++) {
      if (iters[i] === undefined) return false;
    }
  }
  return true;
}

export function mergeBenchOutput(
  stream: ParsedBenchOutput,
  file: ParsedBenchOutput,
): ParsedBenchOutput {
  let conflict: string | null = null;
  const mergedIterations: Record<string, Record<number, number>> = {};

  for (const workload of new Set([...Object.keys(stream.iterations), ...Object.keys(file.iterations)])) {
    const sMap = stream.iterations[workload] ?? {};
    const fMap = file.iterations[workload] ?? {};
    mergedIterations[workload] = { ...sMap };
    for (const [iterStr, val] of Object.entries(fMap)) {
      const iter = Number(iterStr);
      if (Object.hasOwn(sMap, iter) && sMap[iter] !== val) {
        conflict ??= `conflicting BENCH_ITER between stdout and results file: ${workload}#${iter}`;
      }
      mergedIterations[workload][iter] = val;
    }
  }

  for (const [key, value] of Object.entries(file.meta)) {
    if (Object.hasOwn(stream.meta, key) && stream.meta[key] !== value) {
      conflict ??= `conflicting BENCH_META between stdout and results file: ${key}`;
    }
  }

  return {
    iterations: mergedIterations,
    meta: { ...stream.meta, ...file.meta },
    done: stream.done || file.done,
    benchError: stream.benchError ?? file.benchError ?? conflict,
  };
}

/** Last `n` non-empty lines of `output`, excluding structured BENCH_* lines. */
function tail(output: string, n: number): string {
  return output
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l !== '' && !l.startsWith('BENCH_'))
    .slice(-n)
    .join('\n');
}

function summarizeFailure(stdout: string, stderr: string): string {
  const parts = [tail(stderr, 5), tail(stdout, 5)].filter(Boolean);
  const summary = parts.join('\n').split('\n').join(' | ');
  return summary.length > ERROR_MAX_CHARS ? summary.slice(0, ERROR_MAX_CHARS - 1) + '…' : summary;
}

function benchStderrError(stderr: string): string | null {
  if (/value too great for base|division by 0|invalid arithmetic operator|syntax error.*(?:operand|operator)/i.test(stderr)) {
    return `benchmark timer arithmetic failed: ${summarizeFailure('', stderr)}`;
  }
  return parseBenchOutput(stderr).benchError;
}

export function evaluateParsedOutput(
  parsed: ParsedBenchOutput,
  totalMs: number,
  exitCode: number,
  stdout: string,
  stderr: string,
  options: EvaluateOptions = {},
): RealCpuTimingResult {
  const { meta, done } = parsed;
  const manifest = options.manifest ?? loadBundleManifest();
  let benchError = benchStderrError(stderr) ?? parsed.benchError;

  if (!benchError && exitCode !== 0) {
    benchError = `benchmark command exited with code ${exitCode}: ${summarizeFailure(stdout, stderr)}`;
  }

  const iterations = positiveInteger(meta.iterations);
  if (!benchError && iterations !== EXPECTED_ITERATIONS) {
    benchError = `unexpected iteration count: got ${meta.iterations ?? 'missing'}, expected ${EXPECTED_ITERATIONS}`;
  }

  const workloadTimeoutSec = positiveInteger(meta.workload_timeout_sec);
  if (!benchError && workloadTimeoutSec !== WORKLOAD_TIMEOUT_SEC) {
    benchError = `unexpected workload timeout: got ${meta.workload_timeout_sec ?? 'missing'}, expected ${WORKLOAD_TIMEOUT_SEC}`;
  }

  if (!benchError && !benchOutputComplete(parsed, EXPECTED_ITERATIONS)) {
    benchError = `incomplete benchmark output: expected BENCH_DONE, usable_cpus/logical_cpus, parallel_workers, and ${EXPECTED_ITERATIONS} iterations for all ${WORKLOAD_NAMES.length} workloads`;
  }

  const usableCpus = positiveInteger(meta.usable_cpus ?? meta.logical_cpus);
  const vcpus = usableCpus;
  if (!benchError && usableCpus === undefined) {
    benchError = 'invalid usable_cpus / logical_cpus metadata';
  }

  const nprocRaw = positiveInteger(meta.nproc_raw);
  const rawCgroupCpus = meta.cgroup_cpus;
  const cgroupCpus =
    rawCgroupCpus === undefined || rawCgroupCpus === 'none'
      ? undefined
      : positiveInteger(rawCgroupCpus);
  if (!benchError && rawCgroupCpus !== undefined && rawCgroupCpus !== 'none' && cgroupCpus === undefined) {
    benchError = `invalid cgroup_cpus metadata: ${rawCgroupCpus}`;
  }

  const tierVcpus = positiveInteger(meta.tier_vcpus);
  const parallelWorkers = positiveInteger(meta.parallel_workers);
  if (!benchError && parallelWorkers === undefined) {
    benchError = 'invalid parallel_workers metadata';
  }
  if (!benchError && options.expectedVcpus !== undefined) {
    if (tierVcpus !== options.expectedVcpus) {
      benchError = `unexpected tier_vcpus metadata: got ${meta.tier_vcpus ?? 'missing'}, expected ${options.expectedVcpus}`;
    } else {
      const expectedWorkers = computeExpectedParallelWorkers(options.expectedVcpus, cgroupCpus);
      if (parallelWorkers !== expectedWorkers) {
        benchError = `unexpected parallel_workers metadata: got ${parallelWorkers}, expected ${expectedWorkers} (tier=${options.expectedVcpus}, cgroup=${cgroupCpus ?? 'none'})`;
      }
    }
  } else if (!benchError && tierVcpus !== undefined) {
    const expectedWorkers = computeExpectedParallelWorkers(tierVcpus, cgroupCpus);
    if (parallelWorkers !== expectedWorkers) {
      benchError = `unexpected parallel_workers metadata: got ${parallelWorkers}, expected ${expectedWorkers} (tier=${tierVcpus}, cgroup=${cgroupCpus ?? 'none'})`;
    }
  }

  const expectedBundleArch = bundleArchForMachine(meta.architecture);
  if (!benchError) {
    if (expectedBundleArch === undefined) {
      benchError = `unsupported architecture metadata: ${meta.architecture ?? 'missing'}`;
    } else if (meta.bundle_arch !== expectedBundleArch) {
      benchError = `unexpected bundle_arch metadata: got ${meta.bundle_arch ?? 'missing'}, expected ${expectedBundleArch}`;
    } else if (meta.bundle_sha256 !== manifest.bundles[expectedBundleArch].sha256) {
      benchError = `unexpected bundle_sha256 for ${expectedBundleArch}: got ${meta.bundle_sha256 ?? 'missing'}, expected ${manifest.bundles[expectedBundleArch].sha256}`;
    }
  }

  const zstdLevel = positiveInteger(meta.zstd_level);
  const zstdCorpusBytes = positiveInteger(meta.zstd_corpus_bytes);
  const zstdOutBytes = positiveInteger(meta.zstd_out_bytes);
  if (
    !benchError &&
    (zstdLevel !== EXPECTED_ZSTD_LEVEL ||
      zstdCorpusBytes !== EXPECTED_ZSTD_CORPUS_BYTES ||
      zstdOutBytes !== EXPECTED_ZSTD_OUT_BYTES)
  ) {
    benchError = `unexpected zstd verification metadata: level=${meta.zstd_level}, corpus=${meta.zstd_corpus_bytes}, out=${meta.zstd_out_bytes}`;
  }

  const setupMs = nonNegativeInteger(meta.setup_ms);
  const bundleDownloadMs = nonNegativeInteger(meta.bundle_download_ms);
  const bundleExtractMs = nonNegativeInteger(meta.bundle_extract_ms);
  const memoryKiB = nonNegativeInteger(meta.memory_kib);
  const timedNetRxBytes = nonNegativeInteger(meta.timed_net_rx_bytes);
  const timedNetTxBytes = nonNegativeInteger(meta.timed_net_tx_bytes);
  const timedNetBytes = nonNegativeInteger(meta.timed_net_bytes);

  const baseResult: RealCpuTimingResult = {
    totalMs,
    setupMs,
    bundleDownloadMs,
    bundleExtractMs,
    bundleTag: meta.bundle_tag,
    bundleArch: meta.bundle_arch,
    bundleSha256: meta.bundle_sha256,
    iterations,
    workloadTimeoutSec,
    timedNetRxBytes,
    timedNetTxBytes,
    timedNetBytes,
    vcpus,
    usableCpus,
    nprocRaw,
    ...(cgroupCpus !== undefined ? { cgroupCpus } : {}),
    tierVcpus,
    parallelWorkers,
    cpuModel: meta.cpu_model,
    architecture: meta.architecture,
    kernel: meta.kernel,
    memoryKiB,
    nodeVersion: meta.node_version,
    uvVersion: meta.uv_version,
    pythonVersion: meta.python_version,
    tscVersion: meta.tsc_version,
    vitestVersion: meta.vitest_version,
    pytestVersion: meta.pytest_version,
    done: false,
  };

  // Zero partial scores: any error or incomplete workload immediately fails the run.
  if (benchError || !done) {
    return {
      ...baseResult,
      done: false,
      error: benchError ?? 'benchmark did not emit BENCH_DONE',
    };
  }

  const workloads = {} as Record<WorkloadName, WorkloadStats>;
  const medians = {} as Record<WorkloadName, number>;
  let maxSpreadPct = 0;

  for (const name of WORKLOAD_NAMES) {
    const iterMap = parsed.iterations[name];
    const samples: number[] = [];
    for (let i = 1; i <= EXPECTED_ITERATIONS; i++) {
      samples.push(iterMap[i]);
    }
    const stats = computeWorkloadStats(samples);
    workloads[name] = stats;
    medians[name] = stats.medianMs;
    if (stats.spreadPct > maxSpreadPct) maxSpreadPct = stats.spreadPct;
  }

  const scores = computeCompositeScores(medians);
  const vitestScaling = round2(medians.vitest_single / medians.vitest_multi);
  const pytestScaling = round2(medians.pytest_single / medians.pytest_multi);
  const zstdScaling = round2(medians.zstd_single / medians.zstd_multi);

  return {
    ...baseResult,
    workloads,
    tscSingleMs: medians.tsc_single,
    vitestSingleMs: medians.vitest_single,
    vitestMultiMs: medians.vitest_multi,
    pytestSingleMs: medians.pytest_single,
    pytestMultiMs: medians.pytest_multi,
    zstdSingleMs: medians.zstd_single,
    zstdMultiMs: medians.zstd_multi,
    vitestScaling,
    pytestScaling,
    zstdScaling,
    maxSpreadPct: round2(maxSpreadPct),
    singleThreadIndex: scores.singleThreadIndex,
    multiCoreIndex: scores.multiCoreIndex,
    realCpuIndex: scores.realCpuIndex,
    done: true,
  };
}

export const config = defineBenchmarkConfig({
  benchmarkSlug: 'sandbox-cpu-real-workloads',
  benchmarkName: 'Sandbox CPU (Real Workloads)',
  // One arm per market size tier (each sandbox runs 1 untimed warm-up +
  // 3 timed iterations across all 4 workloads with a per-workload time cap).
  phases: MARKET_SIZE_NAMES.map((name) => ({ name, iterations: 1 })),
  concurrency: 1,
  groupBy: 'round',
  participants: providers,
  scoring: continuousScoring(
    {
      // One composite per market size tier per provider (records carry data.phase).
      groupBy: 'phase',
      metrics: [
        // 50% weight on single-threaded real-workload index (tsc, vitest 1W,
        // pytest -n 0, zstd 1T geometric mean; 100 = calibration reference).
        {
          key: 'singleThreadIndex',
          unit: 'pts',
          floor: 10,
          ceiling: 200,
          higherIsBetter: true,
          weights: { median: 0.35, p95: 0.1, p99: 0.05 },
        },
        // 50% weight on parallel real-workload index (vitest, pytest-xdist,
        // zstd worker_threads with explicit worker count; 100 = reference).
        {
          key: 'multiCoreIndex',
          unit: 'pts',
          floor: 10,
          ceiling: 200,
          higherIsBetter: true,
          weights: { median: 0.35, p95: 0.1, p99: 0.05 },
        },
      ],
      success: {
        requireData: { done: true },
      },
    },
    { singleThreadIndex: 100, multiCoreIndex: 100 },
  ),
  display: {
    metrics: [
      { key: 'realCpuIndex', label: 'Real CPU index', unit: 'pts', direction: 'higher-better', decimals: 1 },
      { key: 'singleThreadIndex', label: 'Single-thread index', unit: 'pts', direction: 'higher-better', decimals: 1 },
      { key: 'multiCoreIndex', label: 'Parallel index', unit: 'pts', direction: 'higher-better', decimals: 1 },
      { key: 'tscSingleMs', label: 'tsc (1T)', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'vitestSingleMs', label: 'vitest (1W)', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'vitestMultiMs', label: 'vitest (parallel)', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'pytestSingleMs', label: 'pytest (1W)', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'pytestMultiMs', label: 'pytest (parallel)', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'zstdSingleMs', label: 'zstd L14 (1T)', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'zstdMultiMs', label: 'zstd L14 (parallel)', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'vitestScaling', label: 'vitest scaling', unit: 'x', direction: 'higher-better', decimals: 2 },
      { key: 'pytestScaling', label: 'pytest scaling', unit: 'x', direction: 'higher-better', decimals: 2 },
      { key: 'zstdScaling', label: 'zstd scaling', unit: 'x', direction: 'higher-better', decimals: 2 },
      { key: 'maxSpreadPct', label: 'Max spread', unit: '%', direction: 'lower-better', decimals: 2 },
      { key: 'timedNetBytes', label: 'Timed net bytes', unit: 'bytes', direction: 'lower-better', decimals: 0 },
      { key: 'parallelWorkers', label: 'Workers', direction: 'higher-better', decimals: 0 },
      { key: 'vcpus', label: 'Usable vCPUs', direction: 'higher-better', decimals: 0 },
      { key: 'setupMs', label: 'Setup time', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'totalMs', label: 'Total time', unit: 'ms', direction: 'lower-better', decimals: 0 },
    ],
    steps: [
      { key: 'create', label: 'Create sandbox' },
      { key: 'real_cpu', label: 'Real-workloads suite' },
      { key: 'tsc_single', label: 'tsc (1T)' },
      { key: 'vitest_single', label: 'vitest (1W)' },
      { key: 'vitest_multi', label: 'vitest (parallel)' },
      { key: 'pytest_single', label: 'pytest (1W)' },
      { key: 'pytest_multi', label: 'pytest (parallel)' },
      { key: 'zstd_single', label: 'zstd L14 (1T)' },
      { key: 'zstd_multi', label: 'zstd L14 (parallel)' },
      { key: 'destroy', label: 'Destroy sandbox' },
    ],
    overview: { defaultMetric: 'compositeScore', defaultLayout: 'ranking' },
  },
});

export interface UploadCapableSandbox {
  filesystem?: {
    writeFile?: (filePath: string, content: string) => Promise<unknown>;
  };
}

/**
 * Stages `benchScript` into `/tmp/cpu-real-workloads.sh` via the filesystem API
 * when available (avoiding exec command-size caps on providers like buddy and
 * miosa), falling back to a single-quoted heredoc command otherwise.
 */
export async function buildLaunchCommand(
  sandbox: UploadCapableSandbox,
  benchScript: string,
  envVars: Record<string, string>,
): Promise<string> {
  const envPrefix = Object.entries(envVars)
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(' ');
  const prefix = envPrefix.length > 0 ? `${envPrefix} ` : '';
  const runLine =
    `if command -v setsid >/dev/null 2>&1; then ` +
    `if setsid -w true >/dev/null 2>&1; then ${prefix}setsid -w bash /tmp/cpu-real-workloads.sh; ` +
    `else (${prefix}setsid bash /tmp/cpu-real-workloads.sh; exit $?); fi; ` +
    `else ${prefix}bash /tmp/cpu-real-workloads.sh; fi`;

  const writeFile = sandbox.filesystem?.writeFile;
  if (typeof writeFile === 'function') {
    try {
      await writeFile.call(sandbox.filesystem, '/tmp/cpu-real-workloads.sh', benchScript);
      return runLine;
    } catch {
      // Fall back to heredoc upload if the provider's filesystem API fails.
    }
  }

  const marker = '__CPU_REAL_WORKLOADS_HEREDOC_' + Math.random().toString(36).slice(2) + '__';
  return `cat > /tmp/cpu-real-workloads.sh <<'${marker}'\n${benchScript}\n${marker}\n${runLine}`;
}

export function buildRetryCommand(
  shellCmd: string,
  pidFile = '/tmp/cpu-real-workloads.pid',
  lockFile = '/tmp/cpu-real-workloads.lock',
): string {
  // Terminate any prior cpu-real-workloads.sh process group AND any active
  // `timeout` child process group via recorded pidfiles (reading PGID from
  // /proc/<pid>/stat with `ps` fallback so slim/BusyBox images work cleanly)
  // rather than `pkill -f`, which matches the retry wrapper `sh -c ...`.
  const qPid = shellQuote(pidFile);
  const qChildPid = shellQuote(`${pidFile}.child`);
  const qLock = shellQuote(lockFile);
  const preKill = [
    `_bp(){ if [ -r "/proc/$1/stat" ]; then IFS= read -r _s < "/proc/$1/stat" 2>/dev/null || true; if [ -n "$_s" ]; then _s="\${_s##*) }"; set -- $_s; printf '%s' "\${3:-}"; return 0; fi; fi; if command -v ps >/dev/null 2>&1; then ps -o pgid= -p "$1" 2>/dev/null | tr -d ' \\t' || true; fi; }`,
    `_my_pgid=$(_bp $$)`,
    `_tpid=''`,
    `_tpgid=''`,
    `if [ -r ${qPid} ]; then read -r _tpid _tpgid < ${qPid} || true; fi`,
    `if [ -z "$_tpid" ] && [ -r ${qLock} ]; then _tpid=$(cat ${qLock} 2>/dev/null | tr -d ' \\t\\n' || true); fi`,
    `if [ -z "$_tpgid" ]; then case "$_tpid" in ''|*[!0-9]*) ;; *) _tpgid=$(_bp "$_tpid") ;; esac; fi`,
    `_cpid=''`,
    `_cpgid=''`,
    `if [ -r ${qChildPid} ]; then read -r _cpid < ${qChildPid} || true; fi`,
    `case "$_cpid" in ''|*[!0-9]*) ;; *) _cpgid=$(_bp "$_cpid") ;; esac`,
    `_sigs=''`,
    `case "$_cpgid" in ''|*[!0-9]*) ;; *) if [ "$_cpgid" -gt 1 ] && [ "$_cpgid" != "$_my_pgid" ]; then _sigs="$_sigs -$_cpgid"; fi ;; esac`,
    `case "$_cpid" in ''|*[!0-9]*) ;; *) if [ "$_cpid" -gt 1 ] && [ "$_cpid" != "$$" ] && [ "$_cpid" != "$PPID" ]; then if [ "$_cpid" != "$_my_pgid" ]; then _sigs="$_sigs -$_cpid"; fi; _sigs="$_sigs $_cpid"; fi ;; esac`,
    `case "$_tpgid" in ''|*[!0-9]*) ;; *) if [ "$_tpgid" -gt 1 ] && [ "$_tpgid" != "$_my_pgid" ]; then _sigs="$_sigs -$_tpgid"; fi ;; esac`,
    `case "$_tpid" in ''|*[!0-9]*) ;; *) if [ "$_tpid" -gt 1 ] && [ "$_tpid" != "$$" ] && [ "$_tpid" != "$PPID" ]; then _sigs="$_sigs $_tpid"; fi ;; esac`,
    `if [ -n "$_sigs" ]; then kill -TERM $_sigs 2>/dev/null || true; _i=0; while [ "$_i" -lt 10 ]; do _alive=0; for _t in $_sigs; do if kill -0 "$_t" 2>/dev/null; then _alive=1; break; fi; done; [ "$_alive" -eq 0 ] && break; sleep 0.2; _i=$((_i + 1)); done; for _t in $_sigs; do if kill -0 "$_t" 2>/dev/null; then kill -KILL "$_t" 2>/dev/null || true; fi; done; fi`,
    `rm -f ${qPid} ${qChildPid}`,
  ].join('; ');
  return `${preKill}; ${shellCmd}`;
}

/** Computes the remaining in-sandbox run timeout after create and destroy reserves. */
export function computeRemainingRunTimeoutMs(
  createElapsedMs: number,
  effectiveDestroyTimeoutMs: number,
): number {
  return Math.max(
    1_000,
    Math.min(SANDBOX_RUN_TIMEOUT_MS, SANDBOX_TOTAL_TIMEOUT_MS - createElapsedMs - effectiveDestroyTimeoutMs),
  );
}

/** Runs the real-workloads benchmark script inside `sandbox` and parses output. */
async function runRealCpuBenchmark(
  sandbox: any,
  providerName: string,
  expectedVcpus: number,
  runTimeout: number,
  manifest: BundleManifest,
): Promise<{ timing: RealCpuTimingResult; output: RealCpuRunOutput }> {
  const benchScript = fs.readFileSync(BENCH_SCRIPT_PATH, 'utf8');
  const overrideBaseUrl = process.env.BENCH_BUNDLE_BASE_URL?.trim();
  const bundleBaseUrl = overrideBaseUrl || manifest.baseUrl;

  const envVars: Record<string, string> = {
    BENCH_PROVIDER: providerName,
    BENCH_TIER_VCPUS: String(expectedVcpus),
    BENCH_ITERATIONS: String(EXPECTED_ITERATIONS),
    BENCH_WORKLOAD_TIMEOUT_SEC: String(WORKLOAD_TIMEOUT_SEC),
    BENCH_BUNDLE_TAG: manifest.tag,
    BENCH_BUNDLE_BASE_URL: bundleBaseUrl,
    BENCH_BUNDLE_SHA256_X64: manifest.bundles['linux-x64'].sha256,
    BENCH_BUNDLE_SHA256_ARM64: manifest.bundles['linux-arm64'].sha256,
  };
  const shellCmd = await buildLaunchCommand(sandbox, benchScript, envVars);
  const retryCmd = buildRetryCommand(shellCmd);

  const totalStart = Date.now();
  let result: { exitCode: number; stdout?: string; stderr?: string };
  const runOnce = (cmd: string, budgetMs: number, note: string) =>
    withTimeout(
      sandbox.runCommand(cmd, { timeout: budgetMs }),
      budgetMs,
      `CPU real-workloads benchmark timed out after ${budgetMs}ms${note}`,
    ) as Promise<{ exitCode: number; stdout?: string; stderr?: string }>;

  try {
    result = await runOnce(shellCmd, runTimeout, '');
  } catch (err: unknown) {
    // Do not retry a timeout — doubling the per-sandbox timeout could breach the 90-min job cap.
    const remainingMs = runTimeout - (Date.now() - totalStart);
    if (isTimeoutError(err) || remainingMs < 30_000) {
      throw err;
    }
    // One transport-level retry absorbs transient provider 5xx / dropped exec streams.
    // Terminate any still-running prior script before launching the retry.
    result = await runOnce(retryCmd, remainingMs, ' (retry)').catch((retryErr: unknown) => {
      const elapsedMs = Date.now() - totalStart;
      throw new Error(
        `runCommand failed after ${elapsedMs}ms (retried once): ${formatError(retryErr)}`,
        { cause: retryErr },
      );
    });
  }
  const totalMs = Date.now() - totalStart;

  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  const exitCode = result.exitCode;

  let parsed = parseBenchOutput(stdout);

  // Recover any dropped mid-stream BENCH_* lines from the mirrored results file.
  const recoveryTimeoutMs = Math.min(30_000, Math.max(5_000, runTimeout - totalMs));
  if (!benchOutputComplete(parsed, EXPECTED_ITERATIONS)) {
    try {
      const fileRead = (await withTimeout(
        sandbox.runCommand('cat /tmp/cpu-real-workloads-results.txt 2>/dev/null || true', {
          timeout: recoveryTimeoutMs,
        }),
        recoveryTimeoutMs,
        'results file read timed out',
      )) as { exitCode: number; stdout?: string; stderr?: string };
      if (fileRead.exitCode !== 0) {
        parsed.benchError ??= `results file recovery failed (exit code ${fileRead.exitCode})`;
      } else {
        parsed.benchError ??= benchStderrError(fileRead.stderr || '');
        if (fileRead.stdout) parsed = mergeBenchOutput(parsed, parseBenchOutput(fileRead.stdout));
      }
    } catch (error) {
      parsed.benchError ??= `results file recovery failed: ${formatError(error)}`;
    }
  }

  const timing = evaluateParsedOutput(parsed, totalMs, exitCode, stdout, stderr, {
    expectedVcpus,
    manifest,
  });
  return { timing, output: { exitCode, stdout, stderr } };
}

function indent(text: string): string {
  return text.split('\n').map((l) => `    ${l}`).join('\n');
}

function workloadPhaseSteps(t: RealCpuTimingResult): TaskStepRecord[] {
  if (t.error || !t.done || !t.workloads) return [];
  return WORKLOAD_NAMES.map((name) => {
    const stats = t.workloads![name];
    return {
      name,
      status: 'success',
      latencyMs: stats.medianMs,
      data: {
        medianMs: stats.medianMs,
        minMs: stats.minMs,
        maxMs: stats.maxMs,
        p95Ms: stats.p95Ms,
        spreadPct: stats.spreadPct,
      },
    };
  });
}

export const task = defineTask<ProviderConfig>(async (ctx) => {
  const p = ctx.participant;
  const { log } = ctx;
  const size = (ctx.phase ?? 'medium') as MarketSize;
  const manifest = loadBundleManifest();
  const compute = p.createCompute();
  const opts = getSandboxOptionsWithResources(p.name, p.sandboxOptions, size);
  if (opts === undefined) {
    throw new TaskError(`provider has no '${size}' size offering`, {
      code: 'size_not_supported',
      data: { size, supported: false, skipped: true, skipReason: `no ${size} offering` },
    });
  }

  const expected = MARKET_SIZES[size];
  const createTimeout = Math.min(p.timeout ?? SANDBOX_CREATE_TIMEOUT_MS, SANDBOX_CREATE_TIMEOUT_MS);
  const effectiveDestroyTimeout = p.destroyTimeoutMs ?? destroyTimeoutMs;
  const createStart = Date.now();
  const createPromise = compute.sandbox.create(opts) as Promise<{ destroy(): Promise<unknown> }>;
  const sandbox = await ctx.step('create', () =>
    withTimeout<{ destroy(): Promise<unknown> }>(
      createPromise,
      createTimeout,
      'Sandbox creation timed out',
    ),
  ).catch((err: unknown) => {
    trackLateCleanup(() => createPromise.then((late) => late.destroy(), () => {}));
    const notProvisioned = templateNotProvisionedReason(p.name, opts, err);
    const message = notProvisioned
      ? `${notProvisioned} (create: ${formatError(err)})`
      : `sandbox create failed after ${Date.now() - createStart}ms: ${formatError(err)}`;
    log('Sandbox create failed', { level: 'error', meta: { provider: p.name, size, error: message } });
    console.error(`  [${p.name}] ${message}`);
    throw new TaskError(message, {
      code: notProvisioned ? 'template_not_provisioned' : 'create_failed',
      data: { size, expectedVcpus: expected.cpus, expectedMemoryMb: expected.memoryMb, error: message },
    });
  });
  const runTimeout = computeRemainingRunTimeoutMs(Date.now() - createStart, effectiveDestroyTimeout);

  let timing: RealCpuTimingResult;
  let output: RealCpuRunOutput | undefined;
  try {
    timing = await ctx.step('real_cpu', async () => {
      const run = await runRealCpuBenchmark(
        sandbox,
        p.name,
        expected.cpus,
        runTimeout,
        manifest,
      );
      output = run.output;
      const t = run.timing;
      if (t.error || !t.done) return t;
      const metrics: JsonObject = {
        totalMs: t.totalMs,
        realCpuIndex: t.realCpuIndex!,
        singleThreadIndex: t.singleThreadIndex!,
        multiCoreIndex: t.multiCoreIndex!,
        tscSingleMs: t.tscSingleMs!,
        vitestSingleMs: t.vitestSingleMs!,
        vitestMultiMs: t.vitestMultiMs!,
        pytestSingleMs: t.pytestSingleMs!,
        pytestMultiMs: t.pytestMultiMs!,
        zstdSingleMs: t.zstdSingleMs!,
        zstdMultiMs: t.zstdMultiMs!,
      };
      if (t.vcpus !== undefined) metrics.vcpus = t.vcpus;
      if (t.parallelWorkers !== undefined) metrics.parallelWorkers = t.parallelWorkers;
      ctx.measure(metrics);
      return t;
    });
  } finally {
    await ctx
      .step(
        'destroy',
        () => withTimeout(sandbox.destroy(), p.destroyTimeoutMs ?? destroyTimeoutMs, 'Destroy timeout'),
        { reportConcurrency: false },
      )
      .catch((err: unknown) => log('destroy failed', { level: 'warn', meta: { error: formatError(err) } }));
    log('sandbox', { level: 'info', meta: { provider: p.name, size, sandboxId: sandboxId(sandbox) } });
  }

  const provisionedUnder =
    (timing.vcpus !== undefined && timing.vcpus < expected.cpus * 0.8) ||
    (timing.memoryKiB !== undefined && timing.memoryKiB < expected.memoryMb * 1024 * 0.8);
  if (provisionedUnder) {
    log('sandbox under-provisioned for tier', {
      level: 'warn',
      meta: {
        provider: p.name,
        size,
        deliveredVcpus: timing.vcpus ?? null,
        cgroupCpus: timing.cgroupCpus ?? null,
        parallelWorkers: timing.parallelWorkers ?? null,
        deliveredMemoryKiB: timing.memoryKiB ?? null,
        expectedVcpus: expected.cpus,
        expectedMemoryMb: expected.memoryMb,
      },
    });
  }

  const data = {
    size,
    expectedVcpus: expected.cpus,
    expectedMemoryMb: expected.memoryMb,
    sizeSpec: PROVIDER_SIZE_OPTIONS[p.name]?.[size] ?? null,
    ...(provisionedUnder ? { provisionedUnder: true } : {}),
    ...(timing as unknown as JsonObject),
  };
  const steps = workloadPhaseSteps(timing);

  if (timing.error || !timing.done) {
    const stdoutTail = output ? tail(output.stdout, OUTPUT_TAIL_LINES) : '';
    const stderrTail = output ? tail(output.stderr, OUTPUT_TAIL_LINES) : '';
    log('CPU real-workloads benchmark failed', {
      level: 'error',
      meta: {
        provider: p.name,
        size,
        totalMs: timing.totalMs,
        ...(output ? { exitCode: output.exitCode } : {}),
        error: timing.error ?? 'unknown failure',
        ...(stdoutTail ? { stdoutTail } : {}),
        ...(stderrTail ? { stderrTail } : {}),
      },
    });
    console.error(
      [
        `  [${p.name}] CPU real-workloads benchmark failed (exit ${output?.exitCode ?? 'n/a'}): ${timing.error}`,
        ...(stderrTail ? ['  --- stderr (tail) ---', indent(stderrTail)] : []),
        ...(stdoutTail ? ['  --- stdout (tail) ---', indent(stdoutTail)] : []),
      ].join('\n'),
    );
    throw new TaskError(timing.error ?? 'CPU real-workloads benchmark failed', {
      code: 'cpu_real_workloads_failed',
      data,
      steps,
    });
  }

  log('CPU real-workloads benchmark completed', {
    level: 'info',
    meta: {
      provider: p.name,
      size,
      expectedVcpus: expected.cpus,
      expectedMemoryMb: expected.memoryMb,
      vcpus: timing.vcpus ?? null,
      cgroupCpus: timing.cgroupCpus ?? null,
      parallelWorkers: timing.parallelWorkers ?? null,
      memoryKiB: timing.memoryKiB ?? null,
      bundleTag: timing.bundleTag ?? null,
      bundleArch: timing.bundleArch ?? null,
      realCpuIndex: timing.realCpuIndex ?? null,
      singleThreadIndex: timing.singleThreadIndex ?? null,
      multiCoreIndex: timing.multiCoreIndex ?? null,
      maxSpreadPct: timing.maxSpreadPct ?? null,
      timedNetBytes: timing.timedNetBytes ?? null,
      cpuModel: timing.cpuModel ?? null,
      architecture: timing.architecture ?? null,
    },
  });

  // Timed workload latency only (sum of 7 median workload durations), excluding
  // untimed setup, warm-up, and create/destroy overhead.
  const timedMedianSumMs = WORKLOAD_NAMES.reduce(
    (sum, name) => sum + (timing.workloads?.[name].medianMs ?? 0),
    0,
  );
  return { data, steps, latencyMs: timedMedianSumMs };
});

export const beforeExit = () => drainLateCleanups();
