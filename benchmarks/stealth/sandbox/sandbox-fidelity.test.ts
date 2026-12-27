import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { TaskContext } from '@benchsdk/runner';
import { fidelitySetupCommand } from './sandbox-fidelity.js';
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

for (const relative of [true, false]) {
  const root = await mkdtemp(join(tmpdir(), "fidelity link's-"));
  try {
    const dir = relative ? './payload' : join(root, 'payload');
    const source = join(root, 'payload');
    await mkdir(source);
    await writeFile(join(source, 'run.sh'), '#!/bin/sh\n');
    await writeFile(join(source, 'payload.txt'), 'original');
    execFileSync('sh', ['-c', fidelitySetupCommand(dir)], { cwd: root });
    assert.equal(await readFile(join(source, 'link.txt'), 'utf8'), 'original');
    await rename(source, join(root, 'restored'));
    assert.equal(await readFile(join(root, 'restored/link.txt'), 'utf8'), 'original');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
