/**
 * CLI runner for `defineBenchmark` configs. Owns all platform orchestration
 * (upsert benchmark, create run, plan + drive workers per participant) so a
 * `*.bench.ts` file only has to declare its config and task. The orchestration
 * knobs (iterations / concurrency / staggerDelayMs / groupBy) can be overridden
 * per-invocation via CLI flags.
 *
 * Two execution orderings, chosen by `groupBy`:
 *   'participant' (default) — each participant's tasks run to completion via
 *     `runWorker(client, ...)` (with its pooled concurrency + heartbeat reporting)
 *     before the next participant starts.
 *   'round' — participants take turns: every participant runs its Nth task
 *     before anyone starts their (N+1)th, so all Nth tasks happen back-to-back
 *     under the same conditions. Driven manually via one `BenchmarkReporter`
 *     per participant.
 */
import { execSync } from 'node:child_process';
import os from 'node:os';
import { createBenchmarkClient, BenchmarkApiError, BenchmarkTaskSkippedError } from '@benchsdk/api';
import { resolveAuth } from '@benchsdk/cli';
import type { CliAuth } from '@benchsdk/cli';
import {
  BenchmarkReporter,
  createSystemMetricsCollector,
  filterParticipantsByEnv,
  runWorker,
  selectParticipants,
} from '@benchsdk/worker';
import type { BenchmarkSystemMetricsCollector, BenchmarkSystemMetricsSample } from '@benchsdk/worker';
import { NoAvailableParticipantsError } from './no-available-participants.js';
import { higherIsBetter, lowerIsBetter, score, ScoringSpecError, scoringConfigToSpec, validateScoringSpec } from './scoring.js';
import type {
  BenchmarkClient,
  BenchmarkLogOptions,
  BenchmarkStepOutcome,
  DefineStepOptions,
  JsonObject,
  RunWorkerContext,
  TaskResultRecord,
  TaskStepRecord,
} from '@benchsdk/api';
import type { BaseParticipant } from '@benchsdk/worker';
import { TaskError, defineBenchmarkConfig } from './bench-config.js';
import type {
  BenchmarkConfig,
  BenchmarkRunOutcome,
  BenchmarkShape,
  BenchmarkTask,
  GroupBy,
  ParticipantRecords,
  ResolvedRunConfig,
  TaskContext,
  TaskResult,
  TaskStepOptions,
} from './bench-config.js';
import { LogBuffer } from './log-buffer.js';

export interface CliArgs {
  /** Which platform benchmark to report as (`--benchmark`, aka the benchmark slug). */
  benchmark?: string;
  name?: string;
  /** Named variant from the bench file's `shapes` (`--shape`), swapping in its identity. */
  shape?: string;
  /**
   * Idempotency key (`--run-key`): sibling processes passing the same key share
   * one run (get-or-created), instead of each opening its own.
   */
  runKey?: string;
  iterations?: number;
  concurrency?: number;
  staggerDelayMs?: number;
  /** Wall-clock budget for task execution in ms (`--deadline-ms`). */
  deadlineMs?: number;
  groupBy?: GroupBy;
  /** Participant names from `--provider a,b` (repeatable). */
  providers?: string[];
  /**
   * Scheduled slot this run belongs to (`--scheduled-for`), an ISO-8601
   * timestamp stamped into `config.trigger.scheduledFor` so the platform's
   * reliability slot engine assigns the run to its real slot even when it
   * reports late.
   */
  scheduledFor?: string;
  /** When true, run locally and do not ingest/report to the platform. */
  noIngest?: boolean;
}

function isEnvNoIngest(): boolean {
  const v = process.env.BENCHSDK_NO_INGEST;
  return v === '1' || v?.toLowerCase() === 'true';
}

/**
 * A run-level wall-clock deadline (`deadlineMs`/`--deadline-ms`). Once expired
 * the schedulers stop launching new tasks; in-flight tasks still finish and
 * the run still flushes, reports, and exits 0 — a deadline is a planned end,
 * not a failure.
 */
interface RunDeadline {
  expired(): boolean;
}

function createDeadline(deadlineMs: number | undefined, stopRequested?: () => boolean): RunDeadline | undefined {
  if (deadlineMs === undefined && !stopRequested) return undefined;
  const expiresAt = deadlineMs === undefined ? Infinity : Date.now() + deadlineMs;
  let announced = false;
  return {
    expired() {
      if (stopRequested?.()) return true;
      if (Date.now() < expiresAt) return false;
      if (!announced) {
        announced = true;
        console.log(`  Run deadline reached (${deadlineMs}ms) — finishing in-flight tasks; no new tasks will start.`);
      }
      return true;
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs an array of async functions with a bounded concurrency limit.
 * Results are returned in the same order as the input array.
 */
function runWithConcurrency<T>(fns: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  if (limit >= fns.length || fns.length === 0) {
    return Promise.all(fns.map((fn) => fn()));
  }

  const results = new Array<T>(fns.length);
  let running = 0;
  let completed = 0;
  let nextIndex = 0;

  return new Promise((resolve, reject) => {
    const runNext = () => {
      if (completed === fns.length) {
        resolve(results);
        return;
      }
      while (running < limit && nextIndex < fns.length) {
        const index = nextIndex++;
        running++;
        fns[index]().then(
          (value) => {
            results[index] = value;
            running--;
            completed++;
            runNext();
          },
          (error) => reject(error),
        );
      }
    };
    runNext();
  });
}

const ROUND_REPORTER_CONCURRENCY = 16;
// Round mode sends a participant's queued results at least this often, and
// right after its last round, so a run killed mid-way keeps what finished.
const ROUND_FLUSH_INTERVAL_MS = 10_000;

function getErrorCode(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof (error as { code: unknown }).code === 'string' && (error as { code: string }).code) {
    return (error as { code: string }).code;
  }
  if (error instanceof Error && error.name) return error.name;
  return 'ERROR';
}

function isTaskError(error: unknown): error is TaskError {
  return error instanceof Error && (error instanceof TaskError || error.name === 'TaskError');
}

const STEP_OUTCOME_KEYS = new Set(['stdout', 'stderr', 'error', 'exitCode', 'code', 'signal', 'pid']);

function isStepOutcome(value: unknown): value is BenchmarkStepOutcome {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 0) return false;
  if (!keys.every((k) => STEP_OUTCOME_KEYS.has(k))) return false;
  return typeof o.stdout === 'string' || typeof o.stderr === 'string' || typeof o.error === 'string';
}

interface TimeoutContext {
  stepName: string;
  timeoutMs: number;
  participantSlug?: string;
}

function withTimeout<T>(promise: Promise<T>, { stepName, timeoutMs, participantSlug }: TimeoutContext): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const participant = participantSlug ? ` for participant "${participantSlug}"` : '';
      reject(
        new TaskError(`Step "${stepName}" timed out after ${timeoutMs}ms${participant}`, {
          code: 'step_timeout',
          step: stepName,
          timeoutMs,
        }),
      );
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function runStepInvocations<R>(
  name: string,
  fn: () => Promise<R> | R,
  options: TaskStepOptions | undefined,
  participantSlug?: string,
): Promise<R | R[]> {
  if (options?.concurrency !== undefined) {
    console.warn(`[benchsdk] step "${name}" option "concurrency" is deprecated; use "parallelInvocations"`);
  }

  const requestedParallelism = options?.parallelInvocations ?? options?.concurrency;
  if (requestedParallelism !== undefined && (!Number.isInteger(requestedParallelism) || requestedParallelism < 1)) {
    throw new Error(`step "${name}" parallelInvocations must be an integer >= 1 (got ${requestedParallelism})`);
  }
  const timeoutMs = options?.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
    throw new Error(`step "${name}" timeoutMs must be a number >= 0 (got ${timeoutMs})`);
  }

  const count = requestedParallelism ?? 1;
  const invocations = Array.from({ length: count }, () => {
    const promise = Promise.resolve().then(() => fn());
    if (timeoutMs === undefined) return promise;
    return withTimeout(promise, { stepName: name, timeoutMs, participantSlug });
  });

  if (count === 1) {
    return invocations[0];
  }

  const outcomes = await Promise.allSettled(invocations);
  const results: R[] = [];
  let firstError: unknown;
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') {
      results.push(outcome.value);
    } else if (firstError === undefined) {
      firstError = outcome.reason;
    }
  }
  if (firstError !== undefined) throw firstError;
  return results;
}

