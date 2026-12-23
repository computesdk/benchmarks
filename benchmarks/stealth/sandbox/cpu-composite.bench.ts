/**
 * Composite CPU benchmark: measures CPU throughput on a mix of work that
 * resembles what coding agents run in a sandbox, instead of one hash function.
 *
 * One iteration = create sandbox → upload and run
 * scripts/cpu-composite-workload.js with node → destroy. The workload times
 * seven components (JavaScript parse, zlib, JSON, regex, sort/allocation, an
 * interpreter loop, SHA-256) on one core and on every logical CPU. Rates are
 * combined here into a weighted geometric mean (see cpu-composite.ts), so a
 * single CPU instruction can move the score by at most its component's
 * weight.
 *
 * Shape matches cpu.bench.ts: one phase per market size tier, `groupBy:
 * 'phase'` scoring, per-vCPU normalization at the purchased tier, and only the
 * in-sandbox work counts toward latency. It uses a separate slug so both can
 * run side by side before anything is swapped in the weekly composite.
 *
 * Run:
 *   pnpm bench:stealth benchmarks/stealth/sandbox/cpu-composite.bench.ts --provider e2b --iterations 1 --no-ingest
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineBenchmarkConfig, defineTask, TaskError } from '@benchsdk/runner';
import type { JsonObject } from '@benchsdk/client';
import { continuousScoring } from './performance-runtime-scoring.js';
import { drainLateCleanups, trackLateCleanup, withTimeout } from '../src/util/timeout.js';
import { formatError } from '../src/util/error.js';
import { sandboxId } from '../src/util/sandbox-id.js';
import { providers } from './providers.js';
import type { ProviderConfig } from './types.js';
import { templateNotProvisionedReason } from './size-templates.js';
import { getSandboxOptionsWithResources, MARKET_SIZES, MARKET_SIZE_NAMES, PROVIDER_SIZE_OPTIONS, type MarketSize } from './sizes.js';
import {
  compositeIndex,
  compositeOutputComplete,
  mergeCompositeOutput,
  parseCompositeOutput,
  uploadCommands,
  type ParsedCompositeOutput,
} from './cpu-composite.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKLOAD_PATH = path.resolve(__dirname, '../scripts/cpu-composite-workload.js');
const REMOTE_WORKLOAD = '/tmp/cpu-composite-workload.js';
const REMOTE_RESULTS = '/tmp/cpu-composite-results.txt';

const timeout = 600_000;
const uploadTimeoutMs = 60_000;
const destroyTimeoutMs = 15_000;

type Sandbox = {
  runCommand(cmd: string, opts?: { timeout?: number }): Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
  destroy(): Promise<unknown>;
};

export const config = defineBenchmarkConfig({
  benchmarkSlug: 'sandbox-cpu-composite',
  benchmarkName: 'Sandbox CPU Composite',
  phases: MARKET_SIZE_NAMES.map((name) => ({ name, iterations: 3 })),
  concurrency: 1,
  groupBy: 'round',
  participants: providers,
  scoring: continuousScoring({
    groupBy: 'phase',
    // Same split as cpu.bench.ts: per-vCPU throughput at the purchased tier,
    // plus single-core speed so weak cores can't hide behind more of them.
    // Index 100 = the reference vCPU in cpu-composite.ts, which scores 50.
    metrics: [
      {
        key: 'compositePerVcpu',
        unit: 'index',
        floor: 0,
        ceiling: 400,
        higherIsBetter: true,
        weights: { median: 0.45, p95: 0.1, p99: 0.05 },
      },
      {
        key: 'compositeSingle',
        unit: 'index',
        floor: 0,
        ceiling: 400,
        higherIsBetter: true,
        weights: { median: 0.3, p95: 0.07, p99: 0.03 },
      },
    ],
    success: { requireData: { done: true } },
  }, { compositePerVcpu: 100, compositeSingle: 100 }),
  display: {
    metrics: [
      { key: 'compositePerVcpu', label: 'Per-vCPU index', unit: 'index', direction: 'higher-better', decimals: 0 },
      { key: 'compositeSingle', label: 'Single-core index', unit: 'index', direction: 'higher-better', decimals: 0 },
      { key: 'compositeMulti', label: 'All-core index', unit: 'index', direction: 'higher-better', decimals: 0 },
      { key: 'vcpus', label: 'vCPUs', direction: 'higher-better', decimals: 0 },
      { key: 'scalingFactor', label: 'Core scaling', unit: 'x', direction: 'higher-better', decimals: 1 },
      { key: 'workloadMs', label: 'Workload time', unit: 'ms', direction: 'lower-better', decimals: 0 },
    ],
    steps: [
      { key: 'create', label: 'Create sandbox' },
      { key: 'upload', label: 'Upload workload' },
      { key: 'cpu', label: 'CPU composite' },
      { key: 'destroy', label: 'Destroy sandbox' },
    ],
    overview: { defaultMetric: 'compositeScore', defaultLayout: 'ranking' },
  },
});

interface CompositeResult {
  workloadMs: number;
  compositeSingle?: number;
  compositeMulti?: number;
  compositePerVcpu?: number;
  scalingFactor?: number;
  /** Raw per-component rates, kept so the index can be recomputed with other weights. */
  singleRates: Record<string, number>;
  multiRates: Record<string, number>;
  vcpus?: number;
  cpuModel?: string;
  architecture?: string;
  kernel?: string;
  node?: string;
  memoryKiB?: number;
  done: boolean;
  error?: string;
}

