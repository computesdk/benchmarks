export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export interface BenchmarkClientConfig {
  /** API base URL. Defaults to https://platform.computesdk.com/api/v1. */
  baseUrl?: string;
  /** Bearer token. Defaults to COMPUTESDK_API_KEY for ComputeSDK and localhost. */
  apiKey?: string;
  /** OAuth/session token. Takes precedence over apiKey when both are set. */
  token?: string;
  /** Explicit organization slug for OAuth requests. Sent as the X-Org-Slug header. */
  orgSlug?: string;
  /** Explicit organization id for OAuth requests. Sent as the X-Organization-Id header (orgSlug takes precedence). */
  orgId?: string;
  /** Custom fetch implementation, mostly useful for tests. */
  fetch?: typeof fetch;
  /** Per-attempt timeout for platform API requests, including reading the body. Defaults to 20000. */
  requestTimeoutMs?: number;
  /**
   * Delays before each retry of a retry-safe request (GETs, PUTs, and the
   * worker events/heartbeat/complete/fail POSTs) after a network error,
   * timeout, or 408/429/502/503/504. Defaults to [1000, 3000]; [] disables retries.
   */
  retryDelaysMs?: number[];
  /**
   * Values redacted from every request body and text artifact before it is
   * sent. Defaults to the credentials in the process environment (see
   * secretValuesFromEnv); [] disables redaction.
   */
  secrets?: string[];
}

export interface BenchmarkResource {
  id: string;
  slug: string;
  name: string;
  status?: string;
  config?: JsonObject;
  defaultRunConfig?: JsonObject;
  organizationId?: string;
  /** Slug of the org that owns the benchmark — distinguishes subscribed feeds from your own. */
  organizationSlug?: string | null;
  tagline?: string | null;
  description?: string | null;
  visibility?: string;
  type?: string;
  /** Set while the org has muted the benchmark (hidden from shared feeds). */
  mutedAt?: string | null;
  confidential?: boolean;
  /** Reliability benchmarks only: every pause window; `end` is null while a pause lasts. */
  reliabilityPauses?: { start: string; end: string | null }[];
  /** List rows (platforms with the directory columns): the category's display name. */
  categoryName?: string | null;
  /** List rows: how many runs the caller can see. */
  runCount?: number;
  /** List rows: the newest visible run, or null when never run. */
  latestRun?: { id: string; status: string; createdAt: string; startedAt: string | null } | null;
  /** List rows: whether the caller (or its org) muted the benchmark. */
  viewerMuted?: boolean;
  /** List rows: confidential, or when unset whether the category is not public. */
  effectiveConfidential?: boolean;
}

/** `GET /benchmarks?status=`: `active` (default), `archived`, or both. */
export type BenchmarkListStatus = 'active' | 'archived' | 'all';

/** The dashboard directory's sortable columns (`GET /benchmarks?sort=`). */
export type BenchmarkListSort = 'name' | 'owner' | 'category' | 'runs' | 'lastRun';
/** The directory's group cards: the public category, any other category, or the caller's own. */
export type BenchmarkListGroup = 'public' | 'stealth' | 'mine';

export interface ListBenchmarksOptions {
  limit?: number;
  offset?: number;
  status?: BenchmarkListStatus;
  /** Sort like the directory; without it, newest benchmark first. */
  sort?: BenchmarkListSort;
  /** With `sort`; defaults to asc for name/owner/category, desc for runs/lastRun. */
  order?: 'asc' | 'desc';
  group?: BenchmarkListGroup;
  /** Category slugs (at most 50). */
  category?: string[];
  /** The owning org's slug. */
  owner?: string;
  /** Case-insensitive search over name, category name and owning org name. */
  q?: string;
}

/** Which runs a run list returns by archive state; the platform defaults to `exclude`. */
export type RunArchivedFilter = 'exclude' | 'include' | 'only';

/** What archiving or restoring a benchmark answers. */
export interface BenchmarkArchiveResult {
  benchmark: BenchmarkResource;
  /** How many of the benchmark's runs the change archived or restored, when the platform reports it. */
  archivedRunCount?: number;
}

/**
 * What `POST /benchmarks/runs/archive` changed. The wire reply is
 * `{ archived: <count>, count }`; the client reports the direction instead.
 */
export interface RunArchiveResult {
  /** `true` when the runs were archived, `false` when they were unarchived. */
  archived: boolean;
  /** How many runs changed. */
  count: number;
}

export interface BenchmarkPauseInput {
  /** ISO timestamp; the platform defaults to now. */
  start?: string;
  /** ISO timestamp; open-ended when omitted. */
  end?: string;
}

export interface BenchmarkPauseState {
  paused: boolean;
  pauses: { start: string; end: string | null }[];
}

/** A window where one participant's results don't count on the org's benchmarks. */
export interface ParticipantExclusion {
  id: string;
  participant: string;
  /** ISO 8601; results at or after it are excluded. */
  start: string;
  /** ISO 8601; results before it are excluded. */
  end: string;
  reason: string;
  /** Benchmark slugs it covers; null for every scored and reliability benchmark the org owns. */
  benchmarks: string[] | null;
  createdAt: string;
}

export interface ParticipantExclusionInput {
  participant: string;
  start: string;
  end: string;
  reason: string;
  /** Limit it to these benchmark slugs; omit for every benchmark the org owns. */
  benchmarks?: string[];
}

/** Filters shared by the org-wide run feed routes (`runs/summary`, `runs/days`, `runs/day/{day}`). */
export interface RunFeedFilter {
  /** Sent as `benchmarkSlugs=a,b`; `~org/slug` names one owner's benchmark. At most 50. */
  benchmarkSlugs?: string[];
  /** Archived runs too (off by default). */
  includeArchived?: boolean;
  /** Runs of muted benchmarks and reliability benchmarks too (off by default). */
  includeMuted?: boolean;
}

export interface RunFeedOptions extends RunFeedFilter {
  /** The newest 1..100 runs; the platform defaults to 100. Cannot be combined with `runIds`. */
  limit?: number;
  /** Refresh these runs (at most 100) instead of reading the newest ones. Cannot be combined with `limit`. */
  runIds?: string[];
  /** `false` skips the ClickHouse stats (sent as `stats=0`; `analytics` is then `skipped`). */
  stats?: boolean;
}

/** One run in the org feed (`orgBenchmarkRunSummarySchema` on the platform). */
export interface RunFeedItem {
  runId: string;
  benchmarkId: string;
  benchmarkSlug: string;
  benchmarkName: string;
  /** `foreign` for a benchmark another org owns (a subscribed feed). */
  benchmarkOwner: 'own' | 'foreign';
  benchmarkOwnerOrgId: string;
  benchmarkOwnerOrgSlug: string;
  label: string;
  provider: string;
  status: 'pending' | 'running' | 'finished' | string;
  isArchived: boolean;
  benchmarkMuted: boolean;
  benchmarkConfidential: boolean;
  canArchive: boolean;
  startedAt: string;
  completedAt: string | null;
  progress: { done: number; inFlight: number; errors: number; total: number };
  /** Set when analytics are unavailable: `progress` is then a placeholder. */
  statsPending?: boolean;
  [key: string]: unknown;
}

/** How a feed answer's stats were read: `unavailable` when ClickHouse is down, `skipped` with `stats: false`. */
export type RunFeedAnalytics = 'ok' | 'unavailable' | 'skipped';

/** `GET /benchmarks/runs/summary`. */
export interface RunFeed {
  runs: RunFeedItem[];
  analytics: RunFeedAnalytics;
}