async function runStepWithClient<R, C extends number = 1>(
  clientStep: RunWorkerContext['step'],
  name: string,
  fn: () => Promise<R> | R,
  options?: TaskStepOptions & { parallelInvocations?: C; concurrency?: C },
  participantSlug?: string,
): Promise<C extends 1 ? R : R[]> {
  const { parallelInvocations: runnerParallelism, concurrency: deprecatedConcurrency, timeoutMs, ...clientOptions } = options ?? {};
  const clientStepOptions: DefineStepOptions = {
    ...clientOptions,
    timeoutMs,
    stepConcurrency: runnerParallelism ?? deprecatedConcurrency,
  };
  const result = await clientStep(name, () => runStepInvocations(name, fn, options, participantSlug), clientStepOptions);
  return result as C extends 1 ? R : R[];
}

/**
 * Parses the orchestration flags this runner understands, rejecting unknown
 * flags. Supports both `--flag value` and `--flag=value`; `--provider` accepts
 * a comma-separated list and may be repeated.
 *
 * `allowedCustomFlags` lists pass-through flags the benchmark file reads from
 * `process.argv` itself; the runner validates and skips them without choking on
 * their values.
 */
export function parseCliArgs(argv: string[], allowedCustomFlags?: readonly string[]): CliArgs {
  const args: CliArgs = {};
  const unknown: string[] = [];
  const allowed = new Set(allowedCustomFlags ?? []);

  const readValue = (raw: string, i: number): { value: string; nextIndex: number } => {
    const eq = raw.indexOf('=');
    if (eq !== -1) return { value: raw.slice(eq + 1), nextIndex: i };
    return { value: argv[i + 1] ?? '', nextIndex: i + 1 };
  };

  const intFlag = (raw: string, flag: string): number => {
    if (raw.trim() === '') throw new Error(`${flag} expects a value`);
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} expects an integer >= 1 (got "${raw}")`);
    return n;
  };

  const nonNegFlag = (raw: string, flag: string): number => {
    if (raw.trim() === '') throw new Error(`${flag} expects a value`);
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} expects a number >= 0 (got "${raw}")`);
    return n;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    switch (name) {
      // `--slug` is the pre-`--benchmark` spelling, kept working for existing scripts.
      case '--slug':
      case '--benchmark': {
        const { value, nextIndex } = readValue(arg, i);
        if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) {
          throw new Error(`${name} expects a lowercase benchmark slug (got "${value}")`);
        }
        args.benchmark = value;
        i = nextIndex;
        break;
      }
      case '--name': {
        const { value, nextIndex } = readValue(arg, i);
        if (value.trim() === '') throw new Error('--name expects a value');
        args.name = value;
        i = nextIndex;
        break;
      }
      case '--shape': {
        const { value, nextIndex } = readValue(arg, i);
        if (value.trim() === '') throw new Error('--shape expects a value');
        args.shape = value;
        i = nextIndex;
        break;
      }
      case '--run-key': {
        const { value, nextIndex } = readValue(arg, i);
        if (value.trim() === '') throw new Error('--run-key expects a value');
        args.runKey = value;
        i = nextIndex;
        break;
      }
      case '--iterations': {
        const { value, nextIndex } = readValue(arg, i);
        args.iterations = intFlag(value, '--iterations');
        i = nextIndex;
        break;
      }
      case '--concurrency': {
        const { value, nextIndex } = readValue(arg, i);
        args.concurrency = intFlag(value, '--concurrency');
        i = nextIndex;
        break;
      }
      case '--stagger-delay-ms': {
        const { value, nextIndex } = readValue(arg, i);
        args.staggerDelayMs = nonNegFlag(value, '--stagger-delay-ms');
        i = nextIndex;
        break;
      }
      case '--deadline-ms': {
        const { value, nextIndex } = readValue(arg, i);
        args.deadlineMs = intFlag(value, '--deadline-ms');
        i = nextIndex;
        break;
      }
      case '--group-by': {
        const { value, nextIndex } = readValue(arg, i);
        if (value !== 'participant' && value !== 'round') {
          throw new Error(`--group-by expects 'participant' or 'round' (got "${value}")`);
        }
        args.groupBy = value;
        i = nextIndex;
        break;
      }
      case '--provider': {
        const { value, nextIndex } = readValue(arg, i);
        const names = value.split(',').map((s) => s.trim()).filter(Boolean);
        args.providers = [...(args.providers ?? []), ...names];
        i = nextIndex;
        break;
      }
      case '--scheduled-for': {
        const { value, nextIndex } = readValue(arg, i);
        // A full date-time, not just anything Date.parse accepts: a date-only
        // value silently becomes midnight and lands the run on the wrong slot.
        const hasDate = /\d{4}-\d{2}-\d{2}/.test(value);
        const hasTime = /\d{2}:\d{2}/.test(value);
        if (value.trim() === '' || !hasDate || !hasTime || Number.isNaN(Date.parse(value))) {
          throw new Error(`--scheduled-for expects an ISO-8601 timestamp (got "${value}")`);
        }
        args.scheduledFor = value;
        i = nextIndex;
        break;
      }
      case '--no-ingest':
      case '--dry-run':
        args.noIngest = true;
        break;
      default: {
        if (allowed.has(name)) {
          // Skip the flag's value (if supplied as a separate token) so the
          // benchmark file can read it from process.argv itself.
          if (!arg.includes('=')) {
            const next = argv[i + 1];
            if (next && !next.startsWith('-')) {
              i++;
            }
          }
        } else {
          unknown.push(name);
          // Unknown flags that take a value shouldn't report the value as a
          // separate unknown flag.
          if (!arg.includes('=')) {
            const next = argv[i + 1];
            if (next && !next.startsWith('-')) {
              i++;
            }
          }
        }
        break;
      }
    }
  }

  if (unknown.length > 0) {
    throw new Error(`Unknown flag(s): ${unknown.join(', ')}`);
  }

  if (!args.noIngest && isEnvNoIngest()) {
    args.noIngest = true;
  }


  return args;
}

