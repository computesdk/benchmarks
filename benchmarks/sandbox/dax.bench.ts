
/**
 * Dax benchmark: runs the OpenCode build (scripts/dax-benchmark.sh) inside a
 * freshly created sandbox once per iteration and measures its build phases
 * (prepare / bun-download / bun-unpack / clone / install / typecheck).
 * Declarative — exports `config` + `task`; `bench run` owns the entrypoint and
 * platform orchestration. The legacy `results/sandbox-dax/` JSON shape is
 * preserved verbatim via the legacy-results adapter (TEMPORARY local-JSON
 * bridge — see legacy-results); its summarizer/writer lives in ./dax.ts.
 *
 * `groupBy: 'round'` is used so the task owns its own measured `latencyMs`
 * (the build's totalMs) and can attach pre-measured phase steps; the local
 * bridge reconstructs the full DaxTimingResult from `record.data`.
 *
 * Run:
 *   bench run benchmarks/sandbox/dax.bench.ts
 *   bench run benchmarks/sandbox/dax.bench.ts --provider e2b,modal
 */
import '../src/env.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineBenchmarkConfig, defineTask, TaskError } from '@benchsdk/runner';
import type { JsonObject, TaskStepRecord } from '@benchsdk/api';
import { VMTier } from '@codesandbox/sdk';
import { cloudRun } from '@computesdk/gcp/cloud-run';
import { drainLateCleanups, withTimeout } from '../src/util/timeout.js';
import { formatError } from '../src/util/error.js';
import { sandboxId } from '../src/util/sandbox-id.js';
import { providers as allProviders } from './providers.js';
import { selectProviders } from '../scripts/provider-selection.js';
import type { ProviderConfig } from './types.js';
import { BENCH_SCRIPT_PATH } from './dax.js';
import type { DaxTimingResult } from './dax.js';
import { writeDaxLegacyResults } from './dax-legacy-results.js';

const providers = selectProviders(allProviders);

/** Raw build output kept alongside the timing so failures can be diagnosed from the logs. */
interface DaxBuildOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  failedPhase?: string;
}

const OUTPUT_TAIL_LINES = 40;
const ERROR_MAX_CHARS = 1200;

/** Last `n` non-empty lines of `output`, excluding the script's structured BENCH_* lines. */
function tail(output: string, n: number): string {
  return output
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l !== '' && !l.startsWith('BENCH_'))
    .slice(-n)
    .join('\n');
}

