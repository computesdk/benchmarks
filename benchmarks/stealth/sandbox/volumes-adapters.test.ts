import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { getVolumeAdapter, MOUNT_PATH } from './volumes-adapters.js';
import {
  ensureSuperserveVolumeTemplate,
  SUPERSERVE_VOLUME_TEMPLATE_NAME,
  superserveVolumeTemplateId,
  superserveVolumeTemplateSpec,
} from './superserve-volume-template.js';

test('Superserve mounts the same bounded volume on replacement guests', async (t) => {
  const previous = process.env.SUPERSERVE_VOLUME_TEMPLATE_ID;
  delete process.env.SUPERSERVE_VOLUME_TEMPLATE_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.SUPERSERVE_VOLUME_TEMPLATE_ID;
    else process.env.SUPERSERVE_VOLUME_TEMPLATE_ID = previous;
  });
  const creates: unknown[] = [];
  const attachments: unknown[] = [];
  const volumeCreates: unknown[] = [];
  const deleted: unknown[] = [];
  const compute = {
    volume: {
      create: async (options: unknown) => {
        volumeCreates.push(options);
        return { id: 'volume-id', name: 'fixture-volume' };
      },
      delete: async (id: string) => { deleted.push(id); },
    },
    sandbox: {
      create: async (options: unknown) => {
        creates.push(options);
        return { attachVolume: async (...args: unknown[]) => { attachments.push(args); } };
      },
    },
  };
  const adapter = getVolumeAdapter('superserve');
  assert.ok(adapter);
  const volume = await adapter.createVolume('fixture-volume', MOUNT_PATH, compute);
  const original = { templateId: 'node-22-docker', timeout: 600_000 };
  const args = { compute, sandboxOptions: original, volume, mountPath: MOUNT_PATH };
  const first = await adapter.createMounted(args);
  const replacement = await adapter.createMounted(args);
  assert.notEqual(first.sandbox, replacement.sandbox);
  assert.deepEqual(volumeCreates, [{ name: 'fixture-volume', sizeBytes: 1024 * 1024 * 1024 }]);
  assert.deepEqual(creates, [
    { templateId: SUPERSERVE_VOLUME_TEMPLATE_NAME, timeout: 600_000 },
    { templateId: SUPERSERVE_VOLUME_TEMPLATE_NAME, timeout: 600_000 },
  ]);
  assert.deepEqual(original, { templateId: 'node-22-docker', timeout: 600_000 });
  assert.deepEqual(attachments, [[volume, MOUNT_PATH], [volume, MOUNT_PATH]]);
  await adapter.destroyVolume(volume, compute);
  assert.deepEqual(deleted, ['volume-id']);
});

test('Amber mounts a block volume at create, with the handle the SDK returned', async () => {
  const volumeCreates: unknown[] = [];
  const creates: unknown[] = [];
  const deleted: unknown[] = [];
  const compute = {
    volume: {
      create: async (options: unknown) => {
        volumeCreates.push(options);
        return { id: 'vol_aaaaaaaaaaaaaaaa', name: 'fixture-volume', native: { size_gib: 4 } };
      },
      delete: async (id: string) => { deleted.push(id); },
    },
    sandbox: {
      create: async (options: unknown) => {
        creates.push(options);
        return { attachVolume: async () => { throw new Error('Amber mounts at create, never at runtime'); } };
      },
    },
  };
  const adapter = getVolumeAdapter('amber');
  assert.ok(adapter);
  assert.equal(adapter.storageClass, 'block');
  assert.equal(adapter.mountStyle, 'create');
  // No size: the SDK makes the volume 4 GiB, room for the bench's 256 MiB file and its small files.
  const volume = await adapter.createVolume('fixture-volume', MOUNT_PATH, compute);
  assert.deepEqual(volumeCreates, [{ name: 'fixture-volume' }]);
  const options = { timeout: 600_000 };
  const first = await adapter.createMounted({ compute, sandboxOptions: options, volume, mountPath: MOUNT_PATH });
  const reattached = await adapter.createMounted({ compute, sandboxOptions: options, volume, mountPath: MOUNT_PATH });
  assert.notEqual(first.sandbox, reattached.sandbox);
  assert.equal(first.mountMs, 0);
  const mount = { volume: { id: 'vol_aaaaaaaaaaaaaaaa', name: 'fixture-volume', native: { size_gib: 4 } }, mountPath: MOUNT_PATH };
  assert.deepEqual(creates, [{ timeout: 600_000, volumes: [mount] }, { timeout: 600_000, volumes: [mount] }]);
  assert.deepEqual(options, { timeout: 600_000 });
  await adapter.destroyVolume(volume, compute);
  assert.deepEqual(deleted, ['vol_aaaaaaaaaaaaaaaa']);
});