/** Merges CLI overrides over config defaults, filling in knob fallbacks. */
export function mergeConfig<T extends BaseParticipant>(
  config: BenchmarkConfig<T>,
  args: CliArgs,
): ResolvedRunConfig {
  // `--iterations` applies per phase: phases are the arms of one comparison, so
  // scaling them equally keeps the arms comparable, where splitting a total
  // between them would shrink each arm as arms are added. A benchmark that
  // sizes its arms differently (cold probes more than warm) meant that
  // difference, so its counts win over the flag.
  const phases = config.phases;
  const unevenPhases = phases !== undefined && phases.some((p) => p.iterations !== phases[0].iterations);
  if (unevenPhases && args.iterations !== undefined) {
    console.warn('--iterations is ignored because this benchmark sizes its phases individually.');
  }
  const phaseIterations = phases !== undefined && !unevenPhases ? args.iterations : undefined;
  const phaseTotal =
    phases !== undefined
      ? (phaseIterations !== undefined
          ? phaseIterations * phases.length
          : phases.reduce((sum, p) => sum + p.iterations, 0))
      : undefined;
  const resolved: ResolvedRunConfig = {
    iterations: phaseTotal ?? args.iterations ?? config.iterations ?? 1,
    phaseIterations,
    concurrency: args.concurrency ?? config.concurrency ?? 1,
    staggerDelayMs: args.staggerDelayMs ?? config.staggerDelayMs ?? 0,
    deadlineMs: args.deadlineMs ?? config.deadlineMs,
    groupBy: args.groupBy ?? config.groupBy ?? 'participant',
    providers: args.providers ?? config.defaultProviders,
    scheduledFor: args.scheduledFor,
  };
  if (!Number.isInteger(resolved.iterations) || resolved.iterations < 1) {
    throw new Error(`iterations must be an integer >= 1 (got ${resolved.iterations})`);
  }
  if (!Number.isInteger(resolved.concurrency) || resolved.concurrency < 1) {
    throw new Error(`concurrency must be an integer >= 1 (got ${resolved.concurrency})`);
  }
  return resolved;
}

/** One scheduled task slot: which task to run and (optionally) under which phase. */
interface Slot<T extends BaseParticipant = BaseParticipant> {
  phase?: string;
  task: BenchmarkTask<T>;
}

/**
 * Flattens a config into an ordered list of task slots. With `phases`, each
 * phase contributes its own iterations' worth of slots tagged with its name
 * (framework owns the phase boundary — no index arithmetic in the task).
 * Without phases, the task is repeated `iterations` times.
 */
function buildSchedule<T extends BaseParticipant>(
  config: BenchmarkConfig<T>,
  resolved: ResolvedRunConfig,
  task: BenchmarkTask<T>,
): Slot<T>[] {
  if (config.phases?.length) {
    return config.phases.flatMap((phase) =>
      Array.from({ length: resolved.phaseIterations ?? phase.iterations }, () => ({
        phase: phase.name,
        task,
      })),
    );
  }
  return Array.from({ length: resolved.iterations }, () => ({ phase: undefined, task }));
}

type OnResult = (record: TaskResultRecord, meta: { iterations: number; participant: string }) => void;

function defaultOnResult(record: TaskResultRecord, meta: { iterations: number; participant: string }): void {
  const n = record.taskIndex + 1;
  if (record.status === 'success') {
    const data = record.data && Object.keys(record.data).length > 0 ? ` ${JSON.stringify(record.data)}` : '';
    console.log(`  [${meta.participant}] Task ${n}/${meta.iterations}: success${data}`);
  } else {
    const detail = record.data?.errorMessage ?? record.data?.error;
    const suffix = typeof detail === 'string' && detail.length > 0 ? `: ${detail}` : '';
    console.log(`  [${meta.participant}] Task ${n}/${meta.iterations}: FAILED — ${record.errorCode ?? 'unknown error'}${suffix}`);
  }
}

export interface PlatformConfig {
  baseUrl?: string;
  apiKey?: string;
}

export interface RunBenchmarkOptions extends PlatformConfig {
  /** Stop scheduling new tasks while allowing in-flight finally blocks to finish. */
  stopRequested?: () => boolean;
}

/**
 * Resolves `--shape <name>` against the config's declared `shapes`. Throws with
 * the known names if the shape is unknown, so a typo fails loudly instead of
 * silently running the base benchmark.
 */
export function resolveShape<T extends BaseParticipant>(
  config: BenchmarkConfig<T>,
  shapeName: string | undefined,
): BenchmarkShape | undefined {
  if (!shapeName) return undefined;
  const shape = config.shapes?.[shapeName];
  if (!shape) {
    const known = Object.keys(config.shapes ?? {});
    throw new Error(
      known.length > 0
        ? `Unknown --shape "${shapeName}". Known shapes: ${known.join(', ')}.`
        : `Unknown --shape "${shapeName}": this benchmark declares no shapes.`,
    );
  }
  return shape;
}

/**
 * Swaps a shape's identity (and its stable knob) into the config. Only the
 * parts that make it a distinct benchmark move here; scale knobs stay on the
 * CLI, so `mergeConfig` still lets `--concurrency`/`--iterations` win.
 */
function applyShape<T extends BaseParticipant>(
  config: BenchmarkConfig<T>,
  shape: BenchmarkShape | undefined,
): BenchmarkConfig<T> {
  if (!shape) return config;
  return {
    ...config,
    benchmarkSlug: shape.slug,
    benchmarkName: shape.name ?? shape.slug,
    ...(shape.staggerDelayMs !== undefined ? { staggerDelayMs: shape.staggerDelayMs } : {}),
  };
}

/** Applies the `--benchmark`/`--name` overrides, so one entrypoint can report under several benchmarks. */
function applyIdentityOverrides<T extends BaseParticipant>(
  fileConfig: BenchmarkConfig<T>,
  args: CliArgs,
): BenchmarkConfig<T> {
  return {
    ...fileConfig,
    ...(args.benchmark ? { benchmarkSlug: args.benchmark } : {}),
    ...(args.name ? { benchmarkName: args.name } : {}),
  };
}

