/**
 * Generate benchmarks/fork-manifest.json: what a fork of each bench file can
 * run on ComputeSDK Actions. The platform reads it at the exact commit a fork
 * run uses (benchmarks-platform docs/2026-12-10-benchmark-fork-run.md) to:
 *
 *   - list each provider and the env names it reads — the names the forking
 *     org needs in its own vault (names only; values never leave that vault);
 *   - set the fixed, non-secret env our own workflow sets for that bench
 *     (e.g. ARCHIL_EXECUTION=persistent);
 *   - refuse providers that need a setup step only our workflow runs (an E2B
 *     template build, a Daytona image) — a fork run has just the bench.
 *
 * Read from the source of truth, not written by hand: participants come from
 * each bench file's own config, and fixed env and setup steps from the
 * workflow jobs that run it (.github/workflows, .computesdk/workflows).
 *
 *   pnpm fork-manifest           # regenerate
 *   pnpm fork-manifest --check   # fail if the committed file is stale (CI)
 *
 * Runs in a clean environment: a bench that builds its participant list from
 * the env it finds would otherwise make the output depend on whoever ran it.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OUT = path.join(ROOT, 'benchmarks/fork-manifest.json');
const CLEAN = 'FORK_MANIFEST_CLEAN_ENV';

if (!process.env[CLEAN]) {
  const self = fileURLToPath(import.meta.url);
  const result = spawnSync(process.execPath, [...process.execArgv, self, ...process.argv.slice(2)], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', [CLEAN]: '1' },
  });
  process.exit(result.status ?? 1);
}

// Bench modules load .env files by absolute path (benchmarks/src/env.ts), which
// a clean process env doesn't stop. Turn dotenv's loader into a no-op before
// any of them is imported: ESM named imports of a CommonJS module bind to its
// exports when it is first imported, so they get this one.
const dotenv = createRequire(import.meta.url)('dotenv') as { config: (...args: unknown[]) => { parsed: Record<string, string> } };
dotenv.config = () => ({ parsed: {} });

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const PARTICIPANT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BENCH_PATH = /benchmarks\/[\w/.-]+\.bench\.ts/g;

interface Participant {
  name: string;
  requiredEnvVars?: readonly string[];
}

interface ManifestParticipant {
  name: string;
  requiredEnvVars: string[];
  optionalEnvVars: string[];
  unsupported: string | null;
}

interface ManifestBench {
  env: Record<string, string>;
  participants: ManifestParticipant[];
  unsupported: string | null;
}

/**
 * Bench files whose `config.participants` is decided by the env at import
 * (only credentialled providers, or a throw when one is missing). Their full
 * provider list comes from the module it is filtered from.
 */
const STATIC_PARTICIPANTS: Record<string, () => Promise<readonly Participant[]>> = {
  'benchmarks/stealth/storage/storage-cold-start.bench.ts': storageProviders,
  'benchmarks/stealth/storage/storage-concurrency.bench.ts': storageProviders,
  'benchmarks/stealth/storage/storage-range-reads.bench.ts': storageProviders,
  'benchmarks/stealth/browser/browser-playwright-readiness.bench.ts': playwrightProviders,
  'benchmarks/stealth/browser/browser-playwright-throughput.bench.ts': playwrightProviders,
};

async function storageProviders(): Promise<readonly Participant[]> {
  return (await import('../stealth/storage/providers.js')).storageProviders;
}

async function playwrightProviders(): Promise<readonly Participant[]> {
  return (await import('../stealth/browser/playwright-providers.js')).playwrightProviders;
}

/** Env our workflows set per run, not per bench: a fork run sets its own. */
const RUNTIME_ENV = new Set([
  'PROVIDER', 'DRY_RUN', 'ITERATIONS', 'RUN_KEY', 'FILE_SIZE', 'CONCURRENCY', 'DEADLINE_MS',
  'BACKSTOP_MIN', 'SHOULD_RUN', 'NODE_AUTH_TOKEN', 'NPM_CONFIG_PROVENANCE',
]);
const RUNTIME_ENV_PREFIXES = ['BENCH_', 'BENCHMARKS_', 'GITHUB_', 'NSC_', 'DAILY_', 'RUNNER_'];