export interface RunDaysOptions extends RunFeedFilter {
  /** IANA zone that buckets runs into days; the platform defaults to UTC. */
  timeZone?: string;
}

/** `GET /benchmarks/runs/days`. */
export interface RunDays {
  days: { day: string; count: number }[];
  timeZone: string;
}

/** Day-page cursor: the last row's `createdAt` and `id`, sent back as `cursorCreatedAt` and `cursorId`. */
export interface RunDayCursor {
  createdAt: string;
  id: string;
}

export interface RunsForDayOptions extends RunDaysOptions {
  cursor?: RunDayCursor;
}

/** `GET /benchmarks/runs/day/{day}`: one page (150 runs) of a local day. */
export interface RunDayPage {
  day: string;
  timeZone: string;
  runs: RunFeedItem[];
  nextCursor: RunDayCursor | null;
  analytics: RunFeedAnalytics;
}

/** The live part of a reliability card: trailing-24 h uptime, status and check strip. */
export interface ReliabilityCardData {
  config: { intervalMs: number; graceMs: number; target: number | null };
  generatedAt: string;
  uptime: number | null;
  counted: number;
  failed: number;
  paused: boolean;
  scheduler: {
    cells: { start: string; expected: number; fired: number; missed: number; pending: number; paused: number }[];
  };
  participants: {
    slug: string;
    provider: string | null;
    status: { state: 'up' | 'down'; since: string | null; lastFailureAt: string | null; lastCheckAt: string } | null;
    uptime: number | null;
    counted: number;
    failed: number;
    cells: { start: string; passed: number; failed: number }[];
  }[];
  lastCheckAt: string | null;
}

export interface ReliabilityCard {
  benchmark: {
    id: string;
    slug: string;
    name: string;
    ownerOrgSlug: string;
    ownerOrgName: string;
    owner: 'own' | 'foreign';
    muted: boolean;
  };
  card: ReliabilityCardData;
}

/** `GET /benchmarks/reliability-cards`. */
export interface ReliabilityCards {
  cards: ReliabilityCard[];
  /** Visible reliability benchmarks that are muted. */
  mutedCount: number;
}

export interface ActivityOptions {
  /** 1..90; the platform defaults to 30. */
  days?: number;
  /** One benchmark (slug, or `~org/slug`); muted ones count here. */
  benchmarkSlug?: string;
}

/** `GET /benchmarks/activity`: runs per UTC day over the last `days` days, zero-filled. */
export interface BenchmarkActivity {
  days: number;
  benchmarkSlug: string | null;
  series: { date: string; runs: number }[];
}

/** `POST /benchmarks/{slug}/run-again` (202). */
export interface RunAgainAccepted {
  benchmarkSlug: string;
  category: string;
  runAgainId: string;
  /** Path of the request-status route: `/api/v1/benchmarks/{slug}/run-again/{runAgainId}`. */
  statusUrl: string;
  /** "self" for Just me (older platforms omit it: everyone). */
  scope?: 'everyone' | 'self';
  /** Just me: the provider that runs. */
  provider?: string | null;
}

/** Options for `runBenchmarkAgain`: Just me runs only your org's provider, privately. */
export interface RunBenchmarkAgainInput {
  scope?: 'everyone' | 'self';
  /** Just me: which linked provider, when the org has several. */
  provider?: string;
}

/** `GET /benchmarks/{slug}/run-again`: whether the org may run the benchmark again today. */
export interface RunAgainState {
  benchmarkSlug: string;
  /** Null for a benchmark that is not a daily benchmark. */
  category: string | null;
  available: boolean;
  disabledReason: string | null;
  quota: { day: string; used: number; limit: number; resetsAt: string };
  /** Run again → Just me: only your provider, visible only to your org, on its own daily quota. */
  justMe?: {
    available: boolean;
    disabledReason: string | null;
    provider: string | null;
    providers: string[];
    quota: { day: string; used: number; limit: number; resetsAt: string };
  };
}

/**
 * Where a benchmark's `.bench.ts` lives, as attributed by the platform's
 * source registry. Returned on benchmark GETs so `bench fork` can seed a
 * tracked fork without hardcoding the upstream repo.
 */
export interface BenchmarkSourceDescriptor {
  githubOwner: string;
  repo: string;
  /** Repo-relative path of the `.bench.ts` file. */
  path: string;
  ref: string;
}

/** POST /benchmarks/~/{sourceOrg}/{slug}/fork. */
export interface ForkBenchmarkInput {
  /** The fork's slug in your org; defaults to the source slug. */
  slug?: string;
  /** A commit SHA (or other ref) to pin; omitted, the fork tracks the source's branch. */
  ref?: string;
  /** Fork onto a different benchmark you already have at `slug`, keeping its own settings. */
  replaceExisting?: boolean;
}

/** computesdk/benchmarks in your org's ComputeSDK Actions, added by a fork of one of its files. */
export interface ForkActionsSetup {
  repoFullName: string;
  /** True when this fork added the repo; its workflows appear after the first sync. */
  added: boolean;
  /**
   * BENCHMARKS_PLATFORM_API_KEY, which uploads results: `existing` (yours),
   * `created` (a no-spend member key in the repo's vault scope), `at-limit`
   * (none made: your org is at its API key limit), or null when you
   * connected the repo yourself.
   */
  uploadKey: 'existing' | 'created' | 'at-limit' | null;
}

export interface ForkBenchmarkResult {
  benchmark: BenchmarkResource;
  /** The `.bench.ts` the fork tracks (ref is the pinned commit when one was sent). */
  source: BenchmarkSourceDescriptor;
  /** False when the fork already existed, or it forked onto another benchmark. */
  created: boolean;
  /** For a computesdk/benchmarks file; null (or absent on older platforms) otherwise. */
  actions?: ForkActionsSetup | null;
}

export type BenchmarkRunStatus = 'planned' | 'in_progress' | 'completed' | 'failed';
export type BenchmarkWorkerStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface BenchmarkRun {
  id: string;
  benchmarkId: string;
  name?: string | null;
  status: BenchmarkRunStatus | string;
  /** Idempotency key: runs created with the same key (per org + benchmark) are the same run. */
  runKey?: string | null;
  totalTasks: number;
  /** The run declared no size: `totalTasks` is the sum of what its participants declare. */
  participantSized?: boolean;
  workerCount: number;
  config?: JsonObject;
  createdAt?: string;
  updatedAt?: string;
}

/** A run row as returned by the run-listing endpoints (`GET .../runs`).
 * Slimmer than {@link BenchmarkRun}: no config, summary, or creator attribution. */
export interface BenchmarkRunListItem {
  id: string;
  benchmarkId: string;
  organizationId: string;
  name?: string | null;
  status: BenchmarkRunStatus | string;
  totalTasks: number;
  workerCount: number;
  createdAt?: string;
  updatedAt?: string;
  startedAt?: string | null;
  endedAt?: string | null;
  archivedAt?: string | null;
  /** Slug of the org that owns the run — distinguishes curator runs from the caller's own. */
  organizationSlug?: string;
  /** Slug of the benchmark the run belongs to (cross-benchmark listing only). */
  benchmarkSlug?: string;
}

export interface ListAllRunsOptions {
  limit?: number;
  offset?: number;
  /** Restrict the listing to a single benchmark slug. */
  benchmarkSlug?: string;
  /** Restrict the listing to these benchmarks (sent as `benchmarkSlugs=a,b`). */
  benchmarkSlugs?: string[];
  archived?: RunArchivedFilter;
  /**
   * Runs of muted benchmarks are kept by default. `false` (sent as
   * `includeMuted=0`) leaves them out the way the run feeds do, except for
   * benchmarks named in `benchmarkSlug`/`benchmarkSlugs`; `true` sends `1`.
   */
  includeMuted?: boolean;
}