function dashboardUrlFor(baseUrl: string, organizationSlug: string, benchmarkSlug: string, runId: string): string {
  return `${baseUrl.replace(/\/api\/v1\/?$/, '')}/${organizationSlug}/benchmarks/${benchmarkSlug}/runs/${runId}`;
}

/** The participants a run covers: `--provider` selection, minus any whose env vars are unset. */
function resolveParticipants<T extends BaseParticipant>(config: BenchmarkConfig<T>, resolved: ResolvedRunConfig): T[] {
  const { available, skipped } = filterParticipantsByEnv(selectParticipants(config.participants, resolved.providers));
  for (const s of skipped) {
    console.log(`Skipping ${s.name}: missing ${s.missing.join(', ')}`);
  }
  if (available.length === 0) throw new NoAvailableParticipantsError(skipped);
  return available;
}

/**
 * How this run came to be, for the platform's run record. `BENCH_TRIGGER_SOURCE`
 * (e.g. `platform-retrigger`) is set by a workflow when something other than its
 * own schedule or a human dispatch kicked it off; otherwise the GitHub event
 * name (`schedule`, `workflow_dispatch`) or `manual` outside of CI.
 */
export function resolveTriggerSource(env: NodeJS.ProcessEnv = process.env): string {
  const source = env.BENCH_TRIGGER_SOURCE?.trim();
  if (source) return source;
  return env.GITHUB_EVENT_NAME?.trim() || 'manual';
}

function triggerToJson(env: NodeJS.ProcessEnv = process.env, scheduledFor?: string): JsonObject {
  const requestedBy = env.BENCH_TRIGGER_REQUESTED_BY?.trim();
  const requestId = env.BENCH_TRIGGER_REQUEST_ID?.trim();
  const event = env.GITHUB_EVENT_NAME?.trim();
  return {
    source: resolveTriggerSource(env),
    ...(event ? { event } : {}),
    ...(requestedBy ? { requestedBy } : {}),
    ...(requestId ? { requestId } : {}),
    ...(scheduledFor ? { scheduledFor } : {}),
  };
}

/** Builds a JSON-serializable snapshot of the resolved run execution config. */
export function runConfigToJson<T extends BaseParticipant>(
  config: BenchmarkConfig<T>,
  resolved: ResolvedRunConfig,
  participants: string[],
  env: NodeJS.ProcessEnv = process.env,
): JsonObject {
  const phases = config.phases?.map((phase) => ({
    name: phase.name,
    iterations: resolved.phaseIterations ?? phase.iterations,
  }));
  const runConfig = {
    benchmarkSlug: config.benchmarkSlug,
    benchmarkName: config.benchmarkName,
    ...(resolved.phaseIterations !== undefined ? { phaseIterations: resolved.phaseIterations } : {}),
    ...(phases ? { phases } : {}),
    ...(!config.phases ? { iterations: resolved.iterations } : {}),
    concurrency: resolved.concurrency,
    staggerDelayMs: resolved.staggerDelayMs,
    ...(resolved.deadlineMs !== undefined ? { deadlineMs: resolved.deadlineMs } : {}),
    groupBy: resolved.groupBy,
    ...(config.dimensions ? { dimensions: config.dimensions } : {}),
    ...(config.scoring ? { scoring: config.scoring } : {}),
    participants,
    trigger: triggerToJson(env, resolved.scheduledFor),
  };
  return JSON.parse(JSON.stringify(runConfig)) as JsonObject;
}

/**
 * Runs `config`'s `task` against its participants. Selects participants by
 * `--provider` (if given), env-gates them, then drives them per the resolved
 * `groupBy`. `--shape` swaps in a declared variant's identity; `--benchmark`/
 * `--name` retarget the run at a different platform benchmark, so one entrypoint
 * can report under several slugs. With `--run-key`, sibling processes (e.g. one
 * CI job per provider) get-or-create one shared run and each registers only its
 * own participants.
 */
