import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { checkSourceIntact, createBenchmarkSnapshot, resolveSnapshotDir, startSourceHeartbeat } from './snapshot.js';

const exec = promisify(execFile);

async function testHeartbeatLaunch(mode: 'setsid' | 'setsid-fork' | 'amber' | 'tangle') {
  const nativeBackground = mode === 'amber' || mode === 'tangle';
  const directory = await mkdtemp(join(tmpdir(), 'snapshot heartbeat-'));
  const writerPidFile = join(directory, 'writer-pid');
  const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, TMPDIR: directory };
  let detachedPid: number | undefined;
  const sandbox = {
    sandboxId: 'local-heartbeat',
    provider: nativeBackground ? mode : undefined,
    async runCommand(command: string, options?: { background?: boolean; timeout?: number }) {
      if (options?.background) {
        assert.ok(nativeBackground);
        assert.equal(options.timeout, undefined, 'the detached writer has no command lifetime limit');
        const child = spawn('sh', ['-c', command], { env, detached: true, stdio: 'ignore' });
        detachedPid = child.pid;
        await once(child, 'spawn');
        child.unref();
        return { exitCode: 0, stdout: '' };
      }
      if (nativeBackground) {
        assert.doesNotMatch(command, /\bnohup\b/, 'foreground commands cannot detach a writer on this provider');
      }
      try {
        const { stdout } = await exec('sh', ['-c', command], {
          env,
          timeout: 10_000,
        });
        return { exitCode: 0, stdout };
      } catch (error) {
        const failure = error as { code: number; stdout: string };
        return { exitCode: failure.code, stdout: failure.stdout };
      }
    },
  };
  try {
    if (!nativeBackground) {
      const setsid = await exec('sh', ['-c', 'command -v setsid']).then((r) => r.stdout.trim(), () => '');
      const nohup = (await exec('sh', ['-c', 'command -v nohup'])).stdout.trim();
      const setsidWrapper = setsid
        ? `#!/bin/sh\nexec "${setsid}" ${mode === 'setsid-fork' ? '-f ' : ''}"$@"\n`
        : [
            '#!/usr/bin/env python3',
            'import os, sys',
            `if ${mode === 'setsid-fork' ? 'True' : 'False'} or os.getpgrp() == os.getpid():`,
            '    if os.fork() != 0: os._exit(0)',
            'os.setsid()',
            'os.execvp(sys.argv[1], sys.argv[1:])',
            '',
          ].join('\n');
      await writeFile(join(directory, 'setsid'), setsidWrapper, { mode: 0o755 });
      await writeFile(join(directory, 'nohup'), `#!/bin/sh\necho "$$" > "${writerPidFile}"\nexec "${nohup}" "$@"\n`, { mode: 0o755 });
    }
    const heartbeat = await startSourceHeartbeat(sandbox, `launch-${mode}`);
    const writerPid = nativeBackground ? detachedPid : Number((await readFile(writerPidFile, 'utf8')).trim());
    assert.equal(heartbeat.pid, writerPid, 'track the actual writer PID');
    assert.equal((await checkSourceIntact(kept, sandbox, heartbeat)).sourceIntact, true);
    process.kill(heartbeat.pid, 'SIGKILL');
    assert.equal((await checkSourceIntact(kept, sandbox, heartbeat)).sourceIntact, false);
  } finally {
    const pid = detachedPid ?? Number(await readFile(writerPidFile, 'utf8').catch(() => ''));
    if (pid > 0) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    await rm(directory, { recursive: true, force: true });
  }
}

const hb = { pid: 42, file: '/tmp/hb' };
const kept = { snapshot: { capabilities: { source: 'kept' } } };
const destroyed = (found: unknown) => ({
  snapshot: { capabilities: { source: 'destroyed' } },
  sandbox: { getById: async () => found },
});
const box = (outputs: Array<string | Error>) => {
  let i = 0;
  return {
    sandboxId: 'sbx-1',
    async runCommand() {
      const out = outputs[Math.min(i++, outputs.length - 1)];
      if (out instanceof Error) throw out;
      return { exitCode: 0, stdout: out };
    },
  };
};