export interface ListRunsOptions extends BenchmarkRunFilterInput {
  limit?: number;
  offset?: number;
  archived?: RunArchivedFilter;
}

export interface BenchmarkRunList {
  items: BenchmarkRunListItem[];
  filter?: BenchmarkResultsFilterEcho | null;
  upgrade?: BenchmarkUpgradePayload | null;
}

/**
 * What `client.listRuns` resolves to: the run array itself (pre-0.8.0
 * callers iterate it directly), with the envelope fields attached as
 * non-enumerable properties — `.items` mirrors the array for 0.8.0
 * callers, and `appliedFilter`/`upgrade` carry the rest of the response
 * without changing what `JSON.stringify` sees.
 */
export type BenchmarkRunListResult = BenchmarkRunListItem[] & {
  items: BenchmarkRunListItem[];
  appliedFilter?: BenchmarkResultsFilterEcho | null;
  upgrade?: BenchmarkUpgradePayload | null;
};

export interface BenchmarkParticipant {
  id: string;
  benchmarkId: string;
  runId: string;
  slug: string;
  label?: string | null;
  provider?: string | null;
  status: BenchmarkRunStatus | string;
  totalTasks: number;
  workerCount: number;
  config?: JsonObject;
}

export interface BenchmarkRunWorker {
  id: string;
  benchmarkId: string;
  runId: string;
  participantId: string;
  workerIndex: number;
  workerCount: number;
  taskIndexStart: number;
  taskIndexEnd: number;
  targetConcurrency: number;
  status: BenchmarkWorkerStatus | string;
  progressDone?: number;
  progressInFlight?: number;
  progressErrors?: number;
  progressTotal?: number;
  currentStep?: string | null;
  concurrency?: WorkerConcurrencySample[];
}

export interface BenchmarkWorkerAttempt {
  id: string;
  benchmarkId: string;
  runId: string;
  participantId: string;
  workerId: string;
  attemptNumber: number;
  status: string;
}

export interface BenchmarkAssignment {
  benchmarkId: string;
  benchmarkSlug: string;
  runId: string;
  participantId: string;
  participantSlug: string;
  provider?: string | null;
  workerId: string;
  workerIndex: number;
  workerCount: number;
  attemptId: string;
  attemptNumber: number;
  taskRange: {
    start: number;
    end: number;
    count: number;
  };
  targetConcurrency: number;
  config?: JsonObject;
}

export interface UpsertBenchmarkInput {
  // Optional so a caller can create-or-touch a slug without renaming an
  // existing benchmark: the API only writes `name` when it is provided.
  name?: string;
  status?: string;
  /**
   * The benchmark's declared type ('standard' | 'index' | 'reliability').
   * Written only when present — an absent key leaves the stored type
   * untouched, so older runners never reset a typed benchmark to 'standard'.
   */
  type?: string;
  config?: JsonObject;
  defaultRunConfig?: JsonObject;
}

export interface UpdateBenchmarkInput {
  name?: string;
  status?: string;
  config?: JsonObject;
  defaultRunConfig?: JsonObject;
  /** `null` clears it. */
  tagline?: string | null;
  /** `null` clears it. */
  description?: string | null;
  muted?: boolean;
}

export interface CreateRunInput {
  /**
   * Idempotency key for get-or-create: sibling callers passing the same key
   * (per org + benchmark) converge on one run instead of each opening its own.
   */
  runKey?: string;
  /** Omit to open a participant-sized run: each participant declares its own size when it registers. */
  totalTasks?: number;
  workerCount?: number;
  participants?: string[];
  config?: JsonObject;
  /**
   * The Actions run that produced this benchmark run. The runner passes
   * `COMPUTESDK_RUN_ID` (injected into every Actions job env), linking the
   * benchmark run back to its workflow logs — same-org only.
   */
  ciRunId?: string;
}

export interface RunAgainInput {
  requestId?: string;
}

export interface BenchmarkRunAgainRequest {
  runAgainId: string;
  actionRunId: string | null;
  created: boolean;
}

export interface BenchmarkRunAgainStatus {
  runAgainId: string;
  runId: string | null;
}

export interface UpdateRunInput {
  status?: BenchmarkRunStatus;
  config?: JsonObject;
}

export interface UpsertParticipantInput {
  label?: string;
  provider?: string;
  status?: string;
  totalTasks?: number;
  workerCount?: number;
  config?: JsonObject;
}

export type UpdateParticipantInput = UpsertParticipantInput;

export interface UpdateWorkerInput {
  status?: BenchmarkWorkerStatus;
  progressDone?: number;
  progressInFlight?: number;
  progressErrors?: number;
  progressTotal?: number;
}

export interface ClaimWorkerInput {
  processKind?: string;
  processKey?: string;
}

export interface PlanWorkersInput {
  workerCount?: number;
  targetConcurrency?: number;
  config?: JsonObject;
}

export interface TaskResultRecord {
  taskIndex: number;
  status: string;
  startedAt?: string;
  completedAt?: string;
  latencyMs?: number;
  firstCommandMs?: number | null;
  errorCode?: string | null;
  steps?: TaskStepRecord[];
  data?: JsonObject;
}

export interface TaskStepRecord {
  name: string;
  status: 'success' | 'error';
  startedAt?: string;
  completedAt?: string;
  latencyMs?: number;
  errorCode?: string | null;
  data?: JsonObject;
  /** Number of parallel invocations requested for this step. */
  concurrency?: number;
  /** Per-iteration timeout in milliseconds applied to this step. */
  timeoutMs?: number;
}

export interface SendTaskResultsInput {
  benchmarkSlug: string;
  runId: string;
  workerId: string;
  attemptId: string;
  sequenceNumber: number;
  isFinal: boolean;
  records: TaskResultRecord[];
}

export interface TaskResultsResponse {
  accepted?: number;
  eventBatchId?: string;
  queued?: boolean;
  eventBatch?: unknown;
  duplicate?: boolean;
  queueMessageId?: string;
}

export interface CreateWorkerArtifactInput {
  attemptId: string;
  kind: string;
  contentType?: string;
  name?: string;
  metadata?: JsonObject;
}

export interface CreateRunArtifactInput {
  kind: string;
  contentType?: string;
  name?: string;
  metadata?: JsonObject;
}

export interface UploadRunArtifactInput extends CreateRunArtifactInput {
  body: BodyInit;
}

export interface UploadWorkerArtifactInput extends CreateWorkerArtifactInput {
  body: BodyInit;
}

export interface BenchmarkArtifact {
  id?: string;
  artifactId?: string;
  benchmarkId?: string;
  runId?: string;
  participantId?: string;
  participantSlug?: string;
  workerId?: string;
  attemptId?: string;
  kind: string;
  name?: string | null;
  contentType?: string | null;
  objectKey?: string;
  uploadUrl?: string;
  uploadUrlExpiresAt?: string;
  /** Presigned GET URL for reading an artifact, returned by single-artifact lookups. */
  downloadUrl?: string;
  downloadUrlExpiresAt?: string;
  metadata?: JsonObject;
  createdAt?: string;
}

export interface BenchmarkArtifactDownload {
  artifact: BenchmarkArtifact;
  downloadUrl: string;
  downloadUrlExpiresAt?: string;
}

