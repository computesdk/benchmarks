/**
 * Cloud Computer Persistence: does a sandbox keep an installed npm package
 * byte-identical across an idle window and a fresh-client reattach? One unit of
 * work is one cloud computer's life, timed from create through destroy. Named
 * steps, in order:
 *   create      — sandbox.create with a lifetime that covers the whole iteration
 *   install     — probe node+npm, write a package.json/node scripts, `npm install`
 *   fingerprint — sha256 every installed file + a root digest (pre-idle)
 *   idle        — drop the client handle and wait idleMs with no commands
 *   reattach    — a FRESH compute reattaches via `sandbox.getById(sandboxId)`
 *   verify      — re-fingerprint in the box; any missing/changed/extra file is drift
 *   work        — run a script that imports the installed package and print a digest
 *   destroy     — always, bounded, never twice
 *
 * Capability failures are RECORDED, not thrown: a missing toolchain, no
 * getById, a gone box, or a changed sandbox id still lands a record with zeros
 * (the `success.requireData` gate scores it near zero). Only a failed create
 * throws (TaskError — there is no box to measure).
 *
 * Declarative — exports `config` + `task`; `bench run` owns the entrypoint.
 *
 * Run:
 *   pnpm bench benchmarks/stealth/cloud-computer/cloud-computer-persistence.bench.ts --provider e2b --iterations 3
 */

import '../src/env.js';
import type { JsonObject } from '@benchsdk/client';
import { defineBenchmarkConfig, defineTask, TaskError } from '@benchsdk/runner';
import { providers, cloudComputerParticipant } from './providers.js';
import type { ProviderConfig } from '../sandbox/types.js';
import {
  FINGERPRINT_SCRIPT,
  FINGERPRINT_TIMEOUT_MS,
  REATTACH_TIMEOUT_MS,
  SUITE_CONFIG,
  TOOLCHAIN_PROBE_CMD,
  VERIFY_TIMEOUT_MS,
  WORK_SCRIPT,
  WORK_TIMEOUT_MS,
  WORKLOAD_PACKAGE_JSON,
  cloudComputerLifetime,
  cloudComputerNeededMs,
  ensureProjectDir,
  expectedWorkDigest,
  fingerprintRoot,
  idleMs,
  inProjectDirCmd,
  installCmd,
  parseFingerprint,
  projectDirFor,
  writeProjectFile,
  type FingerprintEntry,
} from './cloud-computer.js';
import { declaredLifetime } from '../sandbox/sandbox-soak.js';
import { fullPrecisionScoring } from '../src/util/scoring.js';
import { formatError } from '../src/util/error.js';
import { withTimeout } from '../src/util/timeout.js';
import {
  CREATE_TIMEOUT_MS,
  DESTROY_TIMEOUT_MS,
  POPULATE_TIMEOUT_MS,
  resolveWorkdir,
  type SnapshotSandbox,
} from '../src/util/snapshot.js';

interface CloudComputerCompute {
  sandbox: {
    create(options?: Record<string, any>): Promise<SnapshotSandbox>;
    getById?(id: string): Promise<SnapshotSandbox | null>;
    /** Lifecycle primitive: destroy by id — no live handle needed. */
    destroy?(instanceId: string): Promise<void>;
  };
}

