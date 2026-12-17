import { gunzip as gunzipCallback } from 'node:zlib';
import { promisify } from 'node:util';
import { getBenchmarkApiKeyFromEnv } from './auth-env';
import { createEnvSecretRedactor, createSecretRedactor, redactBody } from './redact';

const gunzip = promisify(gunzipCallback);
import type {
  BenchmarkArchiveResult,
  BenchmarkArtifact,
  BenchmarkArtifactDownload,
  BenchmarkAssignment,
  BenchmarkClient,
  BenchmarkClientConfig,
  BenchmarkParticipant,
  BenchmarkParticipantLogs,
  BenchmarkPauseInput,
  ParticipantExclusion,
  ParticipantExclusionInput,
  BenchmarkPauseState,
  BenchmarkReliabilityDay,
  BenchmarkReliabilityInput,
  BenchmarkReliabilityRange,
  BenchmarkResource,
  BenchmarkRunAgainRequest,
  BenchmarkRunAgainStatus,
  BenchmarkRun,
  BenchmarkResultsOverview,
  BenchmarkResultsOverviewInput,
  BenchmarkRunImports,
  BenchmarkRunResults,
  BenchmarkRunSummaryInput,
  BenchmarkRunTaskResults,
  BenchmarkRunTaskResultsInput,
  BenchmarkRunTaskIterations,
  BenchmarkRunStepIterations,
  BenchmarkRunTimeline,
  BenchmarkRunTimelineInput,
  BenchmarkRunIterationInput,
  BenchmarkMatrix,
  BenchmarkModelIndex,
  BenchmarkRunOverview,
  BenchmarkRunOverviewInput,
  BenchmarkRunWorker,
  BenchmarkRunWorkerSummary,
  BenchmarkWorkerAttempt,
  CreateWorkerArtifactInput,
  CreateWorkerArtifactResponse,
  ClaimWorkerInput,
  CreateRunArtifactInput,
  CreateRunArtifactResponse,
  CreateRunInput,
  BenchmarkSourceDescriptor,
  JsonObject,
  BenchmarkRunList,
  BenchmarkRunListItem,
  BenchmarkRunListResult,
  BenchmarkRunResultsInput,
  ListAllRunsOptions,
  ListBenchmarksOptions,
  ListRunsOptions,
  ActivityOptions,
  BenchmarkActivity,
  ReliabilityCards,
  RunAgainAccepted,
  RunAgainState,
  RunArchiveResult,
  RunDayCursor,
  RunDayPage,
  RunDays,
  RunDaysOptions,
  RunFeed,
  RunFeedFilter,
  RunFeedOptions,
  RunsForDayOptions,
  SendTaskResultsInput,
  PlanWorkersInput,
  TaskResultRecord,
  TaskResultsResponse,
  RunProgress,
  RunAgainInput,
  UpdateBenchmarkInput,
  ForkBenchmarkInput,
  ForkBenchmarkResult,
  UpdateParticipantInput,
  UpdateRunInput,
  UpdateWorkerInput,
  UpsertBenchmarkInput,
  UpsertParticipantInput,
  UploadRunArtifactInput,
  UploadWorkerArtifactInput,
  WorkerConcurrencySample,
  WorkerHeartbeatInput,
} from './types';

const DEFAULT_BASE_URL = 'https://platform.computesdk.com/api/v1';
const MAX_TASK_RESULT_RECORDS = 5000;
const MAX_TASK_RECORD_STEPS = 100;
const MAX_HEARTBEAT_CONCURRENCY_SAMPLES = 20;

export class BenchmarkApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: string,
  ) {
    super(message);
    this.name = 'BenchmarkApiError';
  }
}

/**
 * Thrown by a worker task to abandon it without recording a result — e.g. when a
 * run-level deadline passed while the task was still waiting on a stagger delay.
 * The worker drops the record entirely: the task counts as never launched.
 */
