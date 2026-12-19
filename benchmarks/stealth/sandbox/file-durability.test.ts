import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILE_SYNC_SETUP, writeZeroFile } from './file-durability.js';
import { timed } from './shell-timing.js';

const dir = mkdtempSync(join(tmpdir(), 'benchsdk-file-flush-'));
try {
  // Only these commands are available to the fixture. A real global sync would
  // affect the machine running the test, so every flush records its arguments.
  for (const cmd of ['head', 'grep', 'date']) {
    const exe = spawnSync('sh', ['-c', 'command -v "$1"', 'sh', cmd], { encoding: 'utf8' });
    assert.equal(exe.status, 0);
    symlinkSync(exe.stdout.trim(), join(dir, cmd));
  }
  const trace = join(dir, 'calls');
  const file = 'test file';
  const env = { ...process.env, PATH: dir, TRACE: trace };
  const execute = (exit: string) =>
    spawnSync('/bin/sh', ['-c', timed(writeZeroFile(file, 17), FILE_SYNC_SETUP)], {
      cwd: dir, env: { ...env, FLUSH_STATUS: exit }, encoding: 'utf8',
    });
  const calls = () => readFileSync(trace, 'utf8').trimEnd().split('\n');
  const reset = () => writeFileSync(trace, '');
  const sync = join(dir, 'sync');
  const traceSync = '#!/bin/sh\nprintf "sync:%s:%s:%s\\n" "$#" "$1" "$2" >> "$TRACE"\nexit "$FLUSH_STATUS"\n';
  // Older GNU sync also lacks file scope. A brand string alone proves nothing.
  writeFileSync(sync, traceSync + '# GNU coreutils\n', { mode: 0o755 });
  reset();
  assert.notEqual(execute('0').status, 0);
  assert.equal(readFileSync(trace, 'utf8'), ''); // Unknown sync was never called.
  symlinkSync(process.execPath, join(dir, 'node'));
  assert.equal(execute('27').status, 0);
  assert.equal(readFileSync(trace, 'utf8'), '');
  const python = spawnSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' });
  if (python.status === 0) {
    symlinkSync(python.stdout.trim(), join(dir, 'python3'));
    rmSync(join(dir, 'node'));
    assert.equal(execute('27').status, 0);
    assert.equal(readFileSync(trace, 'utf8'), '');
  }
  writeFileSync(sync, traceSync + '# If one or more files are specified, sync only them,\n');
  for (const code of ['0', '27']) {
    reset();
    assert.equal(execute(code).status, Number(code));
    assert.deepEqual(calls(), ['sync:2:--:test file']);
  }
  assert.equal(readFileSync(join(dir, file)).length, 17);
  writeFileSync(join(dir, 'fsync'), '#!/bin/sh\nprintf "fsync:%s:%s\\n" "$#" "$1" >> "$TRACE"\nexit "$FLUSH_STATUS"\n', { mode: 0o755 });
  for (const code of ['0', '27']) {
    reset();
    assert.equal(execute(code).status, Number(code));
    assert.deepEqual(calls(), ['fsync:1:test file']);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
