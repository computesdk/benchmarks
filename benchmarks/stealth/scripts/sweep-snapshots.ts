/**
 * Delete stale snapshots on a provider so they stop counting against its
 * storage quota.
 *
 * Benchmarks delete the snapshots they take, but two kinds still pile up:
 * a snapshot whose cleanup delete failed (e.g. an HTTP 502), and image-build
 * snapshots a provider makes on its own when a sandbox boots from a container
 * image (Promigence builds one per image digest and never drops old ones).
 *
 * Deletes every snapshot older than --older-than-hours, except:
 *   - snapshots with an alias (named templates; pass --include-aliased to sweep them)
 *   - the newest image build per image name and tier (still in use by oci-tti)
 *
 * Run (vault creds first):
 *   . ./benchmarks/stealth/scripts/load-vault-secrets.sh '^(PROMIGENCE_API_KEY)='
 *   pnpm tsx benchmarks/stealth/scripts/sweep-snapshots.ts --provider promigence --older-than-hours 24 --dry-run
 *   pnpm tsx benchmarks/stealth/scripts/sweep-snapshots.ts --provider promigence --older-than-hours 24
 *
 * Flags:
 *   --provider <name>         provider key (required; only promigence is supported)
 *   --older-than-hours <n>    only delete snapshots created more than n hours ago (required)
 *   --include-aliased         also delete aliased snapshots
 *   --dry-run                 list what would be deleted without deleting
 *   --attempts <n>            retries per snapshot (default 3)
 */
import '../src/env.js';
import { providers } from '../sandbox/providers.js';
import { retryCleanup, withTimeout } from '../src/util/timeout.js';

interface SnapshotEntry {
  id: string;
  createdAt?: Date | string;
  metadata?: Record<string, unknown>;
}

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const providerName = value('--provider');
const olderThanRaw = value('--older-than-hours')?.trim();
const olderThanHours = olderThanRaw ? Number(olderThanRaw) : NaN;
const includeAliased = flag('--include-aliased');
const dryRun = flag('--dry-run');
const attempts = Number(value('--attempts')) || 3;

if (!providerName || !Number.isFinite(olderThanHours) || olderThanHours < 0) {
  console.error('usage: --provider <name> --older-than-hours <n> [--include-aliased] [--dry-run]');
  process.exit(1);
}

// Only providers whose snapshot.list() shape (alias/repo/tier metadata) has
// been checked against this policy; others may list named templates or
// box-identity snapshots that must never be swept.
const SUPPORTED = ['promigence'];
if (!SUPPORTED.includes(providerName)) {
  console.error(`sweep-snapshots supports ${SUPPORTED.join(', ')} only; got "${providerName}"`);
  process.exit(1);
}

const p = providers.find((x) => x.name === providerName);
if (!p) {
  console.error(`unknown provider "${providerName}"; known: ${providers.map((x) => x.name).join(', ')}`);
  process.exit(1);
}
for (const key of p.requiredEnvVars) {
  if (!process.env[key]) {
    console.error(`missing env var ${key} — load it first (see header comment)`);
    process.exit(1);
  }
}

const snapshots = (p.createCompute() as any).snapshot;
if (typeof snapshots?.list !== 'function' || typeof snapshots?.delete !== 'function') {
  console.error(`${providerName} compute has no snapshot.list()/delete() — cannot sweep`);
  process.exit(1);
}

const listed = (await snapshots.list()) as SnapshotEntry[];
const cutoff = Date.now() - olderThanHours * 3_600_000;
// Some adapters return ISO strings; the Promigence adapter maps a missing
// `created_at` to the Unix epoch. An unknown time yields NaN and is never swept.
const createdMs = (s: SnapshotEntry) => {
  const ms = s.createdAt === undefined ? NaN : new Date(s.createdAt).getTime();
  return ms > 0 ? ms : NaN;
};
const str = (v: unknown) => (typeof v === 'string' ? v : '');

// `repo` is `image:<name>@sha256:<digest>` for image builds; a new upstream
// digest makes a new build, so keep only the newest build per name and tier.
// Named templates are excluded so a newer template (which may add setup
// steps) never displaces the plain build a benchmark boots from.
const imageKey = (s: SnapshotEntry) => {
  const repo = str(s.metadata?.repo);
  return repo.startsWith('image:') ? `${repo.split('@')[0]}|${str(s.metadata?.tier)}` : undefined;
};
const newestImage = new Map<string, SnapshotEntry>();
for (const s of listed) {
  const key = imageKey(s);
  if (key === undefined || str(s.metadata?.alias) || Number.isNaN(createdMs(s))) continue;
  const cur = newestImage.get(key);
  if (!cur || createdMs(s) > createdMs(cur)) newestImage.set(key, s);
}

const stale = listed.filter((s) => {
  if (!(createdMs(s) < cutoff)) return false;
  if (!includeAliased && str(s.metadata?.alias)) return false;
  const key = imageKey(s);
  return key === undefined || newestImage.get(key) !== s;
});

console.log(`${providerName}: ${listed.length} snapshot(s) listed, ${stale.length} stale (older than ${olderThanHours}h)`);
for (const s of stale) {
  console.log(`  ${s.id}  ${String(s.createdAt ?? '?')}  ${str(s.metadata?.repo).split('@')[0]}  ${str(s.metadata?.tier)}`);
}
if (dryRun || stale.length === 0) process.exit(0);

let deleted = 0;
let failed = 0;
for (const s of stale) {
  try {
    await retryCleanup(() => withTimeout(snapshots.delete(s.id), 30_000, 'Snapshot delete timeout'), attempts);
    deleted += 1;
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${s.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

console.log(`deleted ${deleted}, failed ${failed}`);
process.exit(failed > 0 ? 2 : 0);