async function exec(sandbox: Sandbox, cmd: string, ms: number, what: string) {
  return withTimeout(sandbox.runCommand(cmd, { timeout: ms }), ms, `${what} timed out after ${ms}ms`);
}

function tail(text: string, lines = 5): string {
  return text.split('\n').map((l) => l.trimEnd()).filter((l) => l && !l.startsWith('BENCH_')).slice(-lines).join(' | ').slice(0, 1200);
}

async function runComposite(sandbox: Sandbox, runTimeout: number, cpus: number): Promise<CompositeResult> {
  const start = Date.now();
  const result = await exec(sandbox, `node ${REMOTE_WORKLOAD}`, runTimeout, 'CPU composite');
  const workloadMs = Date.now() - start;
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  let parsed: ParsedCompositeOutput = parseCompositeOutput(stdout);

  // Some exec streams drop chunks; the workload mirrors every line to a file.
  if (!compositeOutputComplete(parsed)) {
    try {
      const file = await exec(sandbox, `cat ${REMOTE_RESULTS} 2>/dev/null || true`, 60_000, 'results file read');
      if (file.stdout) parsed = mergeCompositeOutput(parsed, parseCompositeOutput(file.stdout));
    } catch (err) {
      parsed.error ??= `results file recovery failed: ${formatError(err)}`;
    }
  }

  let error = parsed.error ?? parseCompositeOutput(stderr).error;
  if (!error && result.exitCode !== 0) {
    error = `workload exited with code ${result.exitCode}: ${tail(stderr) || tail(stdout)}`;
  }
  if (!error && !compositeOutputComplete(parsed)) {
    error = 'incomplete workload output: expected BENCH_DONE, every component rate and logical_cpus';
  }
  if (!error && parsed.meta.scale !== '1') error = `workload ran at scale ${parsed.meta.scale}, expected 1`;

  const compositeSingle = compositeIndex(parsed.rates.single);
  const compositeMulti = compositeIndex(parsed.rates.multi);
  const vcpus = Number(parsed.meta.logical_cpus) || undefined;
  if (!error && (compositeSingle === undefined || compositeMulti === undefined)) {
    error = 'could not compute composite index';
  }
  return {
    workloadMs,
    ...(!error ? {
      compositeSingle,
      compositeMulti,
      compositePerVcpu: compositeMulti! / cpus,
      scalingFactor: Math.round((compositeMulti! / compositeSingle!) * 100) / 100,
    } : {}),
    singleRates: parsed.rates.single,
    multiRates: parsed.rates.multi,
    vcpus,
    cpuModel: parsed.meta.cpu_model,
    architecture: parsed.meta.architecture,
    kernel: parsed.meta.kernel,
    node: parsed.meta.node,
    memoryKiB: parsed.meta.memory_kib ? Number(parsed.meta.memory_kib) : undefined,
    done: !error && parsed.done,
    ...(error ? { error } : {}),
  };
}