export class BenchmarkTaskSkippedError extends Error {
  constructor(message = 'Task skipped') {
    super(message);
    this.name = 'BenchmarkTaskSkippedError';
  }
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function encodePath(value: string): string {
  return encodeURIComponent(value);
}

/**
 * `/benchmarks/{slug}` — or `/benchmarks/~/{sourceOrg}/{slug}` when the
 * caller names the owning org to disambiguate a shared slug.
 */
function benchmarkPath(slug: string, sourceOrg?: string): string {
  return sourceOrg
    ? `/benchmarks/~/${encodePath(sourceOrg)}/${encodePath(slug)}`
    : `/benchmarks/${encodePath(slug)}`;
}

/** Serialize a BenchmarkRunFilterInput (+results-only `steps`) into query fields. */
function filterParams(input: {
  participants?: string[];
  steps?: string[] | 'all';
  since?: string;
  until?: string;
  timeZone?: string;
}): Record<string, string | undefined> {
  return {
    participant: input.participants?.length ? input.participants.join(',') : undefined,
    steps: input.steps === 'all' ? 'all' : input.steps?.length ? input.steps.join(',') : undefined,
    since: input.since,
    until: input.until,
    timeZone: input.timeZone,
  };
}

function queryString(input: Record<string, number | string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const value = params.toString();
  return value ? `?${value}` : '';
}

function flagParam(value: boolean | undefined): string | undefined {
  return value ? '1' : undefined;
}

function csvParam(values: string[] | undefined): string | undefined {
  return values?.length ? values.join(',') : undefined;
}

function feedFilterParams(filter: RunFeedFilter): Record<string, string | undefined> {
  return {
    benchmarkSlugs: csvParam(filter.benchmarkSlugs),
    includeArchived: flagParam(filter.includeArchived),
    includeMuted: flagParam(filter.includeMuted),
  };
}

function dayCursorParams(cursor: RunDayCursor | undefined): Record<string, string | undefined> {
  if (cursor === undefined) return {};
  return { cursorCreatedAt: cursor.createdAt, cursorId: cursor.id };
}

function iterationsExtraParams(input: BenchmarkRunIterationInput = {}): string {
  const params = new URLSearchParams();
  if (input.participant) params.set('participant', input.participant);
  if (input.steps?.length) params.set('steps', input.steps.join(','));
  const value = params.toString();
  return value ? `&${value}` : '';
}

function getAuthToken(config: BenchmarkClientConfig, baseUrl: string): string | undefined {
  if (config.token) return config.token;
  if (config.apiKey) return config.apiKey;
  if (typeof process !== 'undefined' && process.env.BENCHMARKS_PLATFORM_TOKEN) {
    return process.env.BENCHMARKS_PLATFORM_TOKEN;
  }
  return getBenchmarkApiKeyFromEnv(baseUrl);
}

function getErrorCode(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof (error as { code: unknown }).code === 'string' && (error as { code: string }).code) {
    return (error as { code: string }).code;
  }
  if (error instanceof Error && error.name) return error.name;
  return 'ERROR';
}

function validateTaskResults(input: SendTaskResultsInput): void {
  if (input.records.length > MAX_TASK_RESULT_RECORDS) {
    throw new Error(`Benchmark task result batches are limited to ${MAX_TASK_RESULT_RECORDS} records.`);
  }

  for (const record of input.records) {
    if ((record.steps?.length ?? 0) > MAX_TASK_RECORD_STEPS) {
      throw new Error(`Benchmark task result records are limited to ${MAX_TASK_RECORD_STEPS} steps.`);
    }
  }
}

function validateHeartbeat(input: WorkerHeartbeatInput): void {
  const concurrency = input.concurrency ?? [];
  if (concurrency.length > MAX_HEARTBEAT_CONCURRENCY_SAMPLES) {
    throw new Error(`Benchmark heartbeat concurrency is limited to ${MAX_HEARTBEAT_CONCURRENCY_SAMPLES} samples.`);
  }

  const steps = new Set<string>();
  for (const sample of concurrency) {
    if (steps.has(sample.step)) {
      throw new Error(`Benchmark heartbeat concurrency step values must be unique per heartbeat.`);
    }
    steps.add(sample.step);
  }
}

function normalizeArtifacts(data: { items?: BenchmarkArtifact[]; artifacts?: BenchmarkArtifact[] }): BenchmarkArtifact[] {
  return data.items ?? data.artifacts ?? [];
}

function bodySizeBytes(body: BodyInit): number | undefined {
  if (typeof body === 'string') return new TextEncoder().encode(body).byteLength;
  if (body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString()).byteLength;
  return undefined;
}

function isGzipContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const lowered = contentType.toLowerCase();
  return lowered.includes('gzip') || lowered.includes('x-gzip') || lowered === 'application/gzip';
}