test('a selected prepared template UUID is used only for Superserve volume guests', async (t) => {
  const id = '00000000-0000-4000-8000-000000000001';
  const previous = process.env.SUPERSERVE_VOLUME_TEMPLATE_ID;
  process.env.SUPERSERVE_VOLUME_TEMPLATE_ID = id;
  t.after(() => {
    if (previous === undefined) delete process.env.SUPERSERVE_VOLUME_TEMPLATE_ID;
    else process.env.SUPERSERVE_VOLUME_TEMPLATE_ID = previous;
  });
  let options: unknown;
  const compute = { sandbox: { create: async (value: unknown) => { options = value; return { attachVolume: async () => {} }; } } };
  await getVolumeAdapter('superserve')!.createMounted({ compute, volume: { id: 'volume-id', name: 'fixture-volume' }, mountPath: MOUNT_PATH });
  assert.deepEqual(options, { templateId: id });
  await getVolumeAdapter('novita')!.createMounted({ compute, sandboxOptions: { templateId: 'other-template' }, volume: { id: 'other-volume', name: 'other' }, mountPath: MOUNT_PATH });
  assert.deepEqual(options, { templateId: 'other-template' });
  process.env.SUPERSERVE_VOLUME_TEMPLATE_ID = 'not-a-uuid';
  assert.throws(superserveVolumeTemplateId, /must be a template UUID/);
});

test('Superserve destroys a newly created guest when runtime attachment fails', async () => {
  const failure = new Error('attachment denied');
  let destroyed = 0;
  const compute = {
    sandbox: {
      create: async () => ({
        attachVolume: async () => { throw failure; },
        destroy: async () => { destroyed++; },
      }),
    },
  };
  await assert.rejects(
    () => getVolumeAdapter('superserve')!.createMounted({ compute, volume: { id: 'volume-id', name: 'fixture-volume' }, mountPath: MOUNT_PATH }),
    (error) => error === failure,
  );
  assert.equal(destroyed, 1);
});

test('Superserve volume deletion failures remain failures', async () => {
  const failure = new Error('volume remains attached');
  await assert.rejects(
    () => getVolumeAdapter('superserve')!.destroyVolume(
      { id: 'volume-id', name: 'fixture-volume' },
      { volume: { delete: async () => { throw failure; } } },
    ),
    (error) => error === failure,
  );
});

function templateFixture(status = 'ready', createError?: Error) {
  const actions: unknown[] = [];
  const template = {
    id: 'template-id',
    getInfo: async () => { actions.push('info'); return { status }; },
    rebuild: async () => { actions.push('rebuild'); },
    waitUntilReady: async () => { actions.push('wait'); },
  };
  const api = {
    create: async (options: unknown) => {
      actions.push(['create', options]);
      if (createError) throw createError;
      return template;
    },
    list: async (options: unknown) => {
      actions.push(['list', options]);
      return [{ id: 'wrong-id', name: SUPERSERVE_VOLUME_TEMPLATE_NAME + '-other' }, { id: template.id, name: SUPERSERVE_VOLUME_TEMPLATE_NAME }];
    },
    connect: async (id: string, options: unknown) => { actions.push(['connect', id, options]); return template; },
  };
  return { api, actions };
}

test('new volume templates finish building before setup succeeds', async () => {
  const { api, actions } = templateFixture();
  assert.equal(await ensureSuperserveVolumeTemplate('fixture-key', api), 'template-id');
  assert.deepEqual(actions, [['create', { apiKey: 'fixture-key', ...superserveVolumeTemplateSpec() }], 'wait']);
  const step = superserveVolumeTemplateSpec().steps?.find((candidate) => 'run' in candidate);
  assert.ok(step && 'run' in step);
  execFileSync('bash', ['-n'], { input: step.run });
});

test('a ready name collision resolves the exact template UUID and reuses it', async () => {
  const { api, actions } = templateFixture('ready', new Error('HTTP 409: name already exists'));
  assert.equal(await ensureSuperserveVolumeTemplate('fixture-key', api), 'template-id');
  assert.deepEqual(actions.slice(1), [
    ['list', { apiKey: 'fixture-key', namePrefix: SUPERSERVE_VOLUME_TEMPLATE_NAME }],
    ['connect', 'template-id', { apiKey: 'fixture-key' }],
    'info',
  ]);
});

test('a failed existing template waits for the replacement build after reconnecting', async () => {
  let latestBuildId = 'failed-build';
  const waitedBuilds: string[] = [];
  const api = {
    create: async () => { throw new Error('HTTP 409: name already exists'); },
    list: async () => [{ id: 'template-id', name: SUPERSERVE_VOLUME_TEMPLATE_NAME }],
    connect: async (id: string, options: { apiKey: string }) => {
      assert.equal(id, 'template-id');
      assert.deepEqual(options, { apiKey: 'fixture-key' });
      const cachedBuildId = latestBuildId;
      return {
        id,
        getInfo: async () => ({ status: cachedBuildId === 'failed-build' ? 'failed' : 'building' }),
        rebuild: async () => { latestBuildId = 'replacement-build'; },
        waitUntilReady: async () => {
          waitedBuilds.push(cachedBuildId);
          if (cachedBuildId === 'failed-build') throw new Error('Template build failed: failed-build');
        },
      };
    },
  };
  assert.equal(await ensureSuperserveVolumeTemplate('fixture-key', api), 'template-id');
  assert.equal(latestBuildId, 'replacement-build');
  assert.deepEqual(waitedBuilds, ['replacement-build']);
});

