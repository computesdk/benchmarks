/**
 * cloud-computer suite: does a sandbox keep an installed npm package
 * byte-identical across an idle window and a client reattach? One unit of work
 * is one cloud computer's life, timed from create through destroy:
 *   1. create a sandbox, install the real `mitt` package from npm;
 *   2. fingerprint every installed file (sha256 per relative path, plus a
 *      root digest over the sorted `path:hex` lines);
 *   3. drop the client handle and let the box sit idle;
 *   4. reattach from a FRESH compute via `compute.sandbox.getById`, re-run the
 *      fingerprint in the box, and compare: a changed/missing/extra file is
 *      drift and fails the iteration;
 *   5. run a script that imports the installed package from node_modules and
 *      prints a digest the host recomputes independently.
 *
 * Capability failures (no node/npm, no getById, a gone box, an id change) are
 * RECORDED rather than thrown: the iteration still lands with zeros so the
 * provider's record exists and the composite gate scores it near zero.
 *
 * Declarative — exports `config` + `task`; `bench run` owns the entrypoint.
 *
 * Run:
 *   pnpm bench benchmarks/stealth/cloud-computer/cloud-computer-persistence.bench.ts --provider e2b --iterations 3
 */

import { createHash } from 'node:crypto';
import { SOAK_MAX_LIFETIME_MS, type DeclaredLifetime } from '../sandbox/sandbox-soak.js';

export const SUITE_CONFIG = {
  id: 'cloud-computer' as const,
  slug: 'cloud-computer-persistence',
  name: 'Cloud Computer Persistence',
  defaultIterations: 3,
};

// --- Tunables ---------------------------------------------------------------

/**
 * Idle window between the pre-idle fingerprint and the reattach. Overridable
 * with IDLE_MINUTES (the workflow passes its dispatch input); 0 is allowed so
 * local/keyless runs can skip the wait.
 */
export function resolveIdleMs(): number {
  const raw = process.env.IDLE_MINUTES?.trim();
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed * 60_000 : 5 * 60_000;
}

export const idleMs = resolveIdleMs();

/** Install budget folded into the requested box lifetime. */
export const INSTALL_BUDGET_MS = 300_000;
/** Fingerprint + post-idle verify + work budget folded into the lifetime. */
export const FINGERPRINT_VERIFY_WORK_BUDGET_MS = 120_000;
/** Slack on top of the work budgets when sizing the box lifetime. */
export const CREATE_SLACK_MS = 60_000;

/** The lifetime the run needs to cover the whole iteration (minus create). */
export function cloudComputerNeededMs(idle: number = idleMs): number {
  return idle + INSTALL_BUDGET_MS + FINGERPRINT_VERIFY_WORK_BUDGET_MS + CREATE_SLACK_MS;
}

/** Steps timeouts, tighter than the lifetime request. */
export const FINGERPRINT_TIMEOUT_MS = 30_000;
export const REATTACH_TIMEOUT_MS = 60_000;
export const VERIFY_TIMEOUT_MS = 30_000;
export const WORK_TIMEOUT_MS = 60_000;

/** Prefix of the per-run project directory inside the box workdir. */
export const PROJECT_PREFIX = 'cloud-computer-bench-';

/**
 * Builds the per-run project directory under a sandbox workdir. Strips
 * trailing slashes from the workdir (so root `'/'` becomes `''`) before
 * joining, so a root workdir yields `/cloud-computer-bench-<id>`, never `//`.
 */
export function projectDirFor(workdir: string, runId: string): string {
  const base = workdir.trim().replace(/\/+$/, '');
  return `${base}/${PROJECT_PREFIX}${runId}`;
}

/**
 * Expresses `projectDir` relative to the sandbox root/workdir, for adapters
 * whose filesystem API only accepts sandbox-root-relative paths.
 */
export function relativeToWorkdir(workdir: string, projectDir: string): string {
  const base = workdir.trim().replace(/\/+$/, '');
  if (base) {
    const prefix = `${base}/`;
    if (projectDir.startsWith(prefix)) return projectDir.slice(prefix.length);
  }
  return projectDir.replace(/^\/+/, '');
}

/** The filesystem subset the install step uses to stage the project dir. */
export interface ProjectFilesystem {
  mkdir(path: string): Promise<void>;
  writeFile(path: string, content: string): Promise<void>;
}

/**
 * Creates the project dir, retrying with the workdir-relative path when an
 * adapter rejects absolute paths. Rethrows if both attempts fail so the
 * install step's catch records the capability/failure result.
 */