export interface BenchmarkWorkerLogLine {
  n: number;
  ts: string | null;
  level: string;
  msg: string;
}

export interface BenchmarkWorkerLog {
  runId: string;
  provider: string;
  lines: BenchmarkWorkerLogLine[];
  totalLines: number;
  okSampleRate: number;
  artifactId?: string;
  attemptId?: string;
}

export interface BenchmarkParticipantWorkerLog {
  workerId: string;
  workerIndex: number;
  status: string;
  artifact: BenchmarkArtifact | null;
  log: BenchmarkWorkerLog | null;
}

export interface BenchmarkParticipantLogs {
  participant: string;
  workers: BenchmarkParticipantWorkerLog[];
}

export interface CreateWorkerArtifactResponse {
  artifact?: BenchmarkArtifact;
  artifactId?: string;
  uploadUrl?: string;
  uploadUrlExpiresAt?: string;
  objectKey?: string;
}

export interface CreateRunArtifactResponse {
  artifact?: BenchmarkArtifact;
  artifactId?: string;
  uploadUrl?: string;
  uploadUrlExpiresAt?: string;
  objectKey?: string;
}

export type BenchmarkLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface BenchmarkLogOptions {
  level?: BenchmarkLogLevel;
  meta?: JsonObject;
}

export interface BenchmarkStepOutcome {
  stdout?: string;
  stderr?: string;
  error?: string;
}

