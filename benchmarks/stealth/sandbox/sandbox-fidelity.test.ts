import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { TaskContext } from '@benchsdk/runner';
import { task } from './sandbox-fidelity.bench.js';
import type { ProviderConfig } from './types.js';

function fixture(writeDelayMs: number, timeout: number) {
  let destroys = 0;
  const sandbox = {
    sandboxId: 'fidelity-budget-test',
    runCommand: async (command: string) => ({
      exitCode: 0,
      stdout: command === 'pwd' ? '/workspace\n' : '',
    }),
    filesystem: {
      mkdir: async () => {},
      writeFile: async (_path: string, content: string) => {
        if (content.length === 256 * 1024) await delay(writeDelayMs);
      },
      readFile: async () => '',
      exists: async () => false,
    },
    destroy: async () => { destroys += 1; },
  };
  const ctx: TaskContext<ProviderConfig> = {
    participant: {
      name: 'fidelity-budget-test',
      requiredEnvVars: [],
      timeout,
      createCompute: () => ({ sandbox: { create: async () => sandbox } }),
    },
    taskIndex: 0,
    step: (async (_name: string, fn: () => unknown) => fn()) as TaskContext<ProviderConfig>['step'],
    measure: () => {},
    log: () => {},
  };
  return { ctx, destroys: () => destroys };
}

const withinBudget = fixture(1_100, 5_000);
const result = await task(withinBudget.ctx);
assert.ok(result?.data);
assert.ok(Number(result.data.populateMs) >= 1_000, 'setup may take longer than one second');
assert.equal(result.data.snapshotSupported, false);
assert.equal(withinBudget.destroys(), 1);

const overBudget = fixture(200, 100);
await assert.rejects(Promise.resolve(task(overBudget.ctx)), /Filesystem population timed out/);
assert.equal(overBudget.destroys(), 1, 'a real deadline still cleans up the sandbox');

console.log('sandbox-fidelity budget tests passed');

// The box-identity restore fallback can return after the resume step timed
// out. That new handle must survive in the exit drain instead of being lost.
const pauseBench = await import('./sandbox-pause-resume.bench.js');
let creates = 0;
let lateDestroyed = 0;
const pausedBox = {
  sandboxId: 'paused-fixture',
  filesystem: { mkdir: async () => {}, writeFile: async () => {} },
  runCommand: async () => ({ stdout: '/workspace', stderr: '', exitCode: 0, durationMs: 0 }),
  destroy: async () => {},
};
const pauseCtx = {
  participant: { name: 'pause-cleanup-fixture', requiredEnvVars: [], timeout: 5,
    destroyTimeoutMs: 10, snapshotWorkdir: '/workspace',
    createCompute: () => ({
      sandbox: { create: async () => {
        if (++creates === 1) return pausedBox;
        await delay(20);
        return { ...pausedBox, destroy: async () => { lateDestroyed++; } };
      } },
      snapshot: { create: async () => ({ id: pausedBox.sandboxId }), delete: async () => {} },
    }),
  },
  taskIndex: 0, step: async (_name: string, fn: () => unknown) => fn(), measure: () => {}, log: () => {},
};
await Promise.resolve(pauseBench.task(pauseCtx as any)).catch(() => {});
assert.equal(creates, 2, 'the fixture reached the box-identity restore fallback');
await pauseBench.beforeExit();
assert.equal(lateDestroyed, 1, 'the late resume-create is destroyed before exit');

// A slow lookup spends most of the outer resume budget. The fallback create
// then resolves before its own timer, after the outer finally has completed,
// and readiness rejects: a resolve-only outer late handler cannot catch it.
let lateReadinessDestroyed = 0;
let delayedCreates = 0;
const lateReadinessCtx = {
  ...pauseCtx,
  participant: {
    ...pauseCtx.participant, timeout: 50,
    createCompute: () => ({
      sandbox: {
        getById: async () => { await delay(40); return undefined; },
        create: async () => {
          if (++delayedCreates === 1) return pausedBox;
          await delay(30);
          return { ...pausedBox,
            runCommand: async () => { throw new Error('late readiness failed'); },
            destroy: async () => { lateReadinessDestroyed++; },
          };
        },
      },
      snapshot: { create: async () => ({ id: pausedBox.sandboxId }), delete: async () => {} },
    }),
  },
};
await Promise.resolve(pauseBench.task(lateReadinessCtx as any)).catch(() => {});
await pauseBench.beforeExit();
assert.equal(delayedCreates, 2);
assert.equal(lateReadinessDestroyed, 1, 'late ownership is cleaned even if readiness would reject');