function isFixedEnv(name: string, value: unknown): value is string | number | boolean {
  if (!ENV_NAME.test(name) || RUNTIME_ENV.has(name)) return false;
  if (RUNTIME_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
  if (!['string', 'number', 'boolean'].includes(typeof value)) return false;
  return !String(value).includes('${{') && String(value).length <= 200;
}

/**
 * Provider-gated steps that aren't setup a fork run lacks: each is a no-op
 * without our own state. Name one here only with that reason.
 */
const NOT_SETUP = new Set([
  // Renames our cached soak state after a provider id change; a fork has none.
  'Adopt soak state saved under a renamed provider id',
]);

interface WorkflowStep {
  name?: string;
  if?: unknown;
  run?: string;
  uses?: string;
  env?: Record<string, unknown>;
  'continue-on-error'?: unknown;
}

interface Derived {
  env: Map<string, Set<string>>;
  unsupported: Map<string, string>;
  jobs: number;
}

/** Per bench file: the fixed env and provider setup steps of every job that runs only it. */
function deriveFromWorkflows(): Map<string, Derived> {
  const out = new Map<string, Derived>();
  for (const dir of ['.github/workflows', '.computesdk/workflows']) {
    let files: string[];
    try {
      files = readdirSync(path.join(ROOT, dir)).filter((file) => /\.ya?ml$/.test(file)).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      const workflow = parse(readFileSync(path.join(ROOT, dir, file), 'utf8')) as {
        env?: Record<string, unknown>;
        jobs?: Record<string, { env?: Record<string, unknown>; steps?: WorkflowStep[] }>;
      } | null;
      for (const job of Object.values(workflow?.jobs ?? {})) {
        const steps = job.steps ?? [];
        const runAt = steps.findIndex((step) => BENCH_PATH.test(step.run ?? ''));
        BENCH_PATH.lastIndex = 0;
        if (runAt < 0) continue;
        const run = steps[runAt];
        const benches = [...new Set(run.run!.match(BENCH_PATH) ?? [])];
        // A job that picks among several bench files (the daily matrix) can't
        // be attributed per file; each of those benches has its own workflow.
        if (benches.length !== 1) continue;
        const bench = benches[0];
        const derived = out.get(bench) ?? { env: new Map(), unsupported: new Map(), jobs: 0 };
        out.set(bench, derived);
        derived.jobs += 1;

        const env = { ...(workflow?.env ?? {}), ...(job.env ?? {}), ...(run.env ?? {}) };
        const fixed = new Map<string, string>();
        for (const [name, value] of Object.entries(env)) {
          if (isFixedEnv(name, value)) fixed.set(name, String(value));
        }
        // Keep a fixed value only when every job running this bench agrees on it.
        if (derived.jobs === 1) {
          for (const [name, value] of fixed) derived.env.set(name, new Set([value]));
        } else {
          for (const [name, values] of derived.env) {
            const value = fixed.get(name);
            if (value === undefined) derived.env.delete(name);
            else values.add(value);
          }
        }

        for (const step of steps.slice(0, runAt)) {
          // Best-effort steps, and lanes only a particular dispatch input opens
          // (diagnostics), aren't part of an ordinary run.
          if (step['continue-on-error'] === true) continue;
          if (/\binputs\./.test(String(step.if ?? ''))) continue;
          // A cache restore carries state between our scheduled runs; a fork run starts fresh.
          if (step.uses?.startsWith('actions/cache')) continue;
          if (step.name && NOT_SETUP.has(step.name)) continue;
          for (const provider of providersIn(String(step.if ?? ''))) {
            if (!derived.unsupported.has(provider)) {
              derived.unsupported.set(provider, `Needs the "${step.name ?? 'setup'}" step ComputeSDK's own workflow runs first`);
            }
          }
        }
        for (const [provider, script] of inlineSetup(run.run ?? '')) {
          if (!derived.unsupported.has(provider)) {
            derived.unsupported.set(provider, `Needs ${script}, which ComputeSDK's own workflow runs before the bench`);
          }
        }
      }
    }
  }
  return out;
}

/** Providers a step condition selects: `matrix.provider == 'x'`. */
function providersIn(condition: string): string[] {
  return [...condition.matchAll(/matrix\.provider\s*==\s*'([a-z0-9-]+)'/g)].map(([, name]) => name);
}

/** `if [ "${{ matrix.provider }}" = "x" ]; then <script> …` inside the run step itself. */
function inlineSetup(script: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  const pattern = /\$\{\{\s*matrix\.provider\s*\}\}"?\s*==?\s*"([a-z0-9-]+)"\s*\]\s*;?\s*then\s*\n\s*([^\n]+)/g;
  for (const [, provider, command] of script.matchAll(pattern)) {
    const file = command.match(/[\w./-]+\.(?:ts|mjs|js|sh)\b/)?.[0];
    // Loading the provider's own credentials is what the fork's vault names do.
    if (file && !file.endsWith('load-vault-secrets.sh')) found.push([provider, path.basename(file)]);
  }
  return found;
}

function benchFiles(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(rel);
      return entry.name.endsWith('.bench.ts') ? [rel] : [];
    });
  return walk('benchmarks').sort();
}