export const config = defineBenchmarkConfig({
  // CI mints cadence variants by exporting BENCHMARK_SLUG/BENCHMARK_NAME
  // (scheduled runs report as cloud-computer-persistence-stealth); literals
  // keep local runs working.
  benchmarkSlug: process.env.BENCHMARK_SLUG ?? SUITE_CONFIG.slug,
  benchmarkName: process.env.BENCHMARK_NAME ?? SUITE_CONFIG.name,
  iterations: SUITE_CONFIG.defaultIterations,
  concurrency: 1,
  groupBy: 'round',
  participants: providers.map(cloudComputerParticipant),
  scoring: fullPrecisionScoring({
    metrics: [
      // Headline: the box reached the post-idle fingerprint AND every file was
      // byte-identical. A provider that loses the install scores near zero.
      { key: 'survived', unit: '0-1', ceiling: 1, higherIsBetter: true, weights: { median: 0.30, p95: 0, p99: 0 } },
      // The installed package is still importable after the id/reattach.
      { key: 'workOk', unit: '0-1', ceiling: 1, higherIsBetter: true, weights: { median: 0.25, p95: 0, p99: 0 } },
      // Reattach latency carries the spread between resumable providers;
      // p95/p99 keep a provider with occasional slow reattaches behind one
      // that is consistently fast.
      { key: 'reattachMs', unit: 'ms', ceiling: 60_000, weights: { median: 0.20, p95: 0.05, p99: 0.05 } },
      { key: 'installMs', unit: 'ms', ceiling: 120_000, weights: { median: 0.05, p95: 0, p99: 0 } },
      { key: 'verifyMs', unit: 'ms', ceiling: 15_000, weights: { median: 0.05, p95: 0, p99: 0 } },
      { key: 'workMs', unit: 'ms', ceiling: 30_000, weights: { median: 0.05, p95: 0, p99: 0 } },
      // Measured and displayed, unscored.
      { key: 'createMs', unit: 'ms', ceiling: 120_000, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'fingerprintMs', unit: 'ms', ceiling: 30_000, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'destroyMs', unit: 'ms', ceiling: 15_000, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'idleMs', unit: 'ms', ceiling: 3_600_000, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'wallClockMs', unit: 'ms', ceiling: 3_600_000, weights: { median: 0, p95: 0, p99: 0 } },
      // Capability flags: recorded so a provider that cannot reattach keeps a
      // row, but not scored directly.
      { key: 'reattachSupported', unit: '0-1', ceiling: 1, higherIsBetter: true, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'boxGone', unit: '0-1', ceiling: 1, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'sameSandboxViolation', unit: '0-1', ceiling: 1, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'fingerprintDrift', unit: 'files', ceiling: 1, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'filesVerified', unit: 'files', ceiling: 100, higherIsBetter: true, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'installToolAvailable', unit: '0-1', ceiling: 1, higherIsBetter: true, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'installOk', unit: '0-1', ceiling: 1, higherIsBetter: true, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'lifetimeCovered', unit: '0-1', ceiling: 1, higherIsBetter: true, weights: { median: 0, p95: 0, p99: 0 } },
      { key: 'requestedLifetimeMs', unit: 'ms', ceiling: 86_400_000, weights: { median: 0, p95: 0, p99: 0 } },
    ],
    // Without both the box and its installed package surviving, there is no
    // cloud-computer persistence result: the record lands but the composite
    // score is near zero.
    success: {
      requireData: { survived: 1, workOk: 1 },
    },
  }),
  display: {
    metrics: [
      { key: 'survived', label: 'Survived', unit: '0-1', direction: 'higher-better', decimals: 0 },
      { key: 'workOk', label: 'Installed package works', unit: '0-1', direction: 'higher-better', decimals: 0 },
      { key: 'reattachMs', label: 'Reattach', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'installMs', label: 'Install', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'verifyMs', label: 'Verify', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'workMs', label: 'Work', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'fingerprintMs', label: 'Fingerprint', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'createMs', label: 'Create', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'destroyMs', label: 'Destroy', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'idleMs', label: 'Idle', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'wallClockMs', label: 'Wall clock', unit: 'ms', direction: 'lower-better', decimals: 0 },
      { key: 'reattachSupported', label: 'Reattach supported', unit: '0-1', direction: 'higher-better', decimals: 0 },
      { key: 'boxGone', label: 'Box gone', unit: '0-1', direction: 'lower-better', decimals: 0 },
      { key: 'sameSandboxViolation', label: 'Same-sandbox violation', unit: '0-1', direction: 'lower-better', decimals: 0 },
      { key: 'fingerprintDrift', label: 'Fingerprint drift', unit: 'files', direction: 'lower-better', decimals: 0 },
      { key: 'filesVerified', label: 'Files verified', unit: 'files', direction: 'higher-better', decimals: 0 },
      { key: 'installToolAvailable', label: 'Node/npm available', unit: '0-1', direction: 'higher-better', decimals: 0 },
      { key: 'installOk', label: 'Install ok', unit: '0-1', direction: 'higher-better', decimals: 0 },
      { key: 'lifetimeCovered', label: 'Lifetime covered', unit: '0-1', direction: 'higher-better', decimals: 0 },
      { key: 'requestedLifetimeMs', label: 'Requested lifetime', unit: 'ms', direction: 'higher-better', decimals: 0 },
    ],
    steps: [
      { key: 'create', label: 'Create', order: 0 },
      { key: 'install', label: 'Install', order: 1 },
      { key: 'fingerprint', label: 'Fingerprint', order: 2 },
      { key: 'idle', label: 'Idle', order: 3 },
      { key: 'reattach', label: 'Reattach', order: 4 },
      { key: 'verify', label: 'Verify', order: 5 },
      { key: 'work', label: 'Work', order: 6 },
      { key: 'destroy', label: 'Destroy', order: 7 },
    ],
    overview: { defaultMetric: 'compositeScore', defaultLayout: 'ranking' },
  },
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const task = defineTask<ProviderConfig>(async (ctx) => {
  const { participant, log, step, measure } = ctx;
  const p = participant;
  const provider = p.name;

  const compute = p.createCompute() as CloudComputerCompute;
  const createTimeout = p.timeout ?? CREATE_TIMEOUT_MS;
  const cleanupTimeout = p.destroyTimeoutMs ?? DESTROY_TIMEOUT_MS;
  const declared = declaredLifetime(compute);
  const lifetime = cloudComputerLifetime(provider, cloudComputerNeededMs(), declared);
  // briq refuses a create-time timeout; cloudComputerParticipant deletes the
  // option for it, so do not re-add it here.
  const createOptions: Record<string, any> =
    provider === 'briq'
      ? { ...p.sandboxOptions }
      : { ...p.sandboxOptions, timeout: lifetime.lifetimeMs };

  const runId = `${provider}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  let initialSandbox: SnapshotSandbox | undefined;
  let sandbox: SnapshotSandbox | undefined;
  let freshCompute: CloudComputerCompute | undefined;
  let sandboxRef: SnapshotSandbox | undefined;
  let sandboxId = '';
  let workdir = '';
  let projectDir = '';
  let fingerprintEntries: FingerprintEntry[] = [];
  let fingerprintRootPre = '';
  let reattachMechanism = 'none';
  let errorText: string | undefined;

  let createMs = 0;
  let installMs = 0;
  let fingerprintMs = 0;
  let idleMsObserved = 0;
  let reattachMs = 0;
  let verifyMs = 0;
  let workMs = 0;
  let destroyMs = 0;
  let survived = 0;
  let workOk = 0;
  let installToolAvailable = 0;
  let installOk = 0;
  let reattachSupported = 0;
  let boxGone = 0;
  let sameSandboxViolation = 0;
  let fingerprintDrift = 0;
  let filesVerified = 0;
  const requestedLifetimeMs = lifetime.lifetimeMs;
  const lifetimeCovered = lifetime.covered ? 1 : 0;

  const rStart = performance.now();

  try {
    // ── create ────────────────────────────────────────────────────────────
    const createStart = performance.now();
    try {
      sandbox = await step('create', () =>
        withTimeout(
          compute.sandbox.create(createOptions),
          createTimeout,
          'Cloud computer creation timed out',
          (s) => s.destroy(),
        ),
      );
    } catch (err) {
      createMs = performance.now() - createStart;
      // A failed create is the one throw: there is no box to measure.
      throw new TaskError('cloud computer create failed: ' + formatError(err), {
        code: 'cloud_computer_create_failed',
        data: {
          provider,
          createMs,
          requestedLifetimeMs,
          lifetimeCovered,
          lifetimeMs: lifetime.lifetimeMs,
          maxLifetimeMs: lifetime.maxLifetimeMs,
          lifetimeSource: lifetime.source,
          error: formatError(err),
          replicateMs: [Math.max(0, performance.now() - rStart)],
        } as unknown as JsonObject,
      });
    }
    createMs = performance.now() - createStart;
    initialSandbox = sandbox;
    sandboxId = sandbox.sandboxId;
    measure({ createMs, requestedLifetimeMs, lifetimeCovered });

    // ── install ───────────────────────────────────────────────────────────
    await step('install', async () => {
      const installStart = performance.now();
      try {
        workdir = await resolveWorkdir(sandbox!, createTimeout);
        projectDir = projectDirFor(workdir, runId);
        const probe = await sandbox!.runCommand(TOOLCHAIN_PROBE_CMD, { timeout: createTimeout });
        if (probe.exitCode !== 0) {
          // No node/npm: record the capability result and skip straight to
          // destroy. No point installing, idling, or reattaching.
          installToolAvailable = 0;
          installOk = 0;
          reattachSupported = 0;
          survived = 0;
          workOk = 0;
          errorText = 'node and npm are not available in the sandbox';
          return;
        }
        installToolAvailable = 1;
        // Not every adapter's writeFile creates parent directories, so make
        // the project dir first (mirrors populateFilesystem in snapshot.ts).
        await ensureProjectDir(sandbox!.filesystem, workdir, projectDir);
        await writeProjectFile(sandbox!.filesystem, workdir, projectDir, 'package.json', WORKLOAD_PACKAGE_JSON);
        await writeProjectFile(sandbox!.filesystem, workdir, projectDir, 'fingerprint.mjs', FINGERPRINT_SCRIPT);
        await writeProjectFile(sandbox!.filesystem, workdir, projectDir, 'work.mjs', WORK_SCRIPT);
        const res = await withTimeout(
          sandbox!.runCommand(installCmd(projectDir), { timeout: POPULATE_TIMEOUT_MS }),
          POPULATE_TIMEOUT_MS,
          'npm install timed out',
        );
        installOk = res.exitCode === 0 ? 1 : 0;
        if (installOk === 0) errorText = `npm install exited ${res.exitCode}`;
      } catch (err) {
        installOk = 0;
        errorText = formatError(err);
      }
      installMs = performance.now() - installStart;
      measure({ installMs, installToolAvailable, installOk });
    });

    // Gate on a successful install, not just an available toolchain: when the
    // install failed (or the write/timeout path threw) survived can only be 0,
    // so fingerprint/idle/reattach/verify/work would just waste the idle window.
    // The capability flags recorded by the install step are still reported.
    if (installOk === 1) {
      // ── fingerprint (pre-idle) ──────────────────────────────────────────
      await step('fingerprint', async () => {
        const fpStart = performance.now();
        try {
          const res = await withTimeout(
            sandbox!.runCommand(inProjectDirCmd(projectDir, 'fingerprint.mjs'), { timeout: FINGERPRINT_TIMEOUT_MS }),
            FINGERPRINT_TIMEOUT_MS,
            'fingerprint timed out',
          );
          const parsed = parseFingerprint(res.stdout ?? '');
          if (parsed.error) errorText = errorText ?? `fingerprint: ${parsed.error}`;
          fingerprintEntries = parsed.entries;
          fingerprintRootPre = fingerprintRoot(parsed.entries);
          if (res.exitCode !== 0 && !errorText) errorText = `fingerprint exited ${res.exitCode}`;
        } catch (err) {
          errorText = errorText ?? formatError(err);
        }
        fingerprintMs = performance.now() - fpStart;
        measure({
          fingerprintMs,
          filesVerified: fingerprintEntries.length,
          fingerprintRoot: fingerprintRootPre,
        });
      });

      // ── idle (drop the handle, then wait with no commands) ─────────────
      await step('idle', async () => {
        sandbox = undefined;
        const idleStart = performance.now();
        await sleep(idleMs);
        idleMsObserved = performance.now() - idleStart;
        measure({ idleMs: idleMsObserved });
      });

      // ── reattach from a FRESH compute ──────────────────────────────────
      const reattachStart = performance.now();
      await step('reattach', async () => {
        freshCompute = p.createCompute() as CloudComputerCompute;
        const getById = freshCompute.sandbox.getById;
        if (typeof getById !== 'function') {
          // No reattach verb: a capability result, not a task failure.
          reattachSupported = 0;
          reattachMechanism = 'none';
          survived = 0;
          workOk = 0;
          return;
        }
        try {
          const handle = await withTimeout(
            getById.call(freshCompute.sandbox, sandboxId),
            REATTACH_TIMEOUT_MS,
            'getById timed out',
          );
          reattachSupported = 1;
          reattachMechanism = 'getById';
          if (!handle) {
            boxGone = 1;
            survived = 0;
            workOk = 0;
            return;
          }
          if (handle.sandboxId !== sandboxId) {
            // A different id is a same-sandbox violation: never adopt it.
            sameSandboxViolation = 1;
            survived = 0;
            workOk = 0;
            return;
          }
          sandboxRef = handle;
        } catch (err) {
          reattachSupported = 1;
          errorText = errorText ?? formatError(err);
          survived = 0;
          workOk = 0;
        }
      });
      reattachMs = performance.now() - reattachStart;
      measure({ reattachMs, reattachSupported, boxGone, sameSandboxViolation });

      // ── verify (post-idle fingerprint, compare) ────────────────────────
      if (sandboxRef) {
        const verifyStart = performance.now();
        await step('verify', async () => {
          try {
            const res = await withTimeout(
              sandboxRef!.runCommand(inProjectDirCmd(projectDir, 'fingerprint.mjs'), { timeout: VERIFY_TIMEOUT_MS }),
              VERIFY_TIMEOUT_MS,
              'verify fingerprint timed out',
            );
            const parsed = parseFingerprint(res.stdout ?? '');
            const post = new Map(parsed.entries.map((entry) => [entry.path, entry.hex]));
            const pre = new Map(fingerprintEntries.map((entry) => [entry.path, entry.hex]));
            let missing = 0;
            let changed = 0;
            let verified = 0;
            for (const [path, hex] of pre) {
              if (!post.has(path)) missing++;
              else if (post.get(path) !== hex) changed++;
              else verified++;
            }
            let unexpected = 0;
            for (const path of post.keys()) if (!pre.has(path)) unexpected++;
            fingerprintDrift = missing + changed + unexpected;
            filesVerified = verified;
            if (parsed.error) errorText = errorText ?? `verify: ${parsed.error}`;
            survived =
              res.exitCode === 0 && fingerprintDrift === 0 && pre.size > 0 && !parsed.error ? 1 : 0;
          } catch (err) {
            errorText = errorText ?? formatError(err);
            survived = 0;
          }
          verifyMs = performance.now() - verifyStart;
          measure({ verifyMs, survived, fingerprintDrift, filesVerified });
        });

        // ── work (import the installed package) ──────────────────────────
        const workStart = performance.now();
        await step('work', async () => {
          try {
            const expected = expectedWorkDigest();
            const res = await withTimeout(
              sandboxRef!.runCommand(inProjectDirCmd(projectDir, 'work.mjs'), { timeout: WORK_TIMEOUT_MS }),
              WORK_TIMEOUT_MS,
              'work timed out',
            );
            const stdout = res.stdout ?? '';
            workOk = res.exitCode === 0 && stdout.includes(`CC_WORK_OK ${expected}`) ? 1 : 0;
            if (workOk === 0) errorText = errorText ?? `work digest mismatch (exit ${res.exitCode})`;
          } catch (err) {
            errorText = errorText ?? formatError(err);
            workOk = 0;
          }
          workMs = performance.now() - workStart;
          measure({ workMs, workOk, ...(workOk === 0 && errorText ? { error: errorText } : {}) });
        });
      }
    }
  } finally {
    // ── destroy (always; never twice) ─────────────────────────────────────
    const destroyStart = performance.now();
    await step(
      'destroy',
      async () => {
        try {
          if (freshCompute && typeof freshCompute.sandbox.destroy === 'function' && sandboxId) {
            await withTimeout(freshCompute.sandbox.destroy(sandboxId), cleanupTimeout, 'destroy timed out');
          } else if (sandboxRef) {
            await withTimeout(sandboxRef.destroy(), cleanupTimeout, 'destroy timed out');
          } else if (initialSandbox) {
            await withTimeout(initialSandbox.destroy(), cleanupTimeout, 'destroy timed out');
          }
        } catch (err) {
          log('destroy failed', { level: 'warn', meta: { error: formatError(err) } });
        }
      },
      { reportConcurrency: false },
    );
    destroyMs = performance.now() - destroyStart;
    measure({ destroyMs });
  }

  const wallClockMs = performance.now() - rStart;
  // Every iteration that reaches here lands a full record — capability
  // failures included (zeros), not just the happy path.
  measure({
    createMs,
    installMs,
    fingerprintMs,
    idleMs: idleMsObserved,
    reattachMs,
    verifyMs,
    workMs,
    destroyMs,
    survived,
    workOk,
    reattachSupported,
    boxGone,
    sameSandboxViolation,
    fingerprintDrift,
    filesVerified,
    installToolAvailable,
    installOk,
    lifetimeCovered,
    requestedLifetimeMs,
    wallClockMs,
    fingerprintRoot: fingerprintRootPre,
    reattachMechanism,
  });

  const data: JsonObject = {
    provider,
    sandboxId,
    workdir,
    projectDir,
    lifetimeMs: lifetime.lifetimeMs,
    maxLifetimeMs: lifetime.maxLifetimeMs,
    lifetimeSource: lifetime.source,
    createMs,
    installMs,
    fingerprintMs,
    idleMs: idleMsObserved,
    reattachMs,
    verifyMs,
    workMs,
    destroyMs,
    wallClockMs,
    survived,
    workOk,
    reattachSupported,
    // String field: recorded in data only, never a display metric.
    reattachMechanism,
    boxGone,
    sameSandboxViolation,
    fingerprintDrift,
    filesVerified,
    installToolAvailable,
    installOk,
    lifetimeCovered,
    requestedLifetimeMs,
    fingerprintRoot: fingerprintRootPre,
    ...(errorText ? { error: errorText } : {}),
    replicateMs: [wallClockMs],
  } as unknown as JsonObject;

  return { data, latencyMs: wallClockMs };
});