export async function ensureProjectDir(
  filesystem: Pick<ProjectFilesystem, 'mkdir'>,
  workdir: string,
  projectDir: string,
): Promise<void> {
  try {
    await filesystem.mkdir(projectDir);
  } catch (err) {
    const relative = relativeToWorkdir(workdir, projectDir);
    if (relative === projectDir) throw err;
    await filesystem.mkdir(relative);
  }
}

/**
 * Writes a project file at its absolute path, retrying with the
 * workdir-relative path when an adapter rejects absolute paths. Rethrows if
 * the retry also fails so the install step's catch records the result.
 */
export async function writeProjectFile(
  filesystem: Pick<ProjectFilesystem, 'writeFile'>,
  workdir: string,
  projectDir: string,
  filename: string,
  content: string,
): Promise<void> {
  const absolute = `${projectDir}/${filename}`;
  try {
    await filesystem.writeFile(absolute, content);
  } catch (err) {
    const relative = `${relativeToWorkdir(workdir, projectDir)}/${filename}`;
    if (relative === absolute) throw err;
    await filesystem.writeFile(relative, content);
  }
}

/** The private package the install step writes before `npm install`. */
export const WORKLOAD_PACKAGE_JSON = JSON.stringify({
  name: 'cloud-computer-workload',
  private: true,
  type: 'module',
  dependencies: { mitt: '3.0.1' },
});

// --- Box lifetime -----------------------------------------------------------

export interface CloudComputerLifetime {
  /** Lifetime requested at create: min(provider max, neededMs). */
  lifetimeMs: number;
  /** Null when neither the SDK nor the bench table knows the provider's cap. */
  maxLifetimeMs: number | null;
  /** The provider's known maximum covers the whole iteration. */
  covered: boolean;
  /** Where the maximum came from: the SDK's declared lifetime, the bench
   *  table, or none known (neededMs is requested as-is). */
  source: 'sdk' | 'table' | 'requested';
}

const positiveMs = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

/**
 * Caps the needed lifetime at the provider's known maximum. Prefers the SDK's
 * declared `lifetime.maxMs`, falling back to the soak bench table. The request
 * is what the whole iteration needs, not an adapter default that would let the
 * box expire mid-idle.
 */
export function cloudComputerLifetime(
  provider: string,
  neededMsValue: number,
  declared?: DeclaredLifetime,
): CloudComputerLifetime {
  const sdkMax = positiveMs(declared?.maxMs);
  const maxLifetimeMs = sdkMax ?? SOAK_MAX_LIFETIME_MS[provider] ?? null;
  return {
    lifetimeMs: maxLifetimeMs === null ? neededMsValue : Math.min(maxLifetimeMs, neededMsValue),
    maxLifetimeMs,
    covered: maxLifetimeMs === null || maxLifetimeMs >= neededMsValue,
    source: sdkMax !== undefined ? 'sdk' : maxLifetimeMs !== null ? 'table' : 'requested',
  };
}

// --- Fingerprint line protocol ---------------------------------------------

export const FP_PREFIX = 'CC_FP ';
export const FP_DONE_PREFIX = 'CC_FP_DONE ';
export const FP_ERROR_PREFIX = 'CC_FP_ERROR ';

const HEX64 = /^[0-9a-f]{64}$/;

export interface FingerprintEntry {
  /** Relative path with forward slashes, as printed by the in-box script. */
  path: string;
  /** sha256 hex of the file bytes. */
  hex: string;
}

export interface ParsedFingerprint {
  /** Well-formed `CC_FP <path> <hex>` entries, in the script's order. */
  entries: FingerprintEntry[];
  /** Count from `CC_FP_DONE <count>`, null when absent. */
  count: number | null;
  /** Reason from `CC_FP_ERROR <reason>`, null when absent. */
  error: string | null;
  /** Raw lines that looked like entries but were malformed (rejected). */
  malformed: string[];
}

/**
 * Parses the fingerprint script's stdout. Only `CC_FP <path> <64-hex>` lines
 * are accepted; an entry-shaped line with a bad digest (or no path) is
 * rejected into `malformed` rather than silently counted.
 */