export interface BenchmarkResultLatencySummary {
  min: number | null;
  avg: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export interface BenchmarkResultSummary {
  taskCount: number;
  successCount: number;
  errorCount: number;
  otherCount: number;
  latencyCount: number;
  successRate: number;
  latencyMs: BenchmarkResultLatencySummary;
  firstStartedAt: string | null;
  lastCompletedAt: string | null;
}

export interface BenchmarkParticipantResultSummary extends BenchmarkResultSummary {
  participantSlug: string;
  provider: string | null;
}

export interface BenchmarkStepResultSummary {
  participantSlug: string;
  provider: string | null;
  stepName: string;
  stepCount: number;
  successCount: number;
  errorCount: number;
  otherCount: number;
  latencyCount: number;
  successRate: number;
  latencyMs: BenchmarkResultLatencySummary;
}

/**
 * Shared result/run filter. `since`/`until` take an ISO 8601 timestamp or a
 * bare YYYY-MM-DD (zoned by `timeZone`, default UTC); a date-only `until`
 * includes that whole day. `sourceOrg` routes the request through
 * `/benchmarks/~/{sourceOrg}/{slug}` to disambiguate a shared slug.
 */
export interface BenchmarkRunFilterInput {
  participants?: string[];
  since?: string;
  until?: string;
  timeZone?: string;
  sourceOrg?: string;
}

export interface BenchmarkResultsOverviewInput extends BenchmarkRunFilterInput {
  limit?: number;
  offset?: number;
  /** Step names to include per-run step overviews for, or 'all'. */
  steps?: string[] | 'all';
}

/** The filter the server actually applied, echoed back on /results and /runs. */
export interface BenchmarkResultsFilterEcho {
  participants?: string[];
  steps?: string[] | 'all';
  since?: string;
  until?: string;
  timeZone: string;
}

export interface BenchmarkUpgradePayload {
  offer: 'daily-benchmarks';
  category: string;
  categoryName: string;
  cadence: 'weekly';
  message: string;
  learnMoreUrl: string;
  billingUrl?: string | null;
}

export type BenchmarkAnalyticsReadiness = 'ready' | 'complete' | 'partial' | 'pending' | 'unavailable' | 'failed' | 'importing';

export interface BenchmarkRunAnalyticsSummary {
  status: BenchmarkAnalyticsReadiness;
  eventBatches: number;
  persisted: number;
  queued: number;
  failed: number;
  imports: {
    pending: number;
    importing: number;
    imported: number;
    failed: number;
    missing: number;
  };
}

export interface BenchmarkResultsOverviewAnalytics {
  status: BenchmarkAnalyticsReadiness;
  query: 'available' | 'unavailable';
  error?: string;
}

export interface BenchmarkRunStepOverview extends BenchmarkStepResultSummary {
  runId: string;
  firstStartedAt: string | null;
  lastCompletedAt: string | null;
}

export interface BenchmarkResultsOverviewRun {
  run: BenchmarkRun;
  analytics: BenchmarkRunAnalyticsSummary;
  participants: Array<BenchmarkParticipantResultSummary & { runId: string }>;
  steps?: BenchmarkRunStepOverview[];
}

export interface BenchmarkResultsOverview {
  benchmark: Pick<BenchmarkResource, 'id' | 'slug' | 'name'>;
  generatedAt: string;
  analytics: BenchmarkResultsOverviewAnalytics;
  items: BenchmarkResultsOverviewRun[];
  filter?: BenchmarkResultsFilterEcho | null;
  upgrade?: BenchmarkUpgradePayload | null;
}

export interface BenchmarkRunResults {
  benchmark: Pick<BenchmarkResource, 'id' | 'slug' | 'name'>;
  run: Pick<BenchmarkRun, 'id' | 'status' | 'totalTasks' | 'workerCount'>;
  generatedAt: string;
  overall: BenchmarkResultSummary;
  participants: BenchmarkParticipantResultSummary[];
  steps: BenchmarkStepResultSummary[];
  /** Echoed when `participant` was sent — absent on platforms that predate it. */
  filter?: { participants?: string[] };
  /**
   * Each custom metric's median: `overall` is run-wide even under a
   * participant filter; `participants` narrows to it. Absent on platforms
   * that predate it.
   */
  customMetrics?: {
    overall: Record<string, number | null>;
    participants: { participantSlug: string; metrics: Record<string, number | null> }[];
  };
}

export interface BenchmarkRunResultsInput {
  /** Narrow every aggregate to these participant slugs (sent as `?participant=`). */
  participants?: string[];
}

export interface BenchmarkRunTaskResultsInput {
  bucketSize?: number;
  failureLimit?: number;
}

export interface BenchmarkTaskBucket {
  participantSlug: string;
  provider: string | null;
  bucketStart: number;
  bucketEnd: number;
  taskIndexMidpoint: number;
  taskCount: number;
  successCount: number;
  errorCount: number;
  latencyMs: Pick<BenchmarkResultLatencySummary, 'p50' | 'p95' | 'max'>;
}

export interface BenchmarkFailurePoint {
  participantSlug: string;
  provider: string | null;
  taskIndex: number;
  errorCode: string | null;
}

export interface BenchmarkRunTaskResults {
  run: { id: string };
  generatedAt: string;
  bucketSize: number;
  buckets: BenchmarkTaskBucket[];
  failures: BenchmarkFailurePoint[];
}

export interface BenchmarkRunTimelineInput {
  bucketMs?: number;
}

export interface BenchmarkEventRateBucket {
  participantSlug: string;
  provider: string | null;
  tMs: number;
  completed: number;
  succeeded: number;
  failed: number;
}

export interface BenchmarkConcurrencyPoint {
  participantSlug: string;
  provider: string | null;
  workerId: string;
  recordedAt: string;
  tMs: number;
  step: string;
  active: number;
  target: number;
}

export interface BenchmarkRunTimeline {
  run: { id: string };
  generatedAt: string;
  eventRate: {
    bucketMs: number;
    buckets: BenchmarkEventRateBucket[];
  };
  concurrency: {
    firstRecordedAt: string | null;
    heartbeatCount: number;
    points: BenchmarkConcurrencyPoint[];
  };
}

export interface BenchmarkRunIterationInput {
  participant?: string;
  steps?: string[];
}

export interface BenchmarkTaskIteration {
  participantSlug: string;
  provider: string | null;
  taskIndex: number;
  status: string;
  latencyMs: number | null;
  startedAt: string | null;
  completedAt: string | null;
  data: JsonObject;
}

export interface BenchmarkStepIteration {
  participantSlug: string;
  provider: string | null;
  stepName: string;
  taskIndex: number;
  status: string;
  latencyMs: number | null;
  startedAt: string | null;
  completedAt: string | null;
  data: JsonObject;
}

export interface BenchmarkRunTaskIterations {
  run: { id: string };
  generatedAt: string;
  tasks: BenchmarkTaskIteration[];
}

export interface BenchmarkRunStepIterations {
  run: { id: string };
  generatedAt: string;
  steps: BenchmarkStepIteration[];
}

export interface BenchmarkRunImportsSummary {
  eventBatches: number;
  persisted: number;
  queued: number;
  failed: number;
  imports: {
    pending: number;
    importing: number;
    imported: number;
    failed: number;
    missing: number;
  };
}

export interface BenchmarkRunImportItem {
  eventBatchId: string;
  batchType: string;
  sequenceNumber: number;
  batchStatus: string;
  eventCount: number;
  objectKey: string | null;
  batchErrorMessage: string | null;
  createdAt: string;
  persistedAt: string | null;
  sink: string | null;
  importStatus: string | null;
  importAttempts: number | null;
  importedAt: string | null;
  failedAt: string | null;
  importErrorMessage: string | null;
}

export interface BenchmarkRunImports {
  run: { id: string };
  generatedAt: string;
  summary: BenchmarkRunImportsSummary;
  items: BenchmarkRunImportItem[];
}

export interface WorkerConcurrencySample {
  step: string;
  active: number;
  target: number;
}

export interface WorkerHeartbeatInput {
  attemptId: string;
  progressDone?: number;
  progressInFlight?: number;
  progressErrors?: number;
  progressTotal?: number;
  currentStep?: string | null;
  concurrency?: WorkerConcurrencySample[];
}

export interface RunProgressConcurrency {
  step: string;
  active: number;
  target: number;
  ready: boolean;
  freshWorkerCount: number;
}

export type RunProgressStatus = 'planned' | 'in_progress' | 'completed' | 'failed';

export interface RunProgressWorkerCounts {
  pending: number;
  running: number;
  completed: number;
  failed: number;
  stale: number;
  total: number;
}

export interface RunProgressTaskCounts {
  done: number;
  inFlight: number;
  errors: number;
  total: number;
  completionRatio: number;
}

export interface RunProgressParticipantCounts {
  planned: number;
  inProgress: number;
  completed: number;
  failed: number;
  total: number;
}

export interface RunProgressSummary {
  status: RunProgressStatus;
  started: boolean;
  completed: boolean;
  participants: RunProgressParticipantCounts;
}

export interface RunProgressParticipant {
  id: string;
  slug: string;
  provider?: string | null;
  status: RunProgressStatus;
  totalTasks: number;
  workerCount: number;
  workers: RunProgressWorkerCounts;
  tasks: RunProgressTaskCounts;
  concurrency: RunProgressConcurrency[];
}

export interface RunProgress {
  run: {
    id: string;
    status: string;
    totalTasks: number;
    workerCount: number;
  };
  summary: RunProgressSummary;
  freshnessWindowSeconds: number;
  generatedAt: string;
  participants: RunProgressParticipant[];
}

export interface RunWorkerContext {
  assignment: BenchmarkAssignment;
  taskIndex: number;
  step<T>(name: string, fn: () => Promise<T> | T, options?: DefineStepOptions): Promise<T>;
  /**
   * Attaches a JSON measurement to the platform. Called inside a `step`, it
   * lands on that step's `data`; called at task top-level, on the task record's
   * `data`. Repeated calls merge (shallow). Use this for anything you want on
   * the platform — step return values are control flow and are never recorded.
   */
  measure(data: JsonObject): void;
  /**
   * Appends a structured line to the worker log. `metaOrOptions` can be a
   * metadata JSON object, or `{ level, meta }` to set a log level. Levels are
   * filtered by the worker's configured `logLevel` (defaults to `info`).
   */
  log(message: string, metaOrOptions?: JsonObject | BenchmarkLogOptions): void;
}

export interface WorkerFinishContext {
  assignment: BenchmarkAssignment;
  records: TaskResultRecord[];
  status: 'success' | 'error';
  client: BenchmarkClient;
  uploadArtifact(input: Omit<UploadWorkerArtifactInput, 'attemptId'>): Promise<CreateWorkerArtifactResponse>;
}

export interface DefineStepOptions {
  /** Report this step as active in heartbeat concurrency samples. Defaults to true. */
  reportConcurrency?: boolean;
  /** Per-worker target for this step. Defaults to worker concurrency/assignment target. */
  concurrency?: number;
  /** Number of parallel invocations the step function should run internally. Used by the runner to record step-level concurrency. */
  stepConcurrency?: number;
  /** Per-invocation timeout in milliseconds for this step. Used by the runner to record step-level timeout metadata. */
  timeoutMs?: number;
  /** Readiness coordination mode. Defaults to internal. */
  readiness?: 'poll' | 'internal';
  /** Poll interval while waiting for readiness. Defaults to 1000ms. */
  readyPollIntervalMs?: number;
  /** Maximum time to wait for readiness. Defaults to no timeout. */
  readyTimeoutMs?: number;
  /**
   * When true (default), a step that returns a `BenchmarkStepOutcome` with
   * `stdout`, `stderr`, or `error` strings writes those to the worker log.
   */
  captureOutput?: boolean;
}

/**
 * The unit of work a worker runs, once per task index. Steps are declared
 * imperatively via `context.step(...)`; this is the sole task shape the worker
 * engine accepts. Higher-level authoring (`defineTask`) lives in
 * `@benchsdk/runner`, which compiles down to a function of this shape.
 */
export type TaskFunction = (context: RunWorkerContext) => Promise<JsonObject | void> | JsonObject | void;

export interface RunWorkerResult {
  assignment: BenchmarkAssignment | null;
  records: TaskResultRecord[];
}

export interface RunWorkerOptions {
  benchmarkSlug: string;
  runId: string;
  participantSlug: string;
  processKind?: string;
  processKey?: string;
  concurrency?: number;
  batchSize?: number;
  flushIntervalMs?: number;
  heartbeatIntervalMs?: number;
  readyPollIntervalMs?: number;
  onResult?: (record: TaskResultRecord) => void;
  /** Runs once after final result flush and before worker completion/failure is reported. */
  onFinish?: (context: WorkerFinishContext) => Promise<void> | void;
  /** Minimum log level to record. Defaults to `BENCHMARK_LOG_LEVEL` env or `info`. */
  logLevel?: BenchmarkLogLevel;
  /** Maximum worker log lines before truncation. Defaults to 100,000. */
  maxLogLines?: number;
  /** Interval in ms to upload accumulated logs as artifacts mid-run. `0` disables. Defaults to `BENCHMARK_LOG_FLUSH_INTERVAL_MS` env or `0`. */
  logFlushIntervalMs?: number;
  /** Compress worker log artifacts with `gzip`. Defaults to `BENCHMARK_LOG_COMPRESSION` env or `false`. */
  logCompression?: 'gzip' | false;
  /**
   * Optional callback for telemetry failures (heartbeat, result flush, log
   * upload, completion). The worker stays best-effort by default; this makes
   * dropped telemetry observable.
   */
  onTelemetryError?: (error: unknown, operation: string) => void;
  /**
   * Interval in ms to sample system metrics (this process's CPU/memory, event
   * loop lag, host load average and socket counts), uploaded as a
   * `system-metrics` artifact once at finish. `0` disables sampling entirely.
   * Defaults to `BENCHMARK_METRICS_INTERVAL_MS` env or 30000 — unlike log
   * flushing, this is on by default since sampling is the only way these
   * values are ever captured.
   */
  metricsIntervalMs?: number;
  /**
   * Polled before each new task start: once it returns true the worker stops
   * launching tasks, drains the in-flight ones, flushes and finishes normally
   * with the records it produced — a graceful stop, not an error. Used by the
   * runner's run-level `deadlineMs`.
   */
  stopRequested?: () => boolean;
  task: TaskFunction;
}

export interface BenchmarkRunSummaryMetric {
  name: string;
  unit: string;
  median: number;
  p95: number;
  p99: number;
}

export interface BenchmarkRunSummaryScalar {
  name: string;
  value: number;
  unit: string;
}

export interface BenchmarkRunSummaryResult {
  provider: string;
  dimensions?: Record<string, unknown>;
  metrics: BenchmarkRunSummaryMetric[];
  scalars?: BenchmarkRunSummaryScalar[];
  compositeScore: number;
  successRate: number;
  scoringVersion?: string | null;
  skipped: boolean;
  skipReason?: string | null;
}

export interface BenchmarkRunSummaryRunMetadata {
  gitSha?: string;
  gitRef?: string;
  triggeredBy?: string;
  nodeVersion?: string;
  platform?: string;
  arch?: string;
}

export interface BenchmarkRunSummaryInput {
  run: BenchmarkRunSummaryRunMetadata;
  results: BenchmarkRunSummaryResult[];
  scoring?: JsonObject;
}

// ---------------------------------------------------------------------------
// Reliability (GET /benchmarks/{slug}/reliability)
// ---------------------------------------------------------------------------

/** Options for `getBenchmarkReliability`. `day` + `participant` select the
 * per-slot day view; `from`/`to` (or their default of the last 7 days) select
 * the aggregated range view. `sourceOrg` routes through `/benchmarks/~/`. */
export interface BenchmarkReliabilityInput {
  sourceOrg?: string;
  /** Local YYYY-MM-DD — the day view; requires `participant`. */
  day?: string;
  /** Participant slug (required with `day`). */
  participant?: string;
  /** Local YYYY-MM-DD range bounds (day buckets; with `bucket=hour` an
   * ISO instant also works). */
  from?: string;
  to?: string;
  /** IANA zone for day boundaries; server default UTC. */
  timeZone?: string;
  bucket?: "day" | "hour";
  /** Metric keys (letters, digits, _ . -) to include metric stats for. */
  metrics?: string[];
  /** Task-data keys (max 2) to break outcomes down by. */
  breakdowns?: string[];
}

export interface BenchmarkReliabilityStats {
  passed: number;
  degraded: number;
  failed: number;
  /** passed / (passed + degraded + failed); null when nothing counted. */
  uptime: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface BenchmarkReliabilitySchedulerStats {
  expected: number;
  fired: number;
  missed: number;
  pending: number;
  duplicates: number;
}

export interface BenchmarkReliabilityStatus {
  state: "up" | "degraded" | "down";
  since: string | null;
  lastFailureAt: string | null;
  lastCheckAt: string;
}

export interface BenchmarkReliabilityIncident {
  /** null on a scheduler incident (missed fires). */
  participant: string | null;
  provider: string | null;
  kind: "down" | "degraded" | "missed";
  start: string;
  end: string;
  failed: number;
  degraded: number;
  missed: number;
  ongoing: boolean;
  firstRunId: string | null;
  error: string | null;
}

export interface BenchmarkReliabilityMetricStats {
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export type BenchmarkReliabilitySlotOutcome =
  | "passed"
  | "degraded"
  | "failed"
  | "missed"
  | "pending"
  | "no-data";

/** Range view: aggregated uptime/status/incidents over `from`/`to`. */
export interface BenchmarkReliabilityRange {
  benchmark: { id: string; slug: string; name: string };
  config: { intervalMs: number; graceMs: number; target: number | null };
  timeZone: string;
  from: string;
  to: string;
  bucket: "day" | "hour";
  buckets: { key: string; start: string; end: string }[];
  participants: {
    slug: string;
    provider: string | null;
    total: BenchmarkReliabilityStats;
    /** Parallel to the top-level `buckets`. */
    buckets: BenchmarkReliabilityStats[];
    status: BenchmarkReliabilityStatus | null;
  }[];
  scheduler: {
    total: BenchmarkReliabilitySchedulerStats;
    buckets: BenchmarkReliabilitySchedulerStats[];
  };
  incidents: BenchmarkReliabilityIncident[];
  errors: { error: string; count: number }[];
  metrics?: Record<
    string,
    { slug: string; total: BenchmarkReliabilityMetricStats; buckets: BenchmarkReliabilityMetricStats[] }[]
  >;
  breakdowns?: {
    key: string;
    values: { value: string; passed: number; degraded: number; failed: number }[];
  }[];
  generatedAt: string;
}

/** Day view: every slot of one local day for one participant. */
export interface BenchmarkReliabilityDay {
  benchmark: { id: string; slug: string; name: string };
  config: { intervalMs: number; graceMs: number; target: number | null };
  timeZone: string;
  day: string;
  /** The local day's bounds, so a client can lay out slots not yet due. */
  start: string;
  end: string;
  participant: string;
  slots: {
    at: string;
    outcome: BenchmarkReliabilitySlotOutcome;
    runId?: string;
    latencyMs?: number;
    error?: string;
  }[];
  totals: BenchmarkReliabilityStats & { missed: number; pending: number };
  generatedAt: string;
}

export type BenchmarkRankStat = 'min' | 'median' | 'p95' | 'p99' | 'max';

export interface BenchmarkRunOverviewInput {
  /** `task`, `step:<name>`, or a metric key: one of `ranking.options`. Defaults to the dashboard's choice. */
  rankBy?: string;
  stat?: BenchmarkRankStat;
  /** Rank one dimension group (one of `dimension.values`). */
  dimension?: string;
}

export interface BenchmarkRunOverviewParticipant {
  rank: number;
  participantSlug: string;
  provider: string;
  displayName: string | null;
  dimension: string | null;
  /** The ranked value: rankBy at stat. */
  value: number | null;
  status: string;
  taskCount: number;
  successCount: number;
  errorCount: number;
  otherCount: number;
  successRate: number;
  latencyMs: BenchmarkResultLatencySummary;
  compositeScore: number | null;
  customMetrics: Record<string, number | null>;
}

/** `GET …/runs/{runId}/overview`: the run detail page's Overview. */
export interface BenchmarkRunOverview {
  run: { id: string; benchmarkSlug: string; label: string; status: string; startedAt: string; completedAt: string | null };
  generatedAt: string;
  progress: { done: number; inFlight: number; errors: number; total: number };
  overall: BenchmarkResultSummary;
  customMetrics: Record<string, number | null>;
  dimension: { key: string; label: string; values: string[] } | null;
  ranking: {
    rankBy: { value: string; type: 'task' | 'step' | 'metric'; label: string; direction: 'higher-better' | 'lower-better'; stat: BenchmarkRankStat };
    defaultRankBy: string;
    dimension: string | null;
    options: { type: 'task' | 'step' | 'metric'; value: string; key?: string; label: string; direction?: 'higher-better' | 'lower-better' }[];
    participants: BenchmarkRunOverviewParticipant[];
  };
}

/** One worker of `GET …/runs/{runId}/workers`, as the Workers page lists it. */
export interface BenchmarkRunWorkerSummary {
  workerIndex: number;
  workerId: string;
  participantSlug: string;
  displayName: string;
  provider: string;
  color: string;
  status: string;
  taskIndexStart: number;
  taskIndexEnd: number;
  progressDone: number;
  progressInFlight: number;
  progressErrors: number;
  progressTotal: number;
  artifacts: { id: string; kind: string; name: string | null; contentType: string | null; createdAt: string }[];
}

/** One cell of a matrix index dataset: `state: 'missing'` has no value. */
export interface BenchmarkMatrixCell {
  value?: number;
  detail?: string;
  state: 'data' | 'missing';
}

/** `GET /benchmarks/{slug}/matrix`: a matrix index benchmark's newest dataset. */
export interface BenchmarkMatrix {
  benchmark: { id: string; slug: string; name: string; tagline: string | null; description: string | null };
  run: { id: string; name: string | null; startedAt: string; completedAt: string | null };
  generatedAt: string;
  upgrade?: BenchmarkUpgradePayload | null;
  spec: {
    cell: { unit: string; decimals: number; direction: 'higher-better' | 'lower-better' };
    highlight: 'best-in-row' | 'none';
  };
  dataset: {
    version: 1;
    rows: { key: string; label: string }[];
    participants: { key: string; label: string }[];
    /** Row key, then participant key. */
    cells: Record<string, Record<string, BenchmarkMatrixCell>>;
    cards?: Record<string, JsonObject>;
  };
}

/** `GET /benchmarks/{slug}/model-index`: a model-matrix index benchmark's newest results. */
export interface BenchmarkModelIndex {
  benchmark: { id: string; slug: string; name: string };
  run: { id: string; startedAt: string; completedAt: string | null };
  generatedAt: string;
  upgrade?: BenchmarkUpgradePayload | null;
  matrix: {
    timestamp: string;
    gateways: JsonObject[];
    rows: {
      key: string;
      name: string;
      author: string;
      context?: number;
      maxOutput?: number;
      gatewayCount: number;
      minInput?: number;
      minOutput?: number;
      cells: Record<string, JsonObject>;
    }[];
    authors: { slug: string; label: string; count: number }[];
  };
}
export interface BenchmarkClient {
  upsertBenchmark(slug: string, input: UpsertBenchmarkInput): Promise<BenchmarkResource>;
  updateBenchmark(slug: string, input: UpdateBenchmarkInput): Promise<BenchmarkResource>;
  getBenchmark(slug: string): Promise<BenchmarkResource>;
  /** GET /benchmarks/~/{sourceOrg}/{slug} — an entitled foreign benchmark plus its platform-attributed source descriptor. */
  getForeignBenchmark(
    sourceOrg: string,
    slug: string,
  ): Promise<{ benchmark: BenchmarkResource; source: BenchmarkSourceDescriptor | null }>;
  /** POST /benchmarks/~/{sourceOrg}/{slug}/fork — fork it into your org as a private benchmark tracking its source. */
  forkBenchmark(sourceOrg: string, slug: string, input?: ForkBenchmarkInput): Promise<ForkBenchmarkResult>;
  listBenchmarks(options?: ListBenchmarksOptions): Promise<BenchmarkResource[]>;
  /** PATCH `{status: "archived" | "active"}`: archives (or restores) the benchmark and its runs. */
  setBenchmarkArchived(slug: string, archived: boolean): Promise<BenchmarkArchiveResult>;
  /** POST /benchmarks/runs/archive — archive (or unarchive) up to 100 of the org's runs. */
  archiveRuns(runIds: string[], archived?: boolean): Promise<RunArchiveResult>;
  /** POST /benchmarks/{slug}/pause — pause a reliability benchmark. */
  pauseBenchmark(slug: string, input?: BenchmarkPauseInput): Promise<BenchmarkPauseState>;
  /** DELETE /benchmarks/{slug}/pause — resume a paused reliability benchmark. */
  resumeBenchmark(slug: string): Promise<BenchmarkPauseState>;
  /** GET /participants/exclusions — the org's participant exclusions. */
  listParticipantExclusions(): Promise<ParticipantExclusion[]>;
  /** POST /participants/exclusions — stop counting a participant's results in a window (owners/admins). */
  createParticipantExclusion(input: ParticipantExclusionInput): Promise<ParticipantExclusion>;
  /** DELETE /participants/exclusions/{id} — the participant's results count again (owners/admins). */
  deleteParticipantExclusion(id: string): Promise<{ deleted: string }>;
  /** GET /benchmarks/runs/summary — the org's newest runs across benchmarks, with stats. */
  getRunFeed(options?: RunFeedOptions): Promise<RunFeed>;
  /** GET /benchmarks/runs/days — run counts per local day. */
  listRunDays(options?: RunDaysOptions): Promise<RunDays>;
  /** GET /benchmarks/runs/day/{day} — one page of a day's runs. */
  listRunsForDay(day: string, options?: RunsForDayOptions): Promise<RunDayPage>;
  /** Every page of a day, following `nextCursor` from `options.cursor` (or the first page). */
  listAllRunsForDay(day: string, options?: RunsForDayOptions): AsyncGenerator<RunDayPage>;
  /** GET /benchmarks/reliability-cards — the dashboard's reliability cards. */
  getReliabilityCards(options?: { includeMuted?: boolean }): Promise<ReliabilityCards>;
  /** GET /benchmarks/activity — run counts per day for the org (or one benchmark). */
  getActivity(options?: ActivityOptions): Promise<BenchmarkActivity>;
  /**
   * POST /benchmarks/{slug}/run-again — run a daily benchmark again (one request
   * per org, benchmark and UTC day). Needs a user credential; org API keys get
   * 403 `user_credential_required`.
   */
  runBenchmarkAgain(slug: string, input?: RunBenchmarkAgainInput): Promise<RunAgainAccepted>;
  /**
   * GET /benchmarks/{slug}/run-again — availability and today's quota. Poll a
   * request from `runBenchmarkAgain` with `getRunAgain`.
   */
  getRunAgainState(slug: string): Promise<RunAgainState>;
  createRun(benchmarkSlug: string, input: CreateRunInput): Promise<{
    run: BenchmarkRun;
    participants: BenchmarkParticipant[];
    /** The slug of the org the run was attributed to, resolved server-side from the caller's API key. */
    organizationSlug: string;
  }>;
  listRuns(benchmarkSlug: string, options?: ListRunsOptions): Promise<BenchmarkRunListResult>;
  listAllRuns(options?: ListAllRunsOptions): Promise<BenchmarkRunListItem[]>;
  getRun(benchmarkSlug: string, runId: string): Promise<BenchmarkRun>;
  runAgain(
    benchmarkSlug: string,
    runId: string,
    input?: RunAgainInput,
  ): Promise<BenchmarkRunAgainRequest>;
  getRunAgain(benchmarkSlug: string, runAgainId: string): Promise<BenchmarkRunAgainStatus>;
  updateRun(benchmarkSlug: string, runId: string, input: UpdateRunInput): Promise<BenchmarkRun>;
  upsertParticipant(
    benchmarkSlug: string,
    runId: string,
    participantSlug: string,
    input?: UpsertParticipantInput,
  ): Promise<BenchmarkParticipant>;
  updateParticipant(
    benchmarkSlug: string,
    runId: string,
    participantSlug: string,
    input: UpdateParticipantInput,
  ): Promise<BenchmarkParticipant>;
  listParticipants(benchmarkSlug: string, runId: string): Promise<BenchmarkParticipant[]>;
  getParticipant(
    benchmarkSlug: string,
    runId: string,
    participantSlug: string,
  ): Promise<BenchmarkParticipant>;
  listWorkers(
    benchmarkSlug: string,
    runId: string,
    participantSlug: string,
  ): Promise<BenchmarkRunWorker[]>;
  planWorkers(
    benchmarkSlug: string,
    runId: string,
    participantSlug: string,
    input?: PlanWorkersInput,
  ): Promise<BenchmarkRunWorker[]>;
  getWorker(benchmarkSlug: string, runId: string, workerId: string): Promise<BenchmarkRunWorker>;
  updateWorker(
    benchmarkSlug: string,
    runId: string,
    workerId: string,
    input: UpdateWorkerInput,
  ): Promise<BenchmarkRunWorker>;
  getRunProgress(benchmarkSlug: string, runId: string): Promise<RunProgress>;
  getParticipantLogs(
    benchmarkSlug: string,
    runId: string,
    participantSlug: string,
    options?: { maxLines?: number },
  ): Promise<BenchmarkParticipantLogs>;
  claimWorker(
    benchmarkSlug: string,
    runId: string,
    participantSlug: string,
    input?: ClaimWorkerInput,
  ): Promise<BenchmarkAssignment | null>;
  releaseWorker(benchmarkSlug: string, runId: string, workerId: string, attemptId: string): Promise<{
    worker: BenchmarkRunWorker;
    attempt: BenchmarkWorkerAttempt;
  }>;
  sendTaskResults(input: SendTaskResultsInput): Promise<TaskResultsResponse>;
  heartbeatWorker(benchmarkSlug: string, runId: string, workerId: string, input: WorkerHeartbeatInput): Promise<{
    worker: BenchmarkRunWorker;
    attempt: BenchmarkWorkerAttempt;
  }>;
  completeWorker(benchmarkSlug: string, runId: string, workerId: string, attemptId: string): Promise<{
    worker: BenchmarkRunWorker;
    attempt: BenchmarkWorkerAttempt;
  }>;
  failWorker(
    benchmarkSlug: string,
    runId: string,
    workerId: string,
    attemptId: string,
    error?: unknown,
  ): Promise<{ worker: BenchmarkRunWorker; attempt: BenchmarkWorkerAttempt }>;
  createWorkerArtifact(
    benchmarkSlug: string,
    runId: string,
    workerId: string,
    input: CreateWorkerArtifactInput,
  ): Promise<CreateWorkerArtifactResponse>;
  uploadWorkerArtifact(
    benchmarkSlug: string,
    runId: string,
    workerId: string,
    input: UploadWorkerArtifactInput,
  ): Promise<CreateWorkerArtifactResponse>;
  /** POST /benchmarks/{slug}/runs/{runId}/artifacts — registers a run-level
   * artifact and returns its presigned upload URL. */
  createRunArtifact(
    benchmarkSlug: string,
    runId: string,
    input: CreateRunArtifactInput,
  ): Promise<CreateRunArtifactResponse>;
  /** createRunArtifact + PUT of `input.body` to the presigned upload URL. */
  uploadRunArtifact(
    benchmarkSlug: string,
    runId: string,
    input: UploadRunArtifactInput,
  ): Promise<CreateRunArtifactResponse>;
  listRunArtifacts(benchmarkSlug: string, runId: string, options?: { limit?: number; offset?: number }): Promise<BenchmarkArtifact[]>;
  listWorkerArtifacts(benchmarkSlug: string, runId: string, workerId: string, options?: { limit?: number; offset?: number }): Promise<BenchmarkArtifact[]>;
  getWorkerArtifact(
    benchmarkSlug: string,
    runId: string,
    workerId: string,
    artifactId: string,
  ): Promise<BenchmarkArtifactDownload>;
  downloadArtifact(url: string, options?: { contentType?: string; decompress?: boolean }): Promise<string>;
  downloadWorkerArtifact(
    benchmarkSlug: string,
    runId: string,
    workerId: string,
    artifactId: string,
  ): Promise<string>;
  getBenchmarkResults(benchmarkSlug: string, input?: BenchmarkResultsOverviewInput): Promise<BenchmarkResultsOverview>;
  getRunResults(
    benchmarkSlug: string,
    runId: string,
    input?: BenchmarkRunResultsInput,
  ): Promise<BenchmarkRunResults>;
  getRunTaskResults(
    benchmarkSlug: string,
    runId: string,
    input?: BenchmarkRunTaskResultsInput,
  ): Promise<BenchmarkRunTaskResults>;
  getRunTimeline(
    benchmarkSlug: string,
    runId: string,
    input?: BenchmarkRunTimelineInput,
  ): Promise<BenchmarkRunTimeline>;
  getRunTaskIterations(
    benchmarkSlug: string,
    runId: string,
    input?: BenchmarkRunIterationInput,
  ): Promise<BenchmarkRunTaskIterations>;
  getRunStepIterations(
    benchmarkSlug: string,
    runId: string,
    input?: BenchmarkRunIterationInput,
  ): Promise<BenchmarkRunStepIterations>;
  getRunImports(benchmarkSlug: string, runId: string): Promise<BenchmarkRunImports>;
  /** GET …/runs/{runId}/overview — the run's stats and participant ranking, as the dashboard Overview shows them. */
  getRunOverview(benchmarkSlug: string, runId: string, input?: BenchmarkRunOverviewInput): Promise<BenchmarkRunOverview>;
  /** GET …/runs/{runId}/workers — every worker of the run with its progress and artifacts. */
  listRunWorkers(
    benchmarkSlug: string,
    runId: string,
    options?: { participant?: string },
  ): Promise<BenchmarkRunWorkerSummary[]>;
  /** A worker artifact's raw bytes (never decompressed or decoded), with its metadata. */
  downloadWorkerArtifactBytes(
    benchmarkSlug: string,
    runId: string,
    workerId: string,
    artifactId: string,
  ): Promise<{ artifact: BenchmarkArtifact; bytes: Uint8Array }>;
  /** GET /benchmarks/{slug}/matrix (or ~/{sourceOrg}/{slug}/matrix). */
  getBenchmarkMatrix(benchmarkSlug: string, options?: { sourceOrg?: string }): Promise<BenchmarkMatrix>;
  /** GET /benchmarks/{slug}/model-index (or ~/{sourceOrg}/{slug}/model-index). */
  getModelIndex(benchmarkSlug: string, options?: { sourceOrg?: string }): Promise<BenchmarkModelIndex>;
  /**
   * GET .../reliability — resolves to `BenchmarkReliabilityDay` when `day` +
   * `participant` are passed, otherwise `BenchmarkReliabilityRange`. Both
   * responses share `benchmark`/`config`/`timeZone`/`generatedAt`, so callers
   * that need the shape can narrow on `'slots' in result`.
   */
  getBenchmarkReliability(
    benchmarkSlug: string,
    input?: BenchmarkReliabilityInput,
  ): Promise<BenchmarkReliabilityRange | BenchmarkReliabilityDay>;
  submitRunSummary(benchmarkSlug: string, runId: string, input: BenchmarkRunSummaryInput): Promise<void>;
}