test('an in-progress existing template is awaited without starting another build', async () => {
  const { api, actions } = templateFixture('building', new Error('HTTP 409: name already exists'));
  await ensureSuperserveVolumeTemplate('fixture-key', api);
  assert.deepEqual(actions.slice(-2), ['info', 'wait']);
});

test('unrelated create errors and missing conflicting templates stop setup', async () => {
  const failure = new Error('authentication failed');
  const first = templateFixture('ready', failure);
  await assert.rejects(() => ensureSuperserveVolumeTemplate('fixture-key', first.api), (error) => error === failure);
  assert.equal(first.actions.length, 1);
  const second = templateFixture('ready', new Error('HTTP 409'));
  second.api.list = async () => [];
  await assert.rejects(() => ensureSuperserveVolumeTemplate('fixture-key', second.api), /no matching template/);
});

test('a missing API key stops setup before any API request', async () => {
  const { api, actions } = templateFixture();
  await assert.rejects(() => ensureSuperserveVolumeTemplate('', api), /SUPERSERVE_API_KEY/);
  assert.equal(actions.length, 0);
});

test('a supplied template UUID is checked without creating or rebuilding it', async () => {
  const { api, actions } = templateFixture();
  const id = '00000000-0000-4000-8000-000000000001';
  await ensureSuperserveVolumeTemplate('fixture-key', api, id);
  assert.deepEqual(actions, [['connect', id, { apiKey: 'fixture-key' }], 'wait']);
});

// Timeout failures: provider create resolves after the task's finally, or
// create succeeds but runtime attach never resolves and hides the live guest.
test('volume benchmark drains a sandbox created after its step timed out', async () => {
  const bench = await import('./volumes.bench.js');
  let destroyed = 0;
  const compute = {
    volume: { create: async () => ({ id: 'late-volume', name: 'late-volume' }), delete: async () => {} },
    sandbox: { create: async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return { destroy: async () => { destroyed++; } };
    } },
  };
  await assert.rejects(Promise.resolve(bench.task({
    participant: { name: 'e2b', requiredEnvVars: [], timeout: 5, destroyTimeoutMs: 10, createCompute: () => compute },
    taskIndex: 0, step: async (_name: string, fn: () => unknown) => fn(), measure: () => {}, log: () => {},
  } as any)), /Sandbox create\+mount timeout/);
  await (bench as any).beforeExit();
  assert.equal(destroyed, 1);
});

test('runtime attach exposes its sandbox before awaiting the mount', async () => {
  const sandbox = { attachVolume: () => new Promise(() => {}), destroy: async () => {} };
  let owned: unknown;
  const args = { compute: { sandbox: { create: async () => sandbox } },
    volume: { id: 'v', name: 'v' }, mountPath: MOUNT_PATH,
    onCreated: (value: unknown) => { owned = value; } };
  void getVolumeAdapter('superserve')!.createMounted(args);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(owned, sandbox);
});

test('runtime attach leaves cleanup with the caller after ownership transfers', async () => {
  let owned: unknown;
  let destroyed = 0;
  const sandbox = {
    attachVolume: async () => { throw new Error('mount refused'); },
    destroy: async () => { destroyed++; },
  };
  const args = { compute: { sandbox: { create: async () => sandbox } },
    volume: { id: 'v', name: 'v' }, mountPath: MOUNT_PATH,
    onCreated: (value: unknown) => { owned = value; } };
  await assert.rejects(getVolumeAdapter('superserve')!.createMounted(args), /mount refused/);
  assert.equal(owned, sandbox);
  assert.equal(destroyed, 0, 'the caller owns the single cleanup attempt');
});

test('late runtime attach rejection waits for the transferred guest cleanup', async () => {
  const bench = await import('./volumes.bench.js');
  let destroyed = 0;
  const compute = {
    volume: { create: async () => ({ id: 'v', name: 'v' }), delete: async () => {} },
    sandbox: { create: async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return {
        attachVolume: async () => { throw new Error('late mount rejected'); },
        destroy: async () => { await new Promise(resolve => setTimeout(resolve, 20)); destroyed++; },
      };
    } },
  };
  await assert.rejects(Promise.resolve(bench.task({
    participant: { name: 'superserve', requiredEnvVars: [], timeout: 5, destroyTimeoutMs: 100, createCompute: () => compute },
    taskIndex: 0, step: async (_name: string, fn: () => unknown) => fn(), measure: () => {}, log: () => {},
  } as any)), /Sandbox create\+mount timeout/);
  await bench.beforeExit();
  assert.equal(destroyed, 1, 'exit cannot outrun cleanup when the pending mount rejects');
});