export async function runBenchmark<T extends BaseParticipant>(
  fileConfig: BenchmarkConfig<T>,
  task: BenchmarkTask<T>,
  argv: string[] = [],
  options: RunBenchmarkOptions = {},
): Promise<BenchmarkRunOutcome> {
  const args = parseCliArgs(argv, fileConfig.customCliFlags);
  const noIngest = args.noIngest ?? isEnvNoIngest();
  const shaped = applyShape(fileConfig, resolveShape(fileConfig, args.shape));
  const config = applyIdentityOverrides(shaped, args);
  const resolved = mergeConfig(config, args);

  if (config.scoring && (
    config.scoring.precision !== undefined || config.scoring.metrics.some((metric) => metric.transform !== undefined)
  )) {
    validateScoringSpec(scoringConfigToSpec(config.scoring));
  }

  let baseUrl = '';
  let apiKey = '';
  let token: string | undefined;
  let orgSlug: string | undefined;
  let orgId: string | undefined;
  let client: BenchmarkClient | null = null;

  const auth: CliAuth | null = noIngest
    ? await resolveAuth({ baseUrl: options.baseUrl, apiKey: options.apiKey }).catch(() => null)
    : await resolveAuth({ baseUrl: options.baseUrl, apiKey: options.apiKey });
  if (auth) {
    baseUrl = auth.apiBaseUrl;
    apiKey = auth.apiKey ?? '';
    token = auth.token;
    orgSlug = auth.orgSlug;
    orgId = auth.orgId;
    client = createBenchmarkClient({
      baseUrl: auth.apiBaseUrl,
      apiKey: auth.apiKey,
      token: auth.token,
      orgSlug: auth.orgSlug,
      orgId: auth.orgId,
    });
  }

  const available = resolveParticipants(config, resolved);

  const schedule = buildSchedule(config, resolved, task);
  const totalTasks = schedule.length;

  const concurrencyLabel = String(resolved.concurrency);
  console.log(`${config.benchmarkName} (self-contained)`);
  console.log(`Date: ${new Date().toISOString()}`);
  if (noIngest) {
    console.log('Dry run: no platform ingest or reporting.\n');
  }
  console.log(
    `Knobs: iterations=${totalTasks}, concurrency=${concurrencyLabel}, ` +
      `staggerDelayMs=${resolved.staggerDelayMs}, groupBy=${resolved.groupBy}` +
      `${resolved.deadlineMs !== undefined ? `, deadlineMs=${resolved.deadlineMs}` : ''}\n`,
  );

  // Declaratively materialize the benchmark from the file/shape identity, which
  // is authoritative (its name lives in the file). A bare `--benchmark X` only
  // *retargets* reporting at a benchmark this file doesn't name, so we don't
  // upsert it — that would rename it to the file's own name.
  const identityIsOurs =
    args.shape !== undefined ||
    args.name !== undefined ||
    !args.benchmark ||
    args.benchmark === fileConfig.benchmarkSlug;

  let runId: string;
  let dashboardUrl: string;
  if (noIngest) {
    runId = 'no-ingest';
    dashboardUrl = '';
  } else {
    {
      const benchmarkConfig: JsonObject = {
        ...(config.scoring ? { scoring: config.scoring as unknown as JsonObject } : {}),
        ...(config.display ? { display: config.display as unknown as JsonObject } : {}),
        ...(config.index ? { index: config.index as unknown as JsonObject } : {}),
        ...(config.reliability ? { reliability: config.reliability as unknown as JsonObject } : {}),
      };
      // Always upsert the target slug so createRun can't 404 on a brand-new
      // --benchmark. A bare retarget leaves an existing benchmark untouched
      // (PUT only writes provided fields), but a missing one is created with
      // the file's name and scoring/display manifest — a new slug has nothing
      // to preserve.
      let initializeTarget = identityIsOurs;
      if (!initializeTarget) {
        try {
          await client!.getBenchmark(config.benchmarkSlug);
        } catch (error) {
          if (!(error instanceof BenchmarkApiError && error.status === 404)) throw error;
          initializeTarget = true;
        }
      }
      const upsertInput: Parameters<BenchmarkClient['upsertBenchmark']>[1] = {};
      if (initializeTarget) {
        upsertInput.name = config.benchmarkName;
        if (config.type !== undefined) upsertInput.type = config.type;
        if (Object.keys(benchmarkConfig).length > 0) upsertInput.config = benchmarkConfig;
      }
      await client!.upsertBenchmark(config.benchmarkSlug, upsertInput);
    }

    const runConfig = client
      ? runConfigToJson(config, resolved, available.map((p) => p.name))
      : {};

    if (args.runKey) {
      // Shared run: get-or-created by key, so sibling processes (one per provider)
      // converge on one run. Opened participant-sized — register only the
      // providers this process runs and let each sibling register its own, so the
      // run lists exactly who's benchmarked and each brings its own task count.
      const { run, organizationSlug } = await client!.createRun(config.benchmarkSlug, {
        runKey: args.runKey,
        config: runConfig,
        ciRunId: process.env.COMPUTESDK_RUN_ID || undefined,
      });
      runId = run.id;
      dashboardUrl = dashboardUrlFor(baseUrl, organizationSlug, config.benchmarkSlug, run.id);
      for (const participant of available) {
        await client!.upsertParticipant(config.benchmarkSlug, runId, participant.name, { totalTasks });
      }
      console.log(`Shared run (key "${args.runKey}"): ${run.name} (${runId})`);
      console.log(`View at: ${dashboardUrl}\n`);
    } else {
      const { run, organizationSlug } = await client!.createRun(config.benchmarkSlug, {
        totalTasks,
        workerCount: 1,
        participants: available.map((p) => p.name),
        config: runConfig,
        ciRunId: process.env.COMPUTESDK_RUN_ID || undefined,
      });
      runId = run.id;
      dashboardUrl = dashboardUrlFor(baseUrl, organizationSlug, config.benchmarkSlug, run.id);
      console.log(`Run created: ${run.name} (${runId})`);
      console.log(`View at: ${dashboardUrl}\n`);
    }
  }

  const onResult = defaultOnResult;
  // The deadline covers task execution only — the setup above (auth, run
  // creation) and the reporting below always run to completion.
  const deadline = createDeadline(resolved.deadlineMs, options.stopRequested);

  let participantRecords: ParticipantRecords[];
  if (resolved.groupBy === 'round') {
    participantRecords = await runGroupedByRound(config, schedule, available, resolved, client, runId, baseUrl, apiKey, token, orgSlug, orgId, onResult, noIngest, deadline);
  } else {
    participantRecords = await runGroupedByParticipant(config, schedule, available, resolved, client, runId, onResult, noIngest, deadline);
  }

  const stoppedEarly =
    deadline !== undefined &&
    deadline.expired() &&
    participantRecords.some((p) => p.records.length < schedule.length);
  console.log(`All done${options.stopRequested?.() ? ' (cancelled — partial results)' : stoppedEarly ? ' (stopped at deadline — partial results)' : ''}. ${noIngest ? 'No platform run created.' : `View at: ${dashboardUrl}`}`);
  const outcome: BenchmarkRunOutcome = {
    runId,
    dashboardUrl,
    participants: participantRecords,
    config: resolved,
    ...(stoppedEarly ? { stoppedEarly: true } : {}),
  };
  if (!noIngest && client && (config.onScore || config.scoring)) {
    try {
      const spec = config.onScore
        ? await config.onScore(lowerIsBetter, higherIsBetter)
        : scoringConfigToSpec(config.scoring!, config.dimensions, config.display);
      const scored = score(outcome, spec, config.display?.metrics);
      const run = {
        gitSha: process.env.GITHUB_SHA ?? getGitSha(),
        gitRef: process.env.GITHUB_REF_NAME ?? process.env.GITHUB_REF ?? getGitRef(),
        triggeredBy: resolveTriggerSource(),
        nodeVersion: process.version,
        platform: os.platform(),
        arch: os.arch(),
      };
      await client.submitRunSummary(config.benchmarkSlug, runId, {
        run,
        results: scored,
        ...(config.scoring ? { scoring: config.scoring as unknown as JsonObject } : {}),
      });
    } catch (err) {
      // A ScoringSpecError means the scoring spec is misconfigured (e.g. metric
      // weights don't sum to 1.0) — an authoring bug, not a transient submit
      // failure, so it must fail the run rather than degrade to a warning.
      if (err instanceof ScoringSpecError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[benchsdk-runner] failed to submit run summary: ${message}`);
    }
  }
  if (config.onComplete) await config.onComplete(outcome);
  return outcome;
}

export interface RunBenchmarkWorkerOptions<T extends BaseParticipant = BaseParticipant> {
  benchmarkSlug: string;
  benchmarkName?: string;
  runKey?: string;
  participant: T;
  task: BenchmarkTask<T>;
  iterations?: number;
  concurrency?: number;
  staggerDelayMs?: number;
  groupBy?: GroupBy;
  noIngest?: boolean;
}

/**
 * One-shot helper: run a single participant's worker for a benchmark without
 * creating a `*.bench.ts` file. This is a convenience wrapper around
 * `runBenchmark` that builds a minimal `BenchmarkConfig` from the supplied
 * options.
 */
export async function runBenchmarkWorker<T extends BaseParticipant>(
  options: RunBenchmarkWorkerOptions<T>,
): Promise<BenchmarkRunOutcome> {
  const config = defineBenchmarkConfig({
    benchmarkSlug: options.benchmarkSlug,
    benchmarkName: options.benchmarkName ?? options.benchmarkSlug,
    participants: [options.participant],
    iterations: options.iterations ?? 1,
    concurrency: options.concurrency ?? 1,
    staggerDelayMs: options.staggerDelayMs ?? 0,
    groupBy: options.groupBy ?? 'participant',
    defaultProviders: [options.participant.name],
  });
  const argv: string[] = [];
  if (options.runKey) argv.push('--run-key', options.runKey);
  if (options.noIngest) argv.push('--dry-run');
  return runBenchmark(config, options.task, argv);
}

function getGitSha(): string | undefined {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch {
    return undefined;
  }
}

function getGitRef(): string | undefined {
  if (process.env.GITHUB_REF_NAME) return process.env.GITHUB_REF_NAME;
  if (process.env.GITHUB_REF) return process.env.GITHUB_REF;
  try {
    return execSync('git rev-parse --abbrev-ref HEAD', { encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch {
    return undefined;
  }
}

/**
 * 'participant' ordering: one `runWorker` call per participant, in turn.
 * `staggerDelayMs` here launches task N at `workerStart + N * staggerDelayMs`
 * (vs. round mode's fixed delay between rounds — intentionally different).
 * `TaskResult.steps`/`latencyMs` are ignored in this path: the platform
 * worker owns step timing and latency.
 */
async function runGroupedByParticipant<T extends BaseParticipant>(
  config: BenchmarkConfig<T>,
  schedule: Slot<T>[],
  available: T[],
  resolved: ResolvedRunConfig,
  client: BenchmarkClient | null,
  runId: string,
  onResult: OnResult,
  noIngest: boolean,
  deadline?: RunDeadline,
): Promise<ParticipantRecords[]> {
  const participantRecords: ParticipantRecords[] = [];
  for (const participant of available) {
    if (deadline?.expired()) {
      // A participant that never started still appears (empty records) so the
      // run reports it as skipped rather than silently dropping it — and so
      // `stoppedEarly` sees an incomplete schedule.
      participantRecords.push({ participant: participant.name, records: [] });
      continue;
    }
    console.log(`${'='.repeat(70)}`);
    console.log(`  Participant: ${participant.name}`);
    console.log('='.repeat(70));

    // When running without platform ingest, execute the schedule locally.
    if (noIngest || !client) {
      const records: TaskResultRecord[] = [];
      let rampStartMs: number | undefined;
      let nextIndex = 0;
      const logBuffer = new LogBuffer();

      const runSlot = async (scheduleIndex: number) => {
        if (resolved.staggerDelayMs > 0) {
          rampStartMs ??= Date.now();
          const waitMs = rampStartMs + scheduleIndex * resolved.staggerDelayMs - Date.now();
          if (waitMs > 0) await sleep(waitMs);
          // The sleep may have outlasted the budget — don't launch late.
          if (deadline?.expired()) return;
        }
        const slot = schedule[scheduleIndex];
        const record = await runTaskRecord(slot.task, participant, scheduleIndex, scheduleIndex, slot.phase, logBuffer);
        onResult(record, { iterations: schedule.length, participant: participant.name });
        records.push(record);
      };

      const worker = async () => {
        while (nextIndex < schedule.length && !deadline?.expired()) {
          const index = nextIndex++;
          await runSlot(index);
        }
      };

      await Promise.all(Array.from({ length: resolved.concurrency }, () => worker()));
      records.sort((a, b) => a.taskIndex - b.taskIndex);

      const ok = records.filter((r) => r.status === 'success').length;
      console.log(`  Done: ${ok}/${records.length} succeeded.\n`);
      participantRecords.push({ participant: participant.name, records });
      continue;
    }

    // Anchors the ramp to the worker's start, so a pool narrower than the task
    // count can't inflate launch offsets: a task whose slot frees after its
    // scheduled launch time starts immediately instead of sleeping index*delay.
    let rampStartMs: number | undefined;
    await client.planWorkers(config.benchmarkSlug, runId, participant.name);

    const result = await runWorker(client, {
      benchmarkSlug: config.benchmarkSlug,
      runId: runId,
      participantSlug: participant.name,
      concurrency: resolved.concurrency,
      task: async (ctx: RunWorkerContext) => {
        // `ctx.taskIndex` is the platform's global index; the schedule is
        // indexed from the worker's own task range start.
        const scheduleIndex = ctx.taskIndex - ctx.assignment.taskRange.start;
        if (resolved.staggerDelayMs > 0) {
          rampStartMs ??= Date.now();
          const waitMs = rampStartMs + scheduleIndex * resolved.staggerDelayMs - Date.now();
          if (waitMs > 0) await sleep(waitMs);
          // The stagger sleep may have outlasted the budget: the worker
          // launched this task before the deadline, so abandon it without a
          // record rather than report a late result or a fake error.
          if (deadline?.expired()) {
            throw new BenchmarkTaskSkippedError('Run deadline passed during stagger wait');
          }
        }
        const slot = schedule[scheduleIndex];
        // The client owns step timing, `measure` attribution, and worker-log
        // upload; the runner just threads them onto the task context. The runner
        // wraps `ctx.step` so per-step `timeoutMs` and `concurrency` work in
        // participant mode as well.
        // Tagged before the task runs, not after: measures survive a thrown
        // task, so a failed record still carries its phase and can be grouped
        // (and filtered) alongside the successful records of that phase.
        if (slot.phase) ctx.measure({ phase: slot.phase });
        try {
          const taskResult = await slot.task({
            participant,
            taskIndex: scheduleIndex,
            phase: slot.phase,
            step: (name, fn, options) => runStepWithClient(ctx.step, name, fn, options, participant.name),
            measure: ctx.measure,
            log: ctx.log,
          });
          return taskResult?.data;
        } catch (error) {
          // Mirrors the 'round' path: a TaskError's domain data is preserved on
          // the failure record instead of being dropped for the error message.
          if (isTaskError(error) && error.data) ctx.measure(error.data);
          throw error;
        }
      },
      onResult: (record) => onResult(record, { iterations: schedule.length, participant: participant.name }),
      stopRequested: () => deadline?.expired() ?? false,
    });

    if (!result.assignment) {
      console.error(`  No pending worker to claim for run ${runId} — it may already be fully claimed.`);
      participantRecords.push({ participant: participant.name, records: result.records ?? [] });
      continue;
    }

    const ok = result.records.filter((r) => r.status === 'success').length;
    console.log(`  Done: ${ok}/${result.records.length} succeeded.\n`);
    participantRecords.push({ participant: participant.name, records: result.records });
  }

  return participantRecords;
}

/**
 * 'round' ordering: claim one `BenchmarkReporter` per participant up front,
 * then loop rounds, running one task per participant per round and streaming
 * each result to its reporter. Steps are built manually (no `runWorker`
 * to own them) via a shim that mirrors the platform's record shape.
 */
async function runGroupedByRound<T extends BaseParticipant>(
  config: BenchmarkConfig<T>,
  schedule: Slot<T>[],
  available: T[],
  resolved: ResolvedRunConfig,
  client: BenchmarkClient | null,
  runId: string,
  baseUrl: string,
  apiKey: string | undefined,
  token: string | undefined,
  orgSlug: string | undefined,
  orgId: string | undefined,
  onResult: OnResult,
  noIngest: boolean = false,
  deadline?: RunDeadline,
): Promise<ParticipantRecords[]> {
  const reporters = new Map<string, BenchmarkReporter | null>();
  const logBuffers = new Map<string, LogBuffer>();
  const failed = new Map<string, boolean>();
  const workerPlanningFailed = new Set<string>();
  const recordsByParticipant = new Map<string, TaskResultRecord[]>();
  const lastFlushAt = new Map<string, number>();
  // A single collector for the whole run: round mode interleaves every
  // participant in this one shared Node process, so per-participant CPU/memory
  // can't be isolated — a sample reflects the whole process, not one slice of
  // it. We therefore sample once per round (not once per participant) and
  // upload a single `system-metrics` artifact, rather than N duplicates that
  // would falsely imply isolated per-participant usage. (Separate artifacts
  // only make sense when workers genuinely run on separate VMs, one per
  // participant, as the client `runWorker` path does.) Created only when at
  // least one participant has a reporter to upload to — nothing else reads it.
  let metricsCollector: BenchmarkSystemMetricsCollector | undefined;
  const metricsSamples: BenchmarkSystemMetricsSample[] = [];

  for (const participant of available) {
    reporters.set(participant.name, null);
    logBuffers.set(participant.name, new LogBuffer());
    failed.set(participant.name, false);
    recordsByParticipant.set(participant.name, []);
  }

  await runWithConcurrency(
    available.map((participant) => async () => {
      if (noIngest || !client) return;
      // One worker per participant drives every round sequentially. The platform
      // reads `targetConcurrency` as tasks-per-worker, so it must be the full
      // schedule length — otherwise only one task is planned and every record
      // past the first falls outside the worker's task range.
      let planWorkersFailed = false;
      let planWorkersError: unknown;
      try {
        await client.planWorkers(config.benchmarkSlug, runId, participant.name, {
          workerCount: 1,
          targetConcurrency: schedule.length,
        });
      } catch (error) {
        planWorkersFailed = true;
        planWorkersError = error;
        console.warn(`  ${participant.name}: worker planning failed (${planWorkersError instanceof Error ? planWorkersError.message : String(planWorkersError)}) — trying to claim a worker anyway.`);
      }
      let reporter: BenchmarkReporter | null = null;
      try {
        reporter = await BenchmarkReporter.claim({
          baseUrl,
          apiKey,
          token,
          orgSlug,
          orgId,
          benchmarkSlug: config.benchmarkSlug,
          runId: runId,
          participantSlug: participant.name,
          processKind: 'process',
          processKey: process.env.HOSTNAME ?? 'local',
        });
      } catch (error) {
        console.warn(`  ${participant.name}: reporter claim failed (${error instanceof Error ? error.message : String(error)}) — running without platform reporting.`);
      }
      if (!reporter) {
        if (planWorkersFailed) workerPlanningFailed.add(participant.name);
        console.warn(`  ${participant.name}: could not claim a platform worker — running without platform reporting.`);
      }
      reporters.set(participant.name, reporter);
    }),
    ROUND_REPORTER_CONCURRENCY,
  );

  // Create one shared collector only after all claims settle, so setup tasks
  // cannot race to create or sample it.
  if ([...reporters.values()].some((reporter) => reporter !== null)) {
    metricsCollector = createSystemMetricsCollector();
    metricsSamples.push(await metricsCollector.sample());
  }

  console.log(`Interleaving ${available.length} participant(s), ${schedule.length} round(s) each.\n`);

  for (let i = 0; i < schedule.length; i++) {
    if (deadline?.expired()) break;
    const slot = schedule[i];
    // Round mode staggers a fixed delay between rounds (vs. participant mode's per-task stagger).
    if (resolved.staggerDelayMs > 0 && i > 0) {
      await sleep(resolved.staggerDelayMs);
      // The round sleep may have outlasted the budget.
      if (deadline?.expired()) break;
    }
    const roundFns = available.map((participant) => async () => {
      // Queued behind `concurrency`: check again so later participants don't
      // launch their task after the deadline.
      if (deadline?.expired()) return;
      const reporter = reporters.get(participant.name) ?? null;
      const logBuffer = logBuffers.get(participant.name)!;
      const record = await runTaskRecord(
        slot.task,
        participant,
        i,
        (reporter?.taskIndexStart ?? 0) + i,
        slot.phase,
        logBuffer,
      );
      if (record.status !== 'success') failed.set(participant.name, true);
      onResult(record, { iterations: schedule.length, participant: participant.name });
      const final = i === schedule.length - 1;
      const flush = final || Date.now() - (lastFlushAt.get(participant.name) ?? 0) >= ROUND_FLUSH_INTERVAL_MS;
      if (flush) lastFlushAt.set(participant.name, Date.now());
      reporter?.recordResult(record, { flush, final });
      const participantRecords = recordsByParticipant.get(participant.name)!;
      participantRecords.push(record);
      // Round mode drives the worker by hand, so nothing reports progress
      // unless we do: without this the platform shows 0 done for the whole run.
      if (reporter) {
        reporter.setProgress({
          done: participantRecords.length,
          inFlight: 0,
          errors: participantRecords.filter((item) => item.status !== 'success').length,
          total: schedule.length,
        });
        await reporter.heartbeat();
      }
    });
    await runWithConcurrency(roundFns, resolved.concurrency);
    // Sampled once per round rather than on a wall-clock timer: round mode runs
    // everything sequentially in this one loop, so a round boundary is the
    // natural, already-existing cadence. Taken after the whole round (not per
    // participant) since the sample covers the shared process, not one slice.
    if (metricsCollector) metricsSamples.push(await metricsCollector.sample());
  }

  // One shared collector for the whole process — a final sample (before stop,
  // which disables the event-loop monitor), then upload a single
  // `system-metrics` artifact via any one reporter (all participants ran in
  // this process, so the metrics belong to the run, not to any one of them).
  if (metricsCollector) metricsSamples.push(await metricsCollector.sample());
  metricsCollector?.stop();
  // The SDK only has a worker-scoped artifact API, so this single artifact is
  // necessarily filed under one reporter's worker. Tag it as process-scoped
  // with the full participant list so consumers don't mistake it for that one
  // participant's isolated usage — the metrics cover every participant that ran
  // in this shared process, not just the reporter it happened to upload through.
  const metricsReporter = available.map((p) => reporters.get(p.name)).find((r): r is BenchmarkReporter => Boolean(r));
  if (metricsReporter && metricsSamples.length > 0) {
    await metricsReporter
      .uploadArtifact({
        kind: 'system-metrics',
        contentType: 'application/x-ndjson',
        name: 'metrics.jsonl',
        metadata: { scope: 'shared-process', participants: available.map((p) => p.name) },
        body: metricsSamples.map((sample) => JSON.stringify(sample)).join('\n') + '\n',
      })
      .catch(() => {});
  }

  await runWithConcurrency(
    available.map((participant) => async () => {
      const reporter = reporters.get(participant.name) ?? null;
      const logBuffer = logBuffers.get(participant.name)!;
      if (reporter && !logBuffer.isEmpty()) {
        await reporter
          .uploadArtifact({ kind: 'coordinator.log', contentType: 'text/plain', name: 'worker.log', body: logBuffer.toText() })
          .catch(() => {});
      }
      await reporter?.finish(failed.get(participant.name) ?? false);
    }),
    ROUND_REPORTER_CONCURRENCY,
  );

  for (const participant of available) {
    console.log(`  ${participant.name}: done${failed.get(participant.name) ? ' (with errors)' : ''}.`);
  }
  const unreported = available.filter((p) => workerPlanningFailed.has(p.name) || reporters.get(p.name)?.reportFailed);
  if (unreported.length > 0) {
    console.error(
      `Could not report results to the platform for ${unreported.length} participant(s): ${unreported.map((p) => p.name).join(', ')}. ` +
        'Their results are missing from the platform; the [benchsdk] warnings above have the request errors.',
    );
  }

  return available.map((p) => ({ participant: p.name, records: recordsByParticipant.get(p.name) ?? [] }));
}

/** Merges a task's data payload with the current phase tag (if any). */
function mergeData(data: JsonObject | undefined, phase: string | undefined): JsonObject | undefined {
  const merged = { ...(data ?? {}), ...(phase ? { phase } : {}) };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Runs one task for the manual 'round' path, building its `TaskResultRecord`.
 * Honors the full `TaskResult` (task-owned data/steps/latency) and `TaskError`
 * (preserves domain data + steps on failure). Framework-timed `ctx.step` calls
 * and task-owned `result.steps` are both recorded.
 */
async function runTaskRecord<T extends BaseParticipant>(
  task: BenchmarkTask<T>,
  participant: T,
  scheduleIndex: number,
  taskIndex: number,
  phase: string | undefined,
  logBuffer: LogBuffer,
): Promise<TaskResultRecord> {
  const startedAtMs = Date.now();
  const record: TaskResultRecord = {
    taskIndex,
    status: 'success',
    startedAt: new Date(startedAtMs).toISOString(),
  };
  const frameworkSteps: TaskStepRecord[] = [];
  const taskMeasures: JsonObject = {};
  // Mirrors the client worker: `measure` lands on the active step (if any),
  // else on task-level measurements folded into `record.data`.
  let activeStep: TaskStepRecord | null = null;

  const ctx: TaskContext<T> = {
    participant,
    taskIndex: scheduleIndex,
    phase,
    async step<R, C extends number = 1>(
      name: string,
      fn: () => Promise<R> | R,
      options?: TaskStepOptions & { parallelInvocations?: C; concurrency?: C },
    ): Promise<C extends 1 ? R : R[]> {
      const stepStartedAtMs = Date.now();
      const stepRecord: TaskStepRecord = {
        name,
        status: 'success',
        startedAt: new Date(stepStartedAtMs).toISOString(),
        completedAt: new Date(stepStartedAtMs).toISOString(),
        latencyMs: 0,
      };
      const requestedParallelism = options?.parallelInvocations ?? options?.concurrency;
      if (requestedParallelism !== undefined) stepRecord.concurrency = requestedParallelism;
      if (options?.timeoutMs !== undefined) stepRecord.timeoutMs = options.timeoutMs;
      const previousStep = activeStep;
      activeStep = stepRecord;
      try {
        const result = await runStepInvocations<R>(name, fn, options, participant.name);
        const outcome: BenchmarkStepOutcome =
          options?.captureOutput !== false && !Array.isArray(result) && isStepOutcome(result)
            ? (result as BenchmarkStepOutcome)
            : {};
        logBuffer.step(taskIndex, name, outcome);
        return result as C extends 1 ? R : R[];
      } catch (error) {
        stepRecord.status = 'error';
        stepRecord.errorCode = isTaskError(error) ? error.code ?? error.name : getErrorCode(error);
        logBuffer.step(taskIndex, name, { error: error instanceof Error ? error.message : String(error) });
        throw error;
      } finally {
        activeStep = previousStep;
        stepRecord.completedAt = new Date().toISOString();
        stepRecord.latencyMs = Date.now() - stepStartedAtMs;
        frameworkSteps.push(stepRecord);
      }
    },
    measure(data) {
      if (activeStep) {
        activeStep.data = { ...(activeStep.data ?? {}), ...data };
      } else {
        Object.assign(taskMeasures, data);
      }
    },
    log(message, metaOrOptions) {
      logBuffer.line(`[task ${taskIndex}] ${message}`, metaOrOptions);
    },
  };

  let result: TaskResult | void = undefined;
  try {
    result = await task(ctx);
    record.data = mergeData({ ...taskMeasures, ...(result?.data ?? {}) }, phase);
  } catch (error) {
    record.status = 'error';
    if (isTaskError(error)) {
      record.errorCode = error.code ?? error.name;
      record.data = mergeData({ ...taskMeasures, ...(error.data ?? {}) }, phase);
      if (error.steps?.length) frameworkSteps.push(...error.steps);
    } else {
      record.errorCode = getErrorCode(error);
      record.data = mergeData(
        { ...taskMeasures, errorMessage: error instanceof Error ? error.message : String(error) },
        phase,
      );
    }
  } finally {
    const endMs = Date.now();
    record.completedAt = new Date(endMs).toISOString();
    record.latencyMs =
      record.status === 'success' && result && typeof result.latencyMs === 'number'
        ? result.latencyMs
        : endMs - startedAtMs;
    const taskSteps = record.status === 'success' && result?.steps ? result.steps : [];
    const allSteps = [...frameworkSteps, ...taskSteps];
    // A task that declared no steps is recorded as a single implicit 'task'
    // step, matching the client worker's behavior.
    if (allSteps.length === 0) {
      allSteps.push({
        name: 'task',
        status: record.status === 'success' ? 'success' : 'error',
        startedAt: record.startedAt,
        completedAt: record.completedAt,
        latencyMs: record.latencyMs,
        errorCode: record.errorCode ?? null,
        data: Object.keys(taskMeasures).length > 0 ? { ...taskMeasures } : undefined,
      });
    }
    record.steps = allSteps;
  }

  return record;
}