async function downloadArtifactBody(
  doFetch: typeof fetch,
  url: string,
  options?: { contentType?: string; decompress?: boolean },
): Promise<string> {
  const response = await doFetch(url);
  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new BenchmarkApiError(
      `Artifact download failed with ${response.status}`,
      response.status,
      errorBody,
    );
  }
  const buffer = await response.arrayBuffer();
  const responseContentType = response.headers.get('content-type');
  const contentType = options?.contentType ?? responseContentType ?? '';
  if (isGzipContentType(contentType) || options?.decompress) {
    try {
      const decompressed = await gunzip(new Uint8Array(buffer));
      return new TextDecoder().decode(decompressed);
    } catch {
      // Fall through and return the raw body if decompression fails.
    }
  }
  return new TextDecoder().decode(buffer);
}

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_RETRY_DELAYS_MS = [1_000, 3_000];
// 500 is left out: it is usually a deterministic server bug, and the platform
// already retries its own dropped database connections.
const RETRYABLE_STATUS = new Set([408, 429, 502, 503, 504]);
// Worker lifecycle POSTs the platform treats as repeatable: events dedupe on
// (attemptId, sequenceNumber); heartbeat/complete/fail set the same state again.
const RETRY_SAFE_POST = /\/workers\/[^/]+\/(events|heartbeat|complete|fail)$/;
const PLAN_WORKERS_POST = /\/benchmarks\/[^/]+\/runs\/[^/]+\/participants\/[^/]+\/workers$/;
const CREATE_RUN_POST = /\/benchmarks\/[^/]+\/runs$/;

function isRetrySafe(method: string, path: string, body?: JsonObject): boolean {
  if (method === 'GET' || method === 'PUT') return true;
  if (method !== 'POST') return false;
  if (RETRY_SAFE_POST.test(path) || PLAN_WORKERS_POST.test(path)) return true;
  return CREATE_RUN_POST.test(path) && typeof body?.runKey === 'string' && body.runKey.trim().length > 0;
}

function describeFetchError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return `timed out after ${timeoutMs}ms`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** PUTs raw bytes to a presigned artifact upload URL. */
async function uploadArtifactBody(
  doFetch: typeof fetch,
  uploadUrl: string,
  body: BodyInit,
  contentType?: string,
): Promise<void> {
  const uploadResponse = await doFetch(uploadUrl, {
    method: 'PUT',
    headers: contentType ? { 'Content-Type': contentType } : undefined,
    body,
  });
  if (!uploadResponse.ok) {
    const errorBody = await uploadResponse.text().catch(() => '');
    throw new BenchmarkApiError(
      `Benchmark artifact upload failed with ${uploadResponse.status}`,
      uploadResponse.status,
      errorBody,
    );
  }
}