export function parseFingerprint(stdout: string): ParsedFingerprint {
  const entries: FingerprintEntry[] = [];
  const malformed: string[] = [];
  let count: number | null = null;
  let error: string | null = null;

  for (const raw of stdout.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line === '') continue;
    if (line.startsWith(FP_ERROR_PREFIX)) {
      error = line.slice(FP_ERROR_PREFIX.length).trim() || 'unknown error';
      continue;
    }
    if (line.startsWith(FP_DONE_PREFIX)) {
      const parsed = Number(line.slice(FP_DONE_PREFIX.length).trim());
      count = Number.isFinite(parsed) ? parsed : null;
      continue;
    }
    if (!line.startsWith(FP_PREFIX)) continue;
    const rest = line.slice(FP_PREFIX.length);
    const space = rest.indexOf(' ');
    const path = space === -1 ? '' : rest.slice(0, space);
    const hex = space === -1 ? '' : rest.slice(space + 1);
    if (!path || path.includes(' ') || !HEX64.test(hex)) {
      malformed.push(line);
      continue;
    }
    entries.push({ path, hex });
  }
  return { entries, count, error, malformed };
}

/**
 * Root digest of a fingerprint: sha256 over the concatenation of
 * `${path}:${hex}\n` for the entries sorted ascending by path. Order from the
 * box does not matter — the host sorts before hashing.
 */
export function fingerprintRoot(entries: FingerprintEntry[]): string {
  const canonical = [...entries]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((entry) => `${entry.path}:${entry.hex}\n`)
    .join('');
  return createHash('sha256').update(canonical).digest('hex');
}

// --- Work digest ------------------------------------------------------------

/** The canonical string the in-box work.mjs hashes and prints. */
export function workCanonical(): string {
  return JSON.stringify({
    events: Array.from({ length: 10 }, (_, i) => ({ i })),
    count: 10,
  });
}

/** sha256 the host expects work.mjs to print after importing the install. */
export function expectedWorkDigest(): string {
  return createHash('sha256').update(workCanonical()).digest('hex');
}

// --- In-box scripts (written into the project dir, run with node) -----------

/**
 * fingerprint.mjs — Node built-ins only. Walks package.json,
 * package-lock.json, work.mjs, fingerprint.mjs and every file under
 * node_modules/mitt, prints `CC_FP <relative-path> <sha256hex>` sorted by
 * path, then `CC_FP_DONE <count>`. Exits 1 with `CC_FP_ERROR <reason>` when
 * the install is not there to fingerprint.
 */
export const FINGERPRINT_SCRIPT = `import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();

function fail(reason) {
  process.stdout.write('CC_FP_ERROR ' + reason + '\\n');
  process.exit(1);
}

if (!fs.existsSync(path.join(root, 'package.json'))) fail('missing package.json');
const mittDir = path.join(root, 'node_modules', 'mitt');
if (!fs.existsSync(mittDir) || !fs.statSync(mittDir).isDirectory()) fail('missing node_modules/mitt');

function walk(relDir) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, relDir), { withFileTypes: true })) {
    const rel = relDir + '/' + entry.name;
    if (entry.isDirectory()) out.push(...walk(rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

const rels = [];
for (const rel of ['package.json', 'package-lock.json', 'work.mjs', 'fingerprint.mjs']) {
  const abs = path.join(root, rel);
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) rels.push(rel);
}
for (const rel of walk('node_modules/mitt')) rels.push(rel);
rels.sort();

const lines = [];
for (const rel of rels) {
  const withSlashes = rel.split(path.sep).join('/');
  const hex = createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
  lines.push('CC_FP ' + withSlashes + ' ' + hex);
}
process.stdout.write(lines.length ? lines.join('\\n') + '\\n' : '');
process.stdout.write('CC_FP_DONE ' + rels.length + '\\n');
`;

/**
 * work.mjs — imports the installed `mitt` from node_modules, emits ten ticks
 * into a collected array, and prints `CC_WORK_OK <sha256>` over the canonical
 * JSON the host recomputes with expectedWorkDigest().
 */
export const WORK_SCRIPT = `import { createHash } from 'node:crypto';
import mitt from 'mitt';

const emitter = mitt();
const payloads = [];
emitter.on('tick', (payload) => {
  payloads.push(payload);
});
for (let i = 0; i < 10; i++) emitter.emit('tick', { i });
const canonical = JSON.stringify({ events: payloads, count: 10 });
const digest = createHash('sha256').update(canonical).digest('hex');
process.stdout.write('CC_WORK_OK ' + digest + '\\n');
`;

/** The shell guard: both node and npm must be on PATH. Exit 0 when present. */
export const TOOLCHAIN_PROBE_CMD = 'command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1';

/** `cd` into the project dir and run an in-box node script. */
export function inProjectDirCmd(projectDir: string, script: string): string {
  return `cd '${projectDir}' && node ${script}`;
}

/** The npm install command run in the project dir, in a single exec. */
export function installCmd(projectDir: string): string {
  return `cd '${projectDir}' && npm install --no-audit --no-fund --loglevel=error`;
}
