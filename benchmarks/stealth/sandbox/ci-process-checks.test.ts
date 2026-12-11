import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { checkConcurrentExec, checkDetachedExec } from './ci-process-checks.js';

const runShell = promisify(execFile);
async function shell(command: string) {
  try {
    const { stdout, stderr } = await runShell('sh', ['-c', command], { timeout: 30_000 });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string };
    return { exitCode: Number(failed.code) || 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

test('two independent shells can meet while both are running', async () => {
  assert.equal((await checkConcurrentExec(shell)).overlapped, true);
});

test('a serialized executor cannot earn a concurrent pass', async () => {
  let pending = Promise.resolve();
  const serial = (command: string) => {
    const result = pending.then(() => shell(command));
    pending = result.then(() => {});
    return result;
  };
  await assert.rejects(() => checkConcurrentExec(serial), /did not observe/);
});

test('a successful response without command output is insufficient', async () => {
  await assert.rejects(() => checkConcurrentExec(async () => ({ exitCode: 0, stdout: '', stderr: '' })), /did not observe/);
});

test('shell detachment survives the launch call', async () => {
  await checkDetachedExec(shell, false);
});

test('a detached worker survives an eleven-second launch response delay', async () => {
  let calls = 0;
  await checkDetachedExec(async (command) => {
    const isLaunch = calls++ === 0;
    const result = await shell(command);
    if (isLaunch) await delay(11_000);
    return result;
  }, false);
});

test('ignoring the native background option cannot pass as detached', async () => {
  await assert.rejects(() => checkDetachedExec(shell, true), /detached launch failed/);
});