export const task = defineTask<ProviderConfig>(async (ctx) => {
  const p = ctx.participant;
  const { log } = ctx;
  const size = (ctx.phase ?? 'xlarge') as MarketSize;
  const expected = MARKET_SIZES[size];
  const opts = getSandboxOptionsWithResources(p.name, p.sandboxOptions, size);
  if (opts === undefined) {
    throw new TaskError(`provider has no '${size}' size offering`, {
      code: 'size_not_supported',
      data: { size, supported: false, skipped: true, skipReason: `no ${size} offering` },
    });
  }

  const compute = p.createCompute();
  const createStart = Date.now();
  const createPromise = compute.sandbox.create(opts) as Promise<Sandbox>;
  const sandbox = await ctx.step('create', () =>
    withTimeout<Sandbox>(createPromise, p.timeout ?? timeout, 'Sandbox creation timed out'),
  ).catch((err: unknown) => {
    trackLateCleanup(() => createPromise.then((late) => late.destroy(), () => {}));
    const notProvisioned = templateNotProvisionedReason(p.name, opts, err);
    const message = notProvisioned
      ? `${notProvisioned} (create: ${formatError(err)})`
      : `sandbox create failed after ${Date.now() - createStart}ms: ${formatError(err)}`;
    throw new TaskError(message, {
      code: notProvisioned ? 'template_not_provisioned' : 'create_failed',
      data: { size, error: message },
    });
  });

  let result: CompositeResult;
  try {
    await ctx.step('upload', async () => {
      const marker = '__CPU_COMPOSITE_' + Math.random().toString(36).slice(2) + '__';
      for (const cmd of uploadCommands(fs.readFileSync(WORKLOAD_PATH, 'utf8'), REMOTE_WORKLOAD, marker)) {
        const r = await exec(sandbox, cmd, uploadTimeoutMs, 'workload upload');
        if (r.exitCode !== 0) throw new Error(`workload upload exited with code ${r.exitCode}: ${tail(r.stderr ?? '')}`);
      }
    }).catch((err: unknown) => {
      throw new TaskError(`workload upload failed: ${formatError(err)}`, { code: 'upload_failed', data: { size } });
    });

    result = await ctx.step('cpu', async () => {
      const r = await runComposite(sandbox, p.timeout ?? timeout, expected.cpus);
      if (!r.error) {
        ctx.measure({
          workloadMs: r.workloadMs,
          compositeSingle: r.compositeSingle!,
          compositeMulti: r.compositeMulti!,
          compositePerVcpu: r.compositePerVcpu!,
          ...(r.vcpus !== undefined ? { vcpus: r.vcpus } : {}),
        });
      }
      return r;
    });
  } finally {
    await ctx
      .step('destroy', () => withTimeout(sandbox.destroy(), p.destroyTimeoutMs ?? destroyTimeoutMs, 'Destroy timeout'), {
        reportConcurrency: false,
      })
      .catch((err: unknown) => log('destroy failed', { level: 'warn', meta: { error: formatError(err) } }));
    log('sandbox', { level: 'info', meta: { provider: p.name, size, sandboxId: sandboxId(sandbox) } });
  }

  const data = {
    size,
    sizeSpec: PROVIDER_SIZE_OPTIONS[p.name]?.[size] ?? null,
    ...(result as unknown as JsonObject),
  };
  if (result.error) {
    log('CPU composite failed', { level: 'error', meta: { provider: p.name, size, error: result.error } });
    console.error(`  [${p.name}] CPU composite failed: ${result.error}`);
    throw new TaskError(result.error, { code: 'cpu_failed', data });
  }
  log('CPU composite completed', {
    level: 'info',
    meta: {
      provider: p.name,
      size,
      compositeSingle: result.compositeSingle!,
      compositePerVcpu: result.compositePerVcpu!,
      ...(result.vcpus !== undefined ? { vcpus: result.vcpus } : {}),
      ...(result.cpuModel ? { cpuModel: result.cpuModel } : {}),
    },
  });
  return { data, latencyMs: result.workloadMs };
});

export const beforeExit = () => drainLateCleanups();