async function participantsOf(file: string): Promise<readonly Participant[]> {
  const fixed = STATIC_PARTICIPANTS[file];
  if (fixed) return fixed();
  const mod = (await import(pathToFileURL(path.join(ROOT, file)).href)) as { config?: { participants?: unknown } };
  const participants = mod.config?.participants;
  if (!Array.isArray(participants) || participants.length === 0) {
    throw new Error(`${file}: config.participants is empty in a clean environment; list its providers in STATIC_PARTICIPANTS`);
  }
  return participants as Participant[];
}

async function build(): Promise<{ version: 1; benchmarks: Record<string, ManifestBench> }> {
  const derived = deriveFromWorkflows();
  const benchmarks: Record<string, ManifestBench> = {};
  for (const file of benchFiles()) {
    const fromWorkflows = derived.get(file);
    const participants: ManifestParticipant[] = [];
    const seen = new Set<string>();
    for (const participant of await participantsOf(file)) {
      if (!PARTICIPANT_NAME.test(participant.name)) throw new Error(`${file}: participant name "${participant.name}" isn't a slug`);
      if (seen.has(participant.name)) continue;
      seen.add(participant.name);
      const required = [...new Set(participant.requiredEnvVars ?? [])];
      const invalid = required.filter((name) => !ENV_NAME.test(name));
      if (invalid.length) throw new Error(`${file}: ${participant.name} reads ${invalid.join(', ')}, which aren't env names`);
      participants.push({
        name: participant.name,
        requiredEnvVars: required,
        optionalEnvVars: [],
        unsupported: fromWorkflows?.unsupported.get(participant.name) ?? null,
      });
    }
    const env: Record<string, string> = {};
    for (const [name, values] of [...(fromWorkflows?.env ?? new Map<string, Set<string>>())].sort(([a], [b]) => a.localeCompare(b))) {
      if (values.size === 1) env[name] = [...values][0];
    }
    benchmarks[file] = { env, participants, unsupported: null };
  }
  return { version: 1, benchmarks };
}

const manifest = await build();
const text = `${JSON.stringify(manifest, null, 2)}\n`;
const rel = path.relative(ROOT, OUT);
if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(OUT, 'utf8');
  } catch {
    // Missing reads as stale.
  }
  if (current !== text) {
    console.error(`${rel} is stale. Run: pnpm fork-manifest`);
    process.exit(1);
  }
  console.error(`${rel} is up to date.`);
} else {
  writeFileSync(OUT, text);
  const counts = Object.values(manifest.benchmarks).reduce(
    (sum, bench) => ({
      providers: sum.providers + bench.participants.length,
      unsupported: sum.unsupported + bench.participants.filter((p) => p.unsupported).length,
    }),
    { providers: 0, unsupported: 0 },
  );
  console.error(
    `Wrote ${rel}: ${Object.keys(manifest.benchmarks).length} bench files, ${counts.providers} providers (${counts.unsupported} need ComputeSDK-only setup)`,
  );
}
// Some bench modules keep handles open (clients, timers); the manifest is written.
process.exit(0);