async function main() {
  await testHeartbeatLaunch('setsid');
  await testHeartbeatLaunch('setsid-fork');
  await testHeartbeatLaunch('amber');
  await testHeartbeatLaunch('tangle');

  await assert.rejects(
    startSourceHeartbeat(
      {
        sandboxId: 'amber-fail',
        provider: 'amber',
        async runCommand(_cmd, opts) {
          assert.equal(opts?.background, true);
          return { exitCode: 125, stdout: '' };
        },
      },
      'detached-fail',
      1_000,
    ),
    /detached command exited 125/,
  );

  const root = box(['/']);
  assert.deepEqual(await resolveSnapshotDir(root, kept, 1_000, '/workspace/'), { dir: '/workspace', source: 'configured' });
  const volume = { snapshot: { capabilities: { scope: 'volume', path: '/cache', excludes: ['/tmp'] } } };
  assert.deepEqual(await resolveSnapshotDir(root, volume, 1_000, '/workspace'), { dir: '/cache', source: 'capability' });
  await assert.rejects(resolveSnapshotDir(root, kept, 1_000, 'workspace'), /snapshot workdir/);
  const excludes = { snapshot: { capabilities: { excludes: ['/tmp'] } } };
  await assert.rejects(resolveSnapshotDir(root, excludes, 1_000, '/tmp/../tmp/payload'), /snapshot workdir/);
  assert.deepEqual(await resolveSnapshotDir(box(['/home/user']), kept), { dir: '/home/user', source: 'workdir' });

  // A probe that throws is not proof the source is gone: cleanup must still destroy it.
  const unreachable = await checkSourceIntact(kept, box([new Error('ECONNRESET')]), hb);
  assert.equal(unreachable.sourceIntact, false);
  assert.equal(unreachable.sourceGone, false);
  assert.match(unreachable.reason ?? '', /unreachable after snapshot: ECONNRESET/);

  // Only getById finding nothing proves the source is gone.
  const gone = await checkSourceIntact(destroyed(null), box(['alive\n1']), hb);
  assert.equal(gone.sourceIntact, false);
  assert.equal(gone.sourceGone, true);

  // A rejected getById (transient API error) is not proof either: fall through to the probes.
  const flaky = {
    snapshot: { capabilities: { source: 'destroyed' } },
    sandbox: { getById: async () => { throw new Error('503'); } },
  };
  const lookupFailed = await checkSourceIntact(flaky, box(['alive\n3', 'alive\n8\n1000\n1100']), hb);
  assert.equal(lookupFailed.sourceGone, false);
  assert.equal(lookupFailed.sourceIntact, true);

  // Declared destroyed but still there (and alive) is checked, not excused.
  const alive = await checkSourceIntact(destroyed(box(['alive\n3', 'alive\n8\n1000\n1100\n3600\n3700'])), box([]), hb);
  assert.equal(alive.sourceIntact, true);
  assert.equal(alive.snapshotFreezeMs, 2500);

  // PID gone (e.g. Vercel's stop-on-snapshot, then auto-resume) fails without claiming gone.
  const dead = await checkSourceIntact(kept, box(['dead\n5', 'dead\n5\n1000\n1100']), hb);
  assert.equal(dead.sourceIntact, false);
  assert.equal(dead.sourceGone, false);
  assert.match(dead.reason ?? '', /heartbeat pid 42 gone/);

  // Alive but heartbeat not advancing fails.
  const stalled = await checkSourceIntact(kept, box(['alive\n5', 'alive\n5\n1000\n1100']), hb);
  assert.equal(stalled.sourceIntact, false);
  assert.match(stalled.reason ?? '', /heartbeat stopped/);

  // Explicit snapshotScope:'disk' skips the scope:'full' probe on the first call.
  const directDiskCalls: Array<{ name?: string; scope?: string }> = [];
  const directDiskSnap = await createBenchmarkSnapshot(
    {
      snapshot: {
        capabilities: { memory: false },
        create: async (_id, opts) => {
          directDiskCalls.push(opts ?? {});
          return { id: 'snap-direct-disk' };
        },
      },
    },
    'sbx-0',
    'direct-disk-1',
    'disk',
  );
  assert.equal(directDiskSnap.id, 'snap-direct-disk');
  assert.deepEqual(directDiskCalls, [{ name: 'direct-disk-1', scope: 'disk' }]);

  // Disk-only providers that reject scope:'full' fall back to default live capture
  // and memoize the rejection per compute instance for subsequent calls.
  const microCalls: Array<{ name?: string; scope?: string }> = [];
  const microCompute = {
    snapshot: {
      capabilities: { memory: false },
      create: async (_id: string, opts?: { name?: string; scope?: string }) => {
        microCalls.push(opts ?? {});
        if (opts?.scope === 'full') {
          throw new Error("Microsandbox cloud does not support live full-memory snapshots. Use scope: 'disk'.");
        }
        return { id: 'snap-disk' };
      },
    },
  };
  const microSnap = await createBenchmarkSnapshot(microCompute, 'sbx-1', 'disk-1');
  const microSnap2 = await createBenchmarkSnapshot(microCompute, 'sbx-1', 'disk-2');
  assert.equal(microSnap.id, 'snap-disk');
  assert.equal(microSnap2.id, 'snap-disk');
  assert.deepEqual(microCalls, [
    { name: 'disk-1', scope: 'full' },
    { name: 'disk-1' },
    { name: 'disk-2' },
  ]);

  // Providers like Heaven that declare memory:false yet accept scope:'full' stay untouched.
  const heavenCalls: Array<{ name?: string; scope?: string }> = [];
  const heavenSnap = await createBenchmarkSnapshot(
    {
      snapshot: {
        capabilities: { memory: false },
        create: async (_id, opts) => {
          heavenCalls.push(opts ?? {});
          return { id: 'snap-heaven' };
        },
      },
    },
    'sbx-2',
    'heaven-1',
  );
  assert.equal(heavenSnap.id, 'snap-heaven');
  assert.deepEqual(heavenCalls, [{ name: 'heaven-1', scope: 'full' }]);

  // Unrelated errors (timeouts, 5xx) on memory:false providers are never retried.
  let unrelatedCalls = 0;
  await assert.rejects(
    () =>
      createBenchmarkSnapshot(
        {
          snapshot: {
            capabilities: { memory: false },
            create: async () => {
              unrelatedCalls++;
              throw new Error('503 service unavailable');
            },
          },
        },
        'sbx-3',
        'err-1',
      ),
    /503 service unavailable/,
  );
  assert.equal(unrelatedCalls, 1);

  // Memory-capable providers never fall back even if scope:'full' fails.
  let memoryCalls = 0;
  await assert.rejects(
    () =>
      createBenchmarkSnapshot(
        {
          snapshot: {
            capabilities: { memory: true },
            create: async () => {
              memoryCalls++;
              throw new Error('does not support live full-memory snapshots');
            },
          },
        },
        'sbx-4',
        'full-1',
      ),
    /full-memory/,
  );
  assert.equal(memoryCalls, 1);

  console.log('snapshot-source: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