/** Short one-line detail for the `error` string; the full tails go to the log. */
function summarizeFailure(stdout: string, stderr: string): string {
  const parts = [tail(stderr, 5), tail(stdout, 5)].filter(Boolean);
  const summary = parts.join('\n').split('\n').join(' | ');
  return summary.length > ERROR_MAX_CHARS ? summary.slice(0, ERROR_MAX_CHARS - 1) + '…' : summary;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const timeout = 600_000;
const destroyTimeoutMs = 15_000;

export const config = defineBenchmarkConfig({
  benchmarkSlug: `sandbox-dax${process.env.DAILY_BENCH_SLUG ? `-${process.env.DAILY_BENCH_SLUG}` : ''}`,
  benchmarkName: `Sandbox Dax${process.env.DAILY_BENCH_NAME ? ` - ${process.env.DAILY_BENCH_NAME}` : ''}`,
  iterations: 3,
  concurrency: 1,
  groupBy: 'round',
  // Without a scoring spec the worker submits a summary with zero result
  // rows, so the merged run summary is always empty (summary.results[] is
  // what benchmarks-platform leaderboards and the composite bench read).
  // totalMs ceiling: 200s, 2× the p90 of provider medians (32–121s observed);
  // scoring scale only — phase deadlines still decide pass/fail.
  scoring: {
    metrics: [
      { key: 'totalMs', unit: 'ms', ceiling: 200_000, weights: { median: 0.6, p95: 0.25, p99: 0.15 } },
    ],
  },
  defaultProviders: ['e2b', 'modal', 'tensorlake'],
  participants: providers,
  display: {
    metrics: [
      { key: 'totalMs', label: 'Total build time', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'prepareMs', label: 'Prepare', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'cacheClearMs', label: 'Cache clear', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'bunDownloadMs', label: 'Bun download', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'bunUnpackMs', label: 'Bun unpack', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'cloneMs', label: 'Clone', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'installMs', label: 'Install', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'typecheckMs', label: 'Typecheck', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'phasesCompleted', label: 'Phases completed', direction: 'higher-better', decimals: 0 },
      { key: 'phasesTotal', label: 'Phases total', direction: 'higher-better', decimals: 0 },
      { key: 'diskAfterClone', label: 'Disk after clone', unit: 'bytes', direction: 'lower-better', decimals: 0 },
      { key: 'diskAfterInstall', label: 'Disk after install', unit: 'bytes', direction: 'lower-better', decimals: 0 },
      { key: 'diskAfterTypecheck', label: 'Disk after typecheck', unit: 'bytes', direction: 'lower-better', decimals: 0 },
    ],
    steps: [
      { key: 'create', label: 'Create sandbox' },
      { key: 'build', label: 'Build' },
      { key: 'destroy', label: 'Destroy sandbox' },
      { key: 'prepare', label: 'Prepare' },
      { key: 'cache_clear', label: 'Cache clear' },
      { key: 'bun_download', label: 'Bun download' },
      { key: 'bun_unpack', label: 'Bun unpack' },
      { key: 'clone', label: 'Clone' },
      { key: 'install', label: 'Install' },
      { key: 'typecheck', label: 'Typecheck' },
    ],
    overview: { defaultMetric: 'task', defaultLayout: 'ranking' },
  },
  onComplete: (outcome) =>
    writeDaxLegacyResults(outcome.participants, {
      resultsDir: path.resolve(__dirname, '../../results/sandbox-dax'),
    }),
});

// Resource sizing and provider-specific exceptions.
// Fixed-size target: 8 vCPU, 16 GiB RAM; provider exceptions are documented below.
// Each provider uses different parameter names and units, so we map per-provider.
// Providers not listed here don't support CPU/memory configuration at sandbox creation time.
// Note: E2B sets CPU/memory at template build time, not at sandbox creation.
// Note: lightning is sized via LIGHTNING_INSTANCE_TYPE=cpu-8 (8 vCPU / 16 GiB), applied on
// the provider factory in providers.ts — the SDK ignores an instanceType passed to create().
const DAX_RESOURCE_OPTIONS: Record<string, Record<string, any>> = {
  runtime:      { vcpus: 8, memoryGB: (16384 * 1024 * 1024) / 1e9, cpu: 'max' }, // 8 vCPU / 16 GiB, on Max
  'run-cloud': { cpu: 8, memory: 16384, timeout: 900_000 },
  // archil maps vcpus -> vcpuCount, memoryMiB -> memSizeMiB on the VM create
  // (persistent mode only; ignored on the shared-disk exec path).
  // Agent37 tops out at 4 vCPU (sizes 2/4, 4/8, 4/16, 4/32 GB), so dax runs on
  // 4 vCPU / 16 GiB — the closest shape to the standardized 8 vCPU / 16 GiB profile.
  agent37:      { cpu: 4, memory: 16384 },
  archil:       { vcpus: 8, memoryMiB: 16384 },
  arker:        { templateId: 'ubuntu-full-8' },           // 8 vCPU / 16 GiB golden
  // Modal bills max(request, usage); 0.125 cores is its default minimum request.
  // The JS SDK requires a CPU request when setting a limit. Burst up to 8 physical
  // cores (16 vCPU equivalent). The 16 GiB memory request has no memoryLimitMiB,
  // so memory can also burst when host capacity is available.
  modal:        { cpu: 0.125, cpuLimit: 8, memoryMiB: 16384, templateId: 'node:22', runtime: 'vm' },
  luxor:        { cpuCores: 8, memoryMb: 16384, diskSizeGb: 20 }, // default disk cannot hold the OpenCode install
  tensorlake:   { cpus: 8, memoryMb: 16000 },            // Tensorlake caps memory at 16000 MB (16384 is rejected with a 400)
  isorun:       { vcpus: 8, memMiB: 16384 },
  runloop:      { launch_parameters: { resource_size_request: 'CUSTOM_SIZE', custom_cpu_cores: 8, custom_gb_memory: 16 } },
  upstash:      { size: 'large' },                          // large = 8 cores, 16 GB
  vercel:       { resources: { vcpus: 8 } },               // no memory control
  blaxel:       {
    memory: 16384,                                          // CPU derived: cores = memory_MB / 2048 = 8
    timeout: 900_000,                                       // Server-side TTL backstop if client cleanup cannot run
    volumes: [
      {
        name: 'dax-root',
        type: 'ephemeral',
        sizeMb: 16384,
        mountPath: '/',                                     // Keep the writable root off RAM
      },
    ],
  },
  // Briq's xl sizeClass is its 8 vCPU / 16 GiB shape.
  briq:         { sizeClass: 'xl' },
  beam:         { cpu: 8, memory: 16384 },                   // cpu = cores, memory = MiB
  // Freestyle grows the default runtime snapshot (4 vCPU / 8 GiB) via
  // cpu/memory create options — resize is grow-only, 8/16 is the dax shape.
  freestyle:    { cpu: 8, memory: 16384 },
  // Sprites S2 sizes via CreateSpriteRequest.config {max_cpus, max_ram_gb};
  // default is 8 vCPU / 8 GiB. v1 Sprites ignore these (fixed 8 vCPU / 16 GiB).
  // ephemeral_disk: a scratch disk that isn't kept across stops, like
  // northflank's ephemeralStorageSize; Dax never stops or snapshots the sandbox.
  sprites:      { config: { max_cpus: 8, max_ram_gb: 16, ephemeral_disk: true } },
  cloudflare:   { vcpu: 8, memoryMib: 16384, diskMb: 20000, image: 'builder' },
  codesandbox:  { vmTier: VMTier.Small },                  // Small = 8 CPU, 16 GiB
  northflank:   { deploymentPlan: process.env.NORTHFLANK_DEPLOYMENT_PLAN || 'nf-compute-50', ephemeralStorageSize: 5120 },  // 5 GiB ephemeral storage
  superserve:   { templateId: 'node22-8cpu-16gb' },           // 8 vCPU / 16 GiB template built in the pre-step
  createos:     { shape: 's-8vcpu-16gb', ephemeralDiskMb: 61440 }, // 8 vCPU, 16 GiB RAM, 60 GiB disk
  opencomputer: { cpuCount: 4, memoryMB: 16384, timeout: 600_000 },
  microsandbox: { cpus: 8, memoryMib: 16384, rootDiskMib: 20480 }, // 20 GiB writable disk
  mosaic:       { vcpus: 8, memoryMb: 16384 },
  buddy:        { cpu: 8, memoryMb: 16384 },               // provider maps cpu/memory to its 8x16 preset (8 vCPU / 16 GB)
  miosa:        { vcpus: 8, memory: 16384 },               // maps to MIOSA size contract "large" (8 vCPU / 16 GiB)
  // givemeanode has no 8 vCPU / 16 GiB named shape; asking for 8 vCPU and 16 GiB
  // selects sandbox-lg (8 vCPU / 32 GiB). The actual memory is reported by the
  // benchmark script, so the mismatch is visible in results.
  sfcompute:  { vcpus: 8, memoryMiB: 16384 },
  gravixlayer:  { templateId: 'base-xlarge' },                 // built-in template requested by the Gravix team
  // Sandbox0 exposes only memory. Override the 128 MiB TTI size;
  // getSandboxOptionsWithResources preserves hardTtl from providers.ts.
  sandbox0:     { memory: 16384 },
  // Sail keeps part of a Sailbox's memory for the system, so at xl (8 vCPU /
  // 16 GiB) commands can use 14.6 GiB. The type check fills that and is
  // sometimes killed for memory pressure, so dax asks for the next memory
  // limit up, 32 GiB (Sail rounds limits up to a power of two).
  sail:         { vcpuCount: 8, memoryGib: 32 },
  // Novita sizes via templates (E2B-style), so dax runs on the base-8cpu-16gb
  // template built in the workflow pre-step (same pattern as superserve/e2b).
  // The provider's default sandbox lifetime (300s) is below the 10-min build
  // deadline, so raise it — same backstop pattern as blaxel.
  novita:       { templateId: 'base-8cpu-16gb', timeout: 900_000 },
  // Promigence sizes by snapshot tier — `tier` only applies when create() takes
  // an image (the built-in `base` snapshot is fixed at `small`, 2 vCPU / 4 GiB),
  // so dax creates from node:22 at `large` (8 vCPU / 32 GiB, the closest shape
  // to the standardized 8 vCPU / 16 GiB profile; the adapter sets allowBuild).
  // `timeout` is the same lifetime backstop as blaxel/novita: the sandbox must
  // outlive the 10-minute build deadline.
  promigence:   { image: 'node:22', tier: 'large', timeout: 900_000 },
  // Uno sizes at create() via vcpus/memoryMiB (adapter maps them to the box
  // vcpu/ram_mb fields); the default 10 GB disk holds the build.
  uno:          { vcpus: 8, memoryMiB: 16384 },
  // kosa8's size and image come from its org template — the adapter rejects
  // cpu/memory create options; timeout is the same server-side TTL backstop
  // as blaxel/novita (the sandbox must outlive the 10-min build deadline).
  kosa8:        { timeout: 900_000 },
  // Boat sizes via fixed machine `type`; `large` is 8 vCPU / 16 GB.
  boat:         { type: 'large' },
  // Styne `large` is 8 vCPU / 16 GiB; its default 300s lifetime is below the
  // 10-min build deadline, so raise it (same backstop as blaxel/novita).
  styne:        { size: 'large', timeout: 900_000 },
  // Groundbox/Orble xl is 8 vCPU / 16 GiB. Tangle takes raw cpu/memory (MB);
  // its server-default lifetime is unpublished, so set the same backstop.
  groundbox:    { sizeClass: 'xl' },
  orble:        { sizeClass: 'xl' },
  // Pethost sizeClass xl is its LARGE size, 8 vCPU / 16 GiB.
  pethost:      { sizeClass: 'xl' },
  // Heaven sizeClass xl is 8 vCPU / 16 GiB.
  heaven:       { sizeClass: 'xl' },
  // Kubi has one size (4 vCPU / 8 GiB, no 8/16 shape); its default 5-minute
  // lifetime is below the 10-min build deadline, so raise it (same backstop as blaxel/novita).
  kubi:         { timeout: 900_000 },
  // LithosBox sizeClass xl is exactly 8 vCPU / 16 GiB. It sets no lifetime unless asked.
  lithosbox:    { sizeClass: 'xl', runtime: 'vm', image: 'lithos/base-exact' },
  // Offbox sizeClass xl is exactly 8 vCPU / 16 GiB; 15-minute TTL backstop.
  offbox:       { sizeClass: 'xl', timeout: 900_000 },
  // Offstage has one fixed shape (a macOS user account on an Apple silicon Mac;
  // POST /v1/sandboxes takes no CPU/memory/disk fields). 15-minute default
  // lifetime is set explicitly as the build backstop.
  offstage:     { timeout: 900_000 },
  // BoxLite defaults to node:22-alpine (no bash); pass Debian node:22 so
  // bash/build workloads run. Explicit vcpus/memoryMiB (8 vCPU / 16 GiB)
  // overrides the 128 MiB TTI shape in providers.ts without combining
  // sizeClass and memoryMiB.
  boxlite:      { image: 'node:22', vcpus: 8, memoryMiB: 16384 },
  // Amber sizeClass xl is its l shape: 8 vCPU / 16 GiB.
  amber:        { sizeClass: 'xl' },
  // Codewire sizeClass xs-2xl (up to 16 vCPU / 32 GiB); xl is 8 vCPU / 16 GiB.
  codewire:     { sizeClass: 'xl' },
  // DigitalOcean has no 8 vCPU / 16 GiB mars slug (xs 1/1, md 2/4, lg 4/8, 2xl 16/32);
  // lg is the largest shape at or under 8/16 and meets the 4/8 CI floor.
  digitalocean: { sizeClass: 'lg' },
  instabox:     { sizeClass: 'xl' }, // 8 vCPU / 16 GiB
  // LumiCage sizes via templates (E2B-compatible), so dax runs on the
  // base-8cpu-16gb template built in the workflow pre-step (same pattern as
  // e2b/novita). Default sandbox lifetime (300s) is below the 10-min build
  // deadline, so raise it to 900s.
  lumicage:     { templateId: 'base-8cpu-16gb', timeout: 900_000 },
  tangle:       { cpu: 8, memory: 16384, timeout: 900_000 },
  // Railway sizes via `resources` on create(); matches the 8 vCPU / 16 GiB
  // DAX shape used in the stealth suite.
  railway:      { resources: { cpu: 8, memoryGB: 16 } },
  // Platinum sizeClass xl is 8 vCPU / 16 GiB. Without a create `timeout` a
  // sandbox has no lifetime, so no TTL backstop is needed.
  platinum:     { sizeClass: 'xl' },
  // Maritime takes raw vcpu/memoryMib on create (1-16 vCPU, 1024-65536 MiB).
  maritime:     { vcpu: 8, memoryMib: 16384 },
  // Lizard `large` is 8 vCPU / 16 GiB; its default 5-minute lifetime is below
  // the 10-min build deadline, so raise it (same backstop as blaxel/novita).
  lizard:       { size: 'large', timeout: 900_000 },
  // Kedge sizeClass xl is 8 vCPU / 16 GiB; the 5-minute idle default is below
  // the 10-min build deadline, so raise it.
  kedge:        { sizeClass: 'xl', timeout: 900_000 },
  // inis sizeClass xl is 8 vCPU / 16 GiB; sessions run until destroyed, so no
  // TTL backstop is needed.
  inis:         { sizeClass: 'xl' },
  // BuildPulse sizeClass xl is x64-8x (8 vCPU / 16 GiB). It declares no
  // lifetime, so no TTL backstop.
  buildpulse:   { sizeClass: 'xl' },
  // bead sizeClass xl is its `large` machine (8 vCPU / 16 GiB); its default
  // 5-minute lifetime is below the 10-min build deadline, so raise it.
  bead:         { sizeClass: 'xl', timeout: 900_000 },
  // getrollouts sizes via templates (E2B-style); computesdk-8c16g is its prebuilt 8 vCPU / 16 GiB
  // template, built on the provider side, so no pre-step build is needed. Keep the lifetime
  // raised above the default 5-minute TTL so the DAX build can finish.
  getrollouts:  { templateId: 'computesdk-8c16g', timeout: 900_000 },
  // Cubicle sizeClass xl is its `large` Box: 8 vCPU / 16 GiB / 80 GiB disk
  // (requires the team plan; payg allows md/lg). Paid Boxes have no fixed
  // lifetime, so no TTL backstop is needed.
  cubicle:      { sizeClass: 'xl' },
  // Tuist Linux xl is 8 vCPU guaranteed / 16 GiB (the sandbox boots with 16
  // burstable vCPUs). The adapter's default 2h lifetime is lowered to the
  // 15-minute build-deadline backstop (900s, above its 5-minute minimum).
  tuist:        { sizeClass: 'xl', timeout: 900_000 },
  // Corevelos standard sizeClass is only verified through lg (4 vCPU / 8 GiB),
  // so ask for native cpu + memory (whole vCPUs / MiB); 15-minute TTL backstop
  // over the adapter's 10-minute default.
  corevelos:    { cpu: 8, memory: 16384, timeout: 900_000 },
  // PC Place has no 8 vCPU / 16 GiB shape; xl is 8 vCPU / 32 GB (closest
  // ladder tier; 8 vCPUs match). Every PC has no lifetime and create has no
  // timeout field, so there is no TTL backstop to set.
  pcplace:      { sizeClass: 'xl' },
  // floo's fixed sizes are 1/512, 2/2048, 4/4096 and 8/16384 (vCPU/MiB), so
  // only market xlarge is met (native cpu + memoryMiB). A persistent sandbox
  // lives floo's full 24h regardless of `timeout`, so opt out of persistence;
  // non-persistent makes the 15-minute timeout a real TTL backstop.
  floo:         { cpu: 8, memoryMiB: 16384, timeout: 900_000, experimentalPersistent: false },
  // Munito's sm/md/lg/xl shapes are 1/2048, 2/4096, 4/8192 and 8/16384
  // (vCPU/MiB), so xlarge uses native vcpus + memory_mib. 20 GiB disk for the
  // build; 15-minute timeout is the TTL backstop.
  munito:       { vcpus: 8, memory_mib: 16384, disk_gib: 20, timeout: 900_000 },
};

// Provider-factory overrides for settings the SDK reads only from provider
// config, not from create() options.
// Cloud Run sandboxes have no network unless egress is allowed, and Dax needs it
// to download Bun/Node and clone the repo. @computesdk/gcp reads `allowEgress`
// from the cloudRun() config only.
const DAX_COMPUTE_OVERRIDES: Record<string, ProviderConfig['createCompute']> = {
  'cloud-run': () => cloudRun({
    sandboxUrl: process.env.CLOUD_RUN_SANDBOX_URL!,
    sandboxSecret: process.env.CLOUD_RUN_SANDBOX_SECRET!,
    allowEgress: true,
  }),
};

function getSandboxOptionsWithResources(providerName: string, baseOptions?: Record<string, any>): Record<string, any> {
  const resourceOpts = DAX_RESOURCE_OPTIONS[providerName];
  if (!resourceOpts) return baseOptions ?? {};
  return { ...baseOptions, ...resourceOpts };
}

/** Runs the build script inside `sandbox` and parses its structured output. */
async function runDaxBuild(
  sandbox: any,
  providerName: string,
  buildTimeout: number,
): Promise<{ timing: DaxTimingResult; output: DaxBuildOutput }> {
  // Load the benchmark script from the local filesystem rather than fetching
  // it over HTTP inside the sandbox. This eliminates a curl dependency
  // (several providers don't ship curl in their sandboxes).
  const benchScript = fs.readFileSync(BENCH_SCRIPT_PATH, 'utf8');

  // Write the benchmark script to /tmp inside the sandbox via a single-quoted
  // heredoc (so $ and backticks in the script are not expanded) and execute it
  // directly with bash. A random marker avoids collisions with anything
  // appearing on its own line inside the script. Running the benchmark script
  // directly (without a Node.js wrapper) lets providers that ship a different
  // Node.js version pre-installed (e.g. Vercel) reuse their own binary.
  const marker = '__DAX_BENCH_HEREDOC_' + Math.random().toString(36).slice(2) + '__';
  const shellCmd =
    `cat > /tmp/dax-benchmark.sh <<'${marker}'\n` +
    benchScript +
    `\n${marker}\n` +
    `BENCH_PROVIDER=${providerName} BENCH_REGION=unknown bash /tmp/dax-benchmark.sh`;

  const totalStart = Date.now();
  let result: { exitCode: number; stdout?: string; stderr?: string };
  try {
    result = await withTimeout(
      sandbox.runCommand(shellCmd, { timeout: buildTimeout }),
      buildTimeout,
      `Dax benchmark timed out after ${buildTimeout}ms`,
    ) as { exitCode: number; stdout?: string; stderr?: string };
  } catch (err) {
    const elapsedMs = Date.now() - totalStart;
    throw new Error(`runCommand failed after ${elapsedMs}ms: ${formatError(err)}`, { cause: err });
  }
  const totalMs = Date.now() - totalStart;

  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  const exitCode = result.exitCode;

  // Parse structured output lines emitted by the benchmark script.
  const phases: Record<string, number> = {};
  const meta: Record<string, string> = {};
  const disk: Record<string, number> = {};
  let benchError: string | null = null;
  let doneCommit: string | null = null;
  // BENCH_FAIL\t<phase> is printed by phase() when the measured command fails.
  let failedPhase: string | null = null;

  for (const line of stdout.split('\n')) {
    if (line.startsWith('BENCH_PHASE\t')) {
      const parts = line.split('\t');
      if (parts.length >= 3) phases[parts[1]] = parseInt(parts[2], 10);
    } else if (line.startsWith('BENCH_META\t')) {
      const parts = line.split('\t');
      if (parts.length >= 3) meta[parts[1]] = parts[2];
    } else if (line.startsWith('BENCH_DISK\t')) {
      const parts = line.split('\t');
      if (parts.length >= 3) disk[parts[1]] = parseInt(parts[2], 10);
    } else if (line.startsWith('BENCH_DONE\t')) {
      const parts = line.split('\t');
      if (parts.length >= 2) doneCommit = parts[1];
    } else if (line.startsWith('BENCH_FAIL\t')) {
      const parts = line.split('\t');
      if (parts.length >= 2 && parts[1]) failedPhase = parts[1];
    }
  }

  for (const line of stderr.split('\n')) {
    if (line.startsWith('BENCH_ERROR\t')) {
      const parts = line.split('\t');
      if (!failedPhase && parts[1]) failedPhase = parts[1];
      benchError = parts.slice(1).join(': ');
    }
  }

  // Count completed phases
  const phaseKeys = ['prepare', 'cache_clear', 'bun_download', 'bun_unpack', 'clone', 'install', 'typecheck'];
  const rawPhasesCompleted = phaseKeys.filter(k => phases[k] !== undefined).length;
  const failed = exitCode !== 0 || benchError !== null || doneCommit === null;
  // phase() prints BENCH_PHASE (timing) before BENCH_FAIL, so the failed phase's
  // timing must be dropped and not counted as completed.
  const failedPhaseKey = failedPhase && phases[failedPhase] !== undefined ? failedPhase : null;
  const phasesCompleted = failedPhaseKey ? rawPhasesCompleted - 1 : rawPhasesCompleted;

  if (failed) {
    const detail = summarizeFailure(stdout, stderr);
    const where = failedPhase
      ? `${failedPhase} phase failed`
      : rawPhasesCompleted === 0
        ? 'no benchmark phases ran (script did not start)'
        : `script failed after ${phaseKeys[rawPhasesCompleted - 1]}`;
    benchError = `${where} (exit code ${exitCode}, ${phasesCompleted}/${phaseKeys.length} phases completed)` +
      (benchError ? `: ${benchError}` : '') + (detail ? `: ${detail}` : '');
  }

  const output: DaxBuildOutput = { exitCode, stdout, stderr, ...(failedPhase ? { failedPhase } : {}) };

  const timing: DaxTimingResult = {
    totalMs,
    phasesCompleted,
    phasesTotal: phaseKeys.length,
    prepareMs: failedPhaseKey === 'prepare' ? undefined : phases.prepare,
    cacheClearMs: failedPhaseKey === 'cache_clear' ? undefined : phases.cache_clear,
    bunDownloadMs: failedPhaseKey === 'bun_download' ? undefined : phases.bun_download,
    bunUnpackMs: failedPhaseKey === 'bun_unpack' ? undefined : phases.bun_unpack,
    cloneMs: failedPhaseKey === 'clone' ? undefined : phases.clone,
    installMs: failedPhaseKey === 'install' ? undefined : phases.install,
    typecheckMs: failedPhaseKey === 'typecheck' ? undefined : phases.typecheck,
    diskAfterClone: disk.after_clone,
    diskAfterInstall: disk.after_install,
    diskAfterTypecheck: disk.after_typecheck,
    commit: doneCommit || meta.commit,
    bunVersion: meta.bun_version,
    nodeVersion: meta.node_version,
    architecture: meta.architecture,
    kernel: meta.kernel,
    usableCpus: meta.usable_cpus,
    cpuModel: meta.cpu_model,
    memoryKib: meta.memory_kib,
    ...(benchError ? { error: benchError } : {}),
  };
  return { timing, output };
}

function indent(text: string): string {
  return text.split('\n').map((l) => `    ${l}`).join('\n');
}

/** Emit each measured build phase as a pre-measured platform step. */
function daxPhaseSteps(t: DaxTimingResult): TaskStepRecord[] {
  const phases: [string, number | undefined][] = [
    ['prepare', t.prepareMs],
    ['cache_clear', t.cacheClearMs],
    ['bun_download', t.bunDownloadMs],
    ['bun_unpack', t.bunUnpackMs],
    ['clone', t.cloneMs],
    ['install', t.installMs],
    ['typecheck', t.typecheckMs],
  ];
  return phases
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
    .map(([name, latencyMs]) => {
      const metricKey = name.replace(/_(.)/g, (_, c) => c.toUpperCase()) + 'Ms';
      return { name, status: 'success', latencyMs, data: { [metricKey]: latencyMs } };
    });
}

export const task = defineTask<ProviderConfig>(async (ctx) => {
  const p = ctx.participant;
  const { log } = ctx;
  const compute = (DAX_COMPUTE_OVERRIDES[p.name] ?? p.createCompute)();
  const opts = getSandboxOptionsWithResources(p.name, p.sandboxOptions);

  const createStart = Date.now();
  const sandbox = await ctx.step('create', () =>
    withTimeout<{ destroy(): Promise<unknown> }>(
      compute.sandbox.create(opts),
      p.timeout ?? timeout,
      'Sandbox creation timed out',
      (s) => s.destroy(),
    ),
  ).catch((err: unknown) => {
    const message = `sandbox create failed after ${Date.now() - createStart}ms: ${formatError(err)}`;
    log('Sandbox create failed', { level: 'error', meta: { provider: p.name, error: message } });
    console.error(`  [${p.name}] ${message}`);
    throw new TaskError(message, { code: 'create_failed', data: { error: message } });
  });

  let timing: DaxTimingResult;
  let output: DaxBuildOutput | undefined;
  try {
    timing = await ctx.step('build', async () => {
      const build = await runDaxBuild(sandbox, p.name, p.timeout ?? timeout);
      output = build.output;
      const t = build.timing;
      const buildMetrics: JsonObject = { totalMs: t.totalMs };
      if (t.phasesCompleted !== undefined) buildMetrics.phasesCompleted = t.phasesCompleted;
      if (t.phasesTotal !== undefined) buildMetrics.phasesTotal = t.phasesTotal;
      if (t.diskAfterClone !== undefined) buildMetrics.diskAfterClone = t.diskAfterClone;
      if (t.diskAfterInstall !== undefined) buildMetrics.diskAfterInstall = t.diskAfterInstall;
      if (t.diskAfterTypecheck !== undefined) buildMetrics.diskAfterTypecheck = t.diskAfterTypecheck;
      ctx.measure(buildMetrics);
      return t;
    });
  } finally {
    await ctx
      .step('destroy', () => withTimeout(sandbox.destroy(), p.destroyTimeoutMs ?? destroyTimeoutMs, 'Destroy timeout'), {
        reportConcurrency: false,
      })
      .catch((err: unknown) => log('destroy failed', { level: 'warn', meta: { error: formatError(err) } }));
    log('sandbox', { level: 'info', meta: { provider: p.name, sandboxId: sandboxId(sandbox) } });
  }

  const data = { ...(timing as unknown as JsonObject), ...(output?.failedPhase ? { failedPhase: output.failedPhase } : {}) };
  const steps = daxPhaseSteps(timing);

  if (timing.error) {
    const stdoutTail = output ? tail(output.stdout, OUTPUT_TAIL_LINES) : '';
    const stderrTail = output ? tail(output.stderr, OUTPUT_TAIL_LINES) : '';
    log('Dax build failed', {
      level: 'error',
      meta: {
        provider: p.name,
        totalMs: timing.totalMs,
        phasesCompleted: `${timing.phasesCompleted}/${timing.phasesTotal}`,
        ...(output?.failedPhase ? { failedPhase: output.failedPhase } : {}),
        ...(output ? { exitCode: output.exitCode } : {}),
        error: timing.error,
        ...(stdoutTail ? { stdoutTail } : {}),
        ...(stderrTail ? { stderrTail } : {}),
      },
    });
    console.error(
      [
        `  [${p.name}] Dax build failed${output?.failedPhase ? ` in ${output.failedPhase}` : ''}` +
          ` (${timing.phasesCompleted}/${timing.phasesTotal} phases, exit ${output?.exitCode ?? 'n/a'}): ${timing.error}`,
        ...(stderrTail ? ['  --- stderr (tail) ---', indent(stderrTail)] : []),
        ...(stdoutTail ? ['  --- stdout (tail) ---', indent(stdoutTail)] : []),
      ].join('\n'),
    );
    throw new TaskError(timing.error, { code: 'dax_failed', data, steps });
  }

  log('Dax build completed', {
    level: 'info',
    meta: {
      provider: p.name,
      totalMs: timing.totalMs,
      phasesCompleted: `${timing.phasesCompleted}/${timing.phasesTotal}`,
      ...(timing.commit ? { commit: timing.commit } : {}),
      ...(timing.bunVersion ? { bunVersion: timing.bunVersion } : {}),
      ...(timing.nodeVersion ? { nodeVersion: timing.nodeVersion } : {}),
      ...(timing.architecture ? { architecture: timing.architecture } : {}),
    },
  });
  return { data, steps, latencyMs: timing.totalMs };
});

export const beforeExit = () => drainLateCleanups();