export function createBenchmarkClient(config: BenchmarkClientConfig = {}): BenchmarkClient {
  const baseUrl = trimTrailingSlash(config.baseUrl ?? DEFAULT_BASE_URL);
  const authToken = getAuthToken(config, baseUrl);
  if (!authToken) {
    throw new Error(
      'A platform API key or OAuth token is required. Set COMPUTESDK_API_KEY or BENCHMARKS_PLATFORM_TOKEN in your environment, or pass apiKey/token to createBenchmarkClient. Create an API key at https://platform.computesdk.com in your organization settings (Settings → API keys).'
    );
  }

  const fetchImpl = config.fetch ?? (typeof fetch !== 'undefined' ? fetch : undefined);

  if (!fetchImpl) {
    throw new Error('fetch is not available');
  }
  const doFetch = fetchImpl;
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const retryDelaysMs = config.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const redact = config.secrets ? createSecretRedactor(config.secrets) : createEnvSecretRedactor();

  async function request<T>(method: string, path: string, body?: JsonObject): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    if (config.orgSlug) headers['X-Org-Slug'] = config.orgSlug;
    else if (config.orgId) headers['X-Organization-Id'] = config.orgId;
    const retrySafe = isRetrySafe(method, path, body);
    const payload = body === undefined ? undefined : redact(JSON.stringify(body));

    for (let attempt = 0; ; attempt++) {
      const retryDelayMs = retrySafe ? retryDelaysMs[attempt] : undefined;
      let response: Response;
      let text: string;
      try {
        response = await doFetch(`${baseUrl}${path}`, {
          method,
          headers,
          body: payload,
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
        text = await response.text();
      } catch (error) {
        const reason = describeFetchError(error, requestTimeoutMs);
        // fetch rejects with a TypeError on network failure; anything else
        // (a custom fetch throwing) is not a transport problem worth retrying.
        const transient = error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');
        if (retryDelayMs === undefined || !transient) {
          throw new Error(`Benchmark API request ${method} ${path} failed: ${reason}`, { cause: error });
        }
        console.warn(`[benchsdk] ${method} ${path} failed (${reason}); retrying in ${retryDelayMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        continue;
      }

      if (!response.ok) {
        if (retryDelayMs !== undefined && RETRYABLE_STATUS.has(response.status)) {
          console.warn(`[benchsdk] ${method} ${path} returned ${response.status}; retrying in ${retryDelayMs}ms`);
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          continue;
        }
        throw new BenchmarkApiError(
          `Benchmark API request failed: ${response.status} ${response.statusText}`,
          response.status,
          text,
        );
      }

      return (text ? JSON.parse(text) : {}) as T;
    }
  }

  async function listRunsForDay(day: string, options: RunsForDayOptions = {}): Promise<RunDayPage> {
    return request<RunDayPage>(
      'GET',
      `/benchmarks/runs/day/${encodePath(day)}${queryString({
        ...feedFilterParams(options),
        timeZone: options.timeZone,
        ...dayCursorParams(options.cursor),
      })}`,
    );
  }

  async function sendTaskResults(input: SendTaskResultsInput): Promise<TaskResultsResponse> {
    if (input.records.length === 0) {
      return {};
    }
    validateTaskResults(input);

    return request<TaskResultsResponse>(
      'POST',
      `/benchmarks/${encodePath(input.benchmarkSlug)}/runs/${encodePath(input.runId)}/workers/${encodePath(input.workerId)}/events`,
      {
        type: 'task_results',
        attemptId: input.attemptId,
        sequenceNumber: input.sequenceNumber,
        isFinal: input.isFinal,
        records: input.records as unknown as JsonObject[],
      },
    );
  }

  async function updateWorkerLifecycle(
    action: 'heartbeat' | 'complete' | 'fail' | 'release',
    benchmarkSlug: string,
    runId: string,
    workerId: string,
    attemptId: string,
    extra?: JsonObject,
  ): Promise<{ worker: BenchmarkRunWorker; attempt: BenchmarkWorkerAttempt }> {
    return request<{ worker: BenchmarkRunWorker; attempt: BenchmarkWorkerAttempt }>(
      'POST',
      `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/workers/${encodePath(workerId)}/${action}`,
      { attemptId, ...(extra ?? {}) },
    );
  }

  const client: BenchmarkClient = {
    async upsertBenchmark(slug, input) {
      const data = await request<{ benchmark: BenchmarkResource }>('PUT', `/benchmarks/${encodePath(slug)}`, input as unknown as JsonObject);
      return data.benchmark;
    },

    async getBenchmark(slug) {
      const data = await request<{ benchmark: BenchmarkResource }>('GET', `/benchmarks/${encodePath(slug)}`);
      return data.benchmark;
    },

    async getForeignBenchmark(sourceOrg, slug) {
      return request<{ benchmark: BenchmarkResource; source: BenchmarkSourceDescriptor | null }>(
        'GET',
        benchmarkPath(slug, sourceOrg),
      );
    },

    async forkBenchmark(sourceOrg, slug, input: ForkBenchmarkInput = {}) {
      return request<ForkBenchmarkResult>('POST', `${benchmarkPath(slug, sourceOrg)}/fork`, { ...input });
    },

    async updateBenchmark(slug, input: UpdateBenchmarkInput) {
      const data = await request<{ benchmark: BenchmarkResource }>('PATCH', `/benchmarks/${encodePath(slug)}`, input as unknown as JsonObject);
      return data.benchmark;
    },

    async listBenchmarks(options: ListBenchmarksOptions = {}) {
      const data = await request<{ items?: BenchmarkResource[]; benchmarks?: BenchmarkResource[] }>(
        'GET',
        `/benchmarks${queryString({
          limit: options.limit,
          offset: options.offset,
          status: options.status,
          sort: options.sort,
          order: options.order,
          group: options.group,
          category: csvParam(options.category),
          owner: options.owner,
          q: options.q,
        })}`,
      );
      return data.items ?? data.benchmarks ?? [];
    },

    async setBenchmarkArchived(slug, archived) {
      // A repeat archive is a 409 `conflict`; `archivedRunCount` is absent when nothing moved.
      const data = await request<{ benchmark: BenchmarkResource; archivedRunCount?: number }>(
        'PATCH',
        `/benchmarks/${encodePath(slug)}`,
        { status: archived ? 'archived' : 'active' },
      );
      const result: BenchmarkArchiveResult = { benchmark: data.benchmark };
      if (typeof data.archivedRunCount === 'number') result.archivedRunCount = data.archivedRunCount;
      return result;
    },

    async archiveRuns(runIds, archived = true) {
      // The wire reply is `{ archived: <count>, count }`: `archived` has always
      // been the number of runs changed, and `count` repeats it.
      const data = await request<{ archived?: number; count?: number }>(
        'POST',
        '/benchmarks/runs/archive',
        { runIds, archived },
      );
      const count = typeof data.count === 'number' ? data.count : typeof data.archived === 'number' ? data.archived : 0;
      const result: RunArchiveResult = { archived, count };
      return result;
    },

    async pauseBenchmark(slug, input: BenchmarkPauseInput = {}) {
      const body: JsonObject = {};
      if (input.start !== undefined) body.start = input.start;
      if (input.end !== undefined) body.end = input.end;
      return request<BenchmarkPauseState>('POST', `/benchmarks/${encodePath(slug)}/pause`, body);
    },

    async resumeBenchmark(slug) {
      return request<BenchmarkPauseState>('DELETE', `/benchmarks/${encodePath(slug)}/pause`);
    },

    async listParticipantExclusions() {
      const data = await request<{ exclusions: ParticipantExclusion[] }>('GET', '/participants/exclusions');
      return data.exclusions;
    },

    async createParticipantExclusion(input: ParticipantExclusionInput) {
      const body: JsonObject = {
        participant: input.participant,
        start: input.start,
        end: input.end,
        reason: input.reason,
      };
      if (input.benchmarks !== undefined) body.benchmarks = input.benchmarks;
      return request<ParticipantExclusion>('POST', '/participants/exclusions', body);
    },

    async deleteParticipantExclusion(id) {
      return request<{ deleted: string }>('DELETE', `/participants/exclusions/${encodePath(id)}`);
    },

    async getRunFeed(options: RunFeedOptions = {}) {
      if (options.limit !== undefined && options.runIds?.length) {
        throw new Error('getRunFeed takes either limit or runIds, not both');
      }
      return request<RunFeed>(
        'GET',
        `/benchmarks/runs/summary${queryString({
          ...feedFilterParams(options),
          limit: options.limit,
          runIds: csvParam(options.runIds),
          stats: options.stats === false ? '0' : undefined,
        })}`,
      );
    },

    async listRunDays(options: RunDaysOptions = {}) {
      return request<RunDays>(
        'GET',
        `/benchmarks/runs/days${queryString({ ...feedFilterParams(options), timeZone: options.timeZone })}`,
      );
    },

    listRunsForDay,

    async *listAllRunsForDay(day, options: RunsForDayOptions = {}) {
      const seen = new Set<string>();
      let cursor = options.cursor;
      for (;;) {
        const page = await listRunsForDay(day, { ...options, cursor });
        yield page;
        if (page.nextCursor === null || page.nextCursor === undefined) return;
        const key = JSON.stringify(page.nextCursor);
        // A cursor the platform already handed out would page forever.
        if (seen.has(key)) throw new Error(`The platform repeated the day cursor ${key}; stopping`);
        seen.add(key);
        cursor = page.nextCursor;
      }
    },

    async getReliabilityCards(options: { includeMuted?: boolean } = {}) {
      return request<ReliabilityCards>(
        'GET',
        `/benchmarks/reliability-cards${queryString({ includeMuted: flagParam(options.includeMuted) })}`,
      );
    },

    async getActivity(options: ActivityOptions = {}) {
      return request<BenchmarkActivity>(
        'GET',
        `/benchmarks/activity${queryString({ days: options.days, benchmarkSlug: options.benchmarkSlug })}`,
      );
    },

    async runBenchmarkAgain(slug, input) {
      // No body runs it for everyone; a scope (Just me) is sent as JSON.
      return input?.scope
        ? request<RunAgainAccepted>('POST', `/benchmarks/${encodePath(slug)}/run-again`, { ...input })
        : request<RunAgainAccepted>('POST', `/benchmarks/${encodePath(slug)}/run-again`);
    },

    async getRunAgainState(slug) {
      return request<RunAgainState>('GET', `/benchmarks/${encodePath(slug)}/run-again`);
    },

    async createRun(benchmarkSlug, input) {
      return request<{ run: BenchmarkRun; participants: BenchmarkParticipant[]; organizationSlug: string }>(
        'POST',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs`,
        input as unknown as JsonObject,
      );
    },

    async listRuns(benchmarkSlug, options: ListRunsOptions = {}) {
      const { sourceOrg, limit, offset, archived, ...filter } = options;
      const data = await request<BenchmarkRunList>(
        'GET',
        `${benchmarkPath(benchmarkSlug, sourceOrg)}/runs${queryString({
          limit,
          offset,
          ...filterParams(filter),
          archived,
        })}`,
      );
      // The wire shape is { items, filter, upgrade } but callers iterate the
      // result as an array — attach the envelope fields non-enumerably so
      // both `for (const run of result)` and `result.items` keep working.
      // `.items` stays undefined on a legacy `{ runs: [] }` wire shape
      // (pinned by the public-api contract test).
      const items = (data.items ?? []) as BenchmarkRunListResult;
      Object.defineProperties(items, {
        items: { value: data.items, enumerable: false },
        appliedFilter: { value: data.filter, enumerable: false },
        upgrade: { value: data.upgrade, enumerable: false },
      });
      return items;
    },

    // GET /api/v1/benchmarks/runs — every run the caller can read across all
    // visible benchmarks (own + entitled foreign feeds like Daily
    // subscriptions).
    async listAllRuns(options: ListAllRunsOptions = {}) {
      const data = await request<{ items: BenchmarkRunListItem[] }>(
        'GET',
        `/benchmarks/runs${queryString({
          limit: options.limit,
          offset: options.offset,
          benchmarkSlug: options.benchmarkSlug,
          benchmarkSlugs: csvParam(options.benchmarkSlugs),
          archived: options.archived,
          includeMuted: options.includeMuted === undefined ? undefined : options.includeMuted ? '1' : '0',
        })}`,
      );
      return data.items;
    },

    async getRun(benchmarkSlug, runId) {
      const data = await request<{ run: BenchmarkRun }>('GET', `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}`);
      return data.run;
    },

    async runAgain(benchmarkSlug, runId, input?: RunAgainInput) {
      return request<BenchmarkRunAgainRequest>(
        'POST',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/run-again`,
        (input ?? {}) as JsonObject,
      );
    },

    async getRunAgain(benchmarkSlug, runAgainId) {
      return request<BenchmarkRunAgainStatus>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/run-again/${encodePath(runAgainId)}`,
      );
    },

    async updateRun(benchmarkSlug, runId, input: UpdateRunInput) {
      const data = await request<{ run: BenchmarkRun }>(
        'PATCH',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}`,
        input as unknown as JsonObject,
      );
      return data.run;
    },

    async upsertParticipant(benchmarkSlug, runId, participantSlug, input = {}) {
      const data = await request<{ participant: BenchmarkParticipant }>(
        'PUT',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/participants/${encodePath(participantSlug)}`,
        input as JsonObject,
      );
      return data.participant;
    },

    async listParticipants(benchmarkSlug, runId) {
      const data = await request<{ items?: BenchmarkParticipant[]; participants?: BenchmarkParticipant[] }>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/participants`,
      );
      return data.items ?? data.participants ?? [];
    },

    async getParticipant(benchmarkSlug, runId, participantSlug) {
      const data = await request<{ participant: BenchmarkParticipant }>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/participants/${encodePath(participantSlug)}`,
      );
      return data.participant;
    },

    async updateParticipant(benchmarkSlug, runId, participantSlug, input: UpdateParticipantInput) {
      const data = await request<{ participant: BenchmarkParticipant }>(
        'PATCH',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/participants/${encodePath(participantSlug)}`,
        input as unknown as JsonObject,
      );
      return data.participant;
    },

    async getRunProgress(benchmarkSlug, runId) {
      return request<RunProgress>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/progress`,
      );
    },

    async getParticipantLogs(benchmarkSlug, runId, participantSlug, options = {}) {
      return request<BenchmarkParticipantLogs>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/participants/${encodePath(participantSlug)}/logs${queryString({ maxLines: options.maxLines })}`,
      );
    },

    async listWorkers(benchmarkSlug, runId, participantSlug) {
      const data = await request<{ items?: BenchmarkRunWorker[]; workers?: BenchmarkRunWorker[] }>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/participants/${encodePath(participantSlug)}/workers`,
      );
      return data.items ?? data.workers ?? [];
    },

    async planWorkers(benchmarkSlug, runId, participantSlug, input: PlanWorkersInput = {}) {
      const data = await request<{ items?: BenchmarkRunWorker[]; workers?: BenchmarkRunWorker[] }>(
        'POST',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/participants/${encodePath(participantSlug)}/workers`,
        input as JsonObject,
      );
      return data.items ?? data.workers ?? [];
    },

    async getWorker(benchmarkSlug, runId, workerId) {
      const data = await request<{ worker: BenchmarkRunWorker }>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/workers/${encodePath(workerId)}`,
      );
      return data.worker;
    },

    async updateWorker(benchmarkSlug, runId, workerId, input: UpdateWorkerInput) {
      const data = await request<{ worker: BenchmarkRunWorker }>(
        'PATCH',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/workers/${encodePath(workerId)}`,
        input as unknown as JsonObject,
      );
      return data.worker;
    },

    async claimWorker(benchmarkSlug, runId, participantSlug, input: ClaimWorkerInput = {}) {
      const data = await request<{ assignment: BenchmarkAssignment | null }>(
        'POST',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/participants/${encodePath(participantSlug)}/workers/claim`,
        input as JsonObject,
      );
      return data.assignment;
    },

    sendTaskResults,

    async heartbeatWorker(benchmarkSlug, runId, workerId, input: WorkerHeartbeatInput) {
      validateHeartbeat(input);
      const { attemptId, ...extra } = input;
      if (extra.currentStep == null) {
        delete extra.currentStep;
      }
      return updateWorkerLifecycle('heartbeat', benchmarkSlug, runId, workerId, attemptId, extra as JsonObject);
    },

    releaseWorker(benchmarkSlug, runId, workerId, attemptId) {
      return updateWorkerLifecycle('release', benchmarkSlug, runId, workerId, attemptId);
    },

    completeWorker(benchmarkSlug, runId, workerId, attemptId) {
      return updateWorkerLifecycle('complete', benchmarkSlug, runId, workerId, attemptId);
    },

    failWorker(benchmarkSlug, runId, workerId, attemptId, error) {
      return updateWorkerLifecycle('fail', benchmarkSlug, runId, workerId, attemptId, {
        errorCode: getErrorCode(error),
        errorMessage: error instanceof Error ? error.message : String(error ?? 'Unknown error'),
      });
    },

    async createWorkerArtifact(benchmarkSlug, runId, workerId, input: CreateWorkerArtifactInput) {
      return request<CreateWorkerArtifactResponse>(
        'POST',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/workers/${encodePath(workerId)}/artifacts`,
        input as unknown as JsonObject,
      );
    },

    async uploadWorkerArtifact(benchmarkSlug, runId, workerId, input: UploadWorkerArtifactInput) {
      const body = redactBody(input.body, input.contentType, redact);
      const sizeBytes = bodySizeBytes(body);
      const artifactInput: CreateWorkerArtifactInput = {
        attemptId: input.attemptId,
        kind: input.kind,
        contentType: input.contentType,
        name: input.name,
        metadata: sizeBytes === undefined ? input.metadata : { ...input.metadata, sizeBytes },
      };
      const response = await client.createWorkerArtifact(benchmarkSlug, runId, workerId, artifactInput);
      const uploadUrl = response.uploadUrl ?? response.artifact?.uploadUrl;
      if (!uploadUrl) {
        throw new Error('Benchmark artifact upload URL is missing.');
      }
      await uploadArtifactBody(doFetch, uploadUrl, body, input.contentType);
      return response;
    },

    async createRunArtifact(benchmarkSlug, runId, input: CreateRunArtifactInput) {
      return request<CreateRunArtifactResponse>(
        'POST',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/artifacts`,
        input as unknown as JsonObject,
      );
    },

    async uploadRunArtifact(benchmarkSlug, runId, input: UploadRunArtifactInput) {
      const body = redactBody(input.body, input.contentType, redact);
      const sizeBytes = bodySizeBytes(body);
      const artifactInput: CreateRunArtifactInput = {
        kind: input.kind,
        contentType: input.contentType,
        name: input.name,
        metadata: sizeBytes === undefined ? input.metadata : { ...input.metadata, sizeBytes },
      };
      const response = await client.createRunArtifact(benchmarkSlug, runId, artifactInput);
      const uploadUrl = response.uploadUrl ?? response.artifact?.uploadUrl;
      if (!uploadUrl) {
        throw new Error('Benchmark artifact upload URL is missing.');
      }
      await uploadArtifactBody(doFetch, uploadUrl, body, input.contentType);
      return response;
    },

    async listRunArtifacts(benchmarkSlug, runId, options: { limit?: number; offset?: number } = {}) {
      const data = await request<{ items?: BenchmarkArtifact[]; artifacts?: BenchmarkArtifact[] }>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/artifacts${queryString(options)}`,
      );
      return normalizeArtifacts(data);
    },

    async listWorkerArtifacts(benchmarkSlug, runId, workerId, options: { limit?: number; offset?: number } = {}) {
      const data = await request<{ items?: BenchmarkArtifact[]; artifacts?: BenchmarkArtifact[] }>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/workers/${encodePath(workerId)}/artifacts${queryString(options)}`,
      );
      return normalizeArtifacts(data);
    },

    async getWorkerArtifact(benchmarkSlug, runId, workerId, artifactId) {
      return request<BenchmarkArtifactDownload>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/workers/${encodePath(workerId)}/artifacts/${encodePath(artifactId)}`,
      );
    },

    downloadArtifact(url, options) {
      return downloadArtifactBody(doFetch, url, options);
    },

    async downloadWorkerArtifact(benchmarkSlug, runId, workerId, artifactId) {
      const { artifact, downloadUrl } = await client.getWorkerArtifact(
        benchmarkSlug,
        runId,
        workerId,
        artifactId,
      );
      return downloadArtifactBody(doFetch, downloadUrl, { contentType: artifact.contentType ?? undefined });
    },

    async getBenchmarkResults(benchmarkSlug, input: BenchmarkResultsOverviewInput = {}) {
      const { sourceOrg, limit, offset, ...filter } = input;
      return request<BenchmarkResultsOverview>(
        'GET',
        `${benchmarkPath(benchmarkSlug, sourceOrg)}/results${queryString({ limit, offset, ...filterParams(filter) })}`,
      );
    },

    async getBenchmarkReliability(benchmarkSlug, input: BenchmarkReliabilityInput = {}) {
      const { sourceOrg, metrics, breakdowns, ...rest } = input;
      return request<BenchmarkReliabilityRange | BenchmarkReliabilityDay>(
        'GET',
        `${benchmarkPath(benchmarkSlug, sourceOrg)}/reliability${queryString({
          ...rest,
          metrics: metrics?.length ? metrics.join(',') : undefined,
          breakdown: breakdowns?.length ? breakdowns.join(',') : undefined,
        })}`,
      );
    },

    async getRunResults(benchmarkSlug, runId, input: BenchmarkRunResultsInput = {}) {
      return request<BenchmarkRunResults>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/results${queryString({ participant: input.participants?.join(',') })}`,
      );
    },

    async getRunTaskResults(benchmarkSlug, runId, input: BenchmarkRunTaskResultsInput = {}) {
      return request<BenchmarkRunTaskResults>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/results/tasks${queryString({ bucketSize: input.bucketSize, failureLimit: input.failureLimit })}`,
      );
    },

    async getRunTimeline(benchmarkSlug, runId, input: BenchmarkRunTimelineInput = {}) {
      return request<BenchmarkRunTimeline>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/results/timeline${queryString({ bucketMs: input.bucketMs })}`,
      );
    },

    async getRunTaskIterations(benchmarkSlug, runId, input: BenchmarkRunIterationInput = {}) {
      return request<BenchmarkRunTaskIterations>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/iterations?type=tasks${iterationsExtraParams(input)}`,
      );
    },

    async getRunStepIterations(benchmarkSlug, runId, input: BenchmarkRunIterationInput = {}) {
      return request<BenchmarkRunStepIterations>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/iterations?type=steps${iterationsExtraParams(input)}`,
      );
    },

    async getRunImports(benchmarkSlug, runId) {
      return request<BenchmarkRunImports>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/results/imports`,
      );
    },

    async getRunOverview(benchmarkSlug, runId, input: BenchmarkRunOverviewInput = {}) {
      return request<BenchmarkRunOverview>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/overview${queryString({
          rankBy: input.rankBy,
          stat: input.stat,
          dimension: input.dimension,
        })}`,
      );
    },

    async listRunWorkers(benchmarkSlug, runId, options: { participant?: string } = {}) {
      const data = await request<{ items: BenchmarkRunWorkerSummary[] }>(
        'GET',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/workers${queryString({ participant: options.participant })}`,
      );
      return data.items;
    },

    async downloadWorkerArtifactBytes(benchmarkSlug, runId, workerId, artifactId) {
      const { artifact, downloadUrl } = await client.getWorkerArtifact(benchmarkSlug, runId, workerId, artifactId);
      const response = await doFetch(downloadUrl);
      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        throw new BenchmarkApiError(`Artifact download failed with ${response.status}`, response.status, errorBody);
      }
      return { artifact, bytes: new Uint8Array(await response.arrayBuffer()) };
    },

    async getBenchmarkMatrix(benchmarkSlug, options: { sourceOrg?: string } = {}) {
      return request<BenchmarkMatrix>('GET', `${benchmarkPath(benchmarkSlug, options.sourceOrg)}/matrix`);
    },

    async getModelIndex(benchmarkSlug, options: { sourceOrg?: string } = {}) {
      return request<BenchmarkModelIndex>('GET', `${benchmarkPath(benchmarkSlug, options.sourceOrg)}/model-index`);
    },

    async submitRunSummary(benchmarkSlug, runId, input) {
      await request(
        'POST',
        `/benchmarks/${encodePath(benchmarkSlug)}/runs/${encodePath(runId)}/summary`,
        input as unknown as JsonObject,
      );
    },
  };

  return client;
}
