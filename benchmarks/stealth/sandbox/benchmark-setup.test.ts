import assert from 'node:assert/strict';
import { DAYTONA_IMAGE_NAME } from '../../sandbox/daytona-options.js';
import type { TaskContext } from '@benchsdk/runner';
import type { ProviderConfig } from './types.js';
import { getCiSandboxOptions } from './resource-options.js';
import { PROVIDER_SIZE_OPTIONS } from './sizes.js';
import { task } from './sandbox-pause-resume.bench.js';
import { task as cpuBurstTask } from './sandbox-cpu-burst.bench.js';
import { providers as publicProviders } from '../../sandbox/providers.js';
import { providers as stealthProviders } from './providers.js';
import { providers as reliabilityProviders } from './sandbox-reliability.providers.js';
import { getSandboxOptionsWithResources } from './sizes.js';
import { OCI_PARTICIPANTS, REFERENCE_IMAGE, ociUnsupportedReason, resolveOciParticipants } from './oci-tti.js';
import { buildRestoreOptions } from '../src/util/snapshot.js';
import { amber, AmberClient, AmberSandbox, amberProviderTestHooks } from '@computesdk/amber';

const lease = 3_600_000;
const base = { timeout: 600_000, hardTtl: 900, templateId: 'custom' };
assert.deepEqual(getCiSandboxOptions('sail', base, lease), { timeout: lease, hardTtl: 900, templateId: 'custom', sizeClass: 'xl' });
assert.equal(base.timeout, 600_000);
assert.equal(getCiSandboxOptions('sail', base, 240_000, 'deadline').timeout, 240_000);
assert.deepEqual(getCiSandboxOptions('sandbox0', { hardTtl: 900 }, lease), { memory: 16384, timeout: lease, ttl: 3600, hardTtl: 3600 });
assert.deepEqual(getCiSandboxOptions('sandbox0', { hardTtl: 900 }, 240_000, 'deadline'), { timeout: 240_000, ttl: 240, hardTtl: 240 });
assert.equal(getCiSandboxOptions('e2b', { timeout: 600_000 }, lease).timeout, lease);
const mosaic = getCiSandboxOptions('mosaic', {}, lease);
for (const [key, value] of Object.entries(PROVIDER_SIZE_OPTIONS.mosaic.xlarge!)) assert.equal(mosaic[key], value);

// Exercise the registered Daytona options: a dependency bump must not leave
// any suite pointing at a v0 snapshot, or let long workloads pause after 5m.
for (const registry of [publicProviders, stealthProviders, reliabilityProviders]) {
  const options = registry.find((p) => p.name === 'daytona')!.sandboxOptions!;
  assert.equal(options.templateId, DAYTONA_IMAGE_NAME);
  assert.equal('image' in options, false);
  assert.deepEqual(options.resources, { cpu: 4, cpuMax: 4, memory: 16, memoryMax: 16, disk: 20, diskMax: 20 });
  for (const key of ['snapshotId', 'autoStopInterval', 'autoDeleteInterval', 'autoArchiveInterval']) {
    assert.equal(key in options, false, `Daytona must not inherit v0 ${key}`);
  }
  assert.equal(options.timeout, lease);
  const deadline = getCiSandboxOptions('daytona', options, 240_000, 'deadline');
  assert.equal(deadline.timeout, 240_000);
  assert.equal(deadline.lifecyclePolicy.onTimeout, 'delete');
  for (const [tier, cpu, memory] of [['small', 1, 2], ['medium', 2, 4], ['large', 4, 8], ['xlarge', 8, 16]] as const) {
    const sized = getSandboxOptionsWithResources('daytona', options, tier);
    assert.ok(sized);
    assert.deepEqual(sized.resources, { cpu: cpu / 2, cpuMax: cpu / 2, memory, memoryMax: memory, disk: 20, diskMax: 20 });
    assert.equal(sized.templateId, DAYTONA_IMAGE_NAME);
    assert.equal('image' in sized, false);
  }
}

const daytonaOptions = stealthProviders.find((p) => p.name === 'daytona')!.sandboxOptions!;
const sourceOptions: Record<string, any> = { ...daytonaOptions, envs: { TOKEN: 'captured' }, env: { NATIVE: 'captured' }, volumes: [], persistent: true };
const restored = buildRestoreOptions(sourceOptions, 'snap-v2', 'daytona');
assert.deepEqual(restored, { timeout: lease, lifecyclePolicy: daytonaOptions.lifecyclePolicy, snapshotId: 'snap-v2' });
assert.ok(sourceOptions.resources, 'restoring must not mutate the source options');
assert.deepEqual(buildRestoreOptions({ resources: { cpu: 2 } }, 'snap-other', 'other'), { resources: { cpu: 2 }, snapshotId: 'snap-other' });

const oci = OCI_PARTICIPANTS.daytona.resolve({ artifacts: {} })!;
assert.equal(oci.sandboxOptions.image, REFERENCE_IMAGE);
assert.equal(oci.imageRef, REFERENCE_IMAGE);
assert.equal('autoStopInterval' in oci.sandboxOptions, false);

let burstOptions: Record<string, any> | undefined;
const burstContext: TaskContext<ProviderConfig> = {
  participant: {
    name: 'daytona', requiredEnvVars: [], sandboxOptions: daytonaOptions,
    createCompute: () => ({ sandbox: { create: async (options: Record<string, any>) => {
      burstOptions = options;
      throw new Error('daytona create fixture');
    } } }),
  },
  taskIndex: 0,
  step: (async (_name: string, fn: () => unknown) => fn()) as TaskContext<ProviderConfig>['step'],
  measure: () => {}, log: () => {},
};
await assert.rejects(Promise.resolve(cpuBurstTask(burstContext)), /daytona create fixture/);
assert.deepEqual(burstOptions!.resources, { cpu: 0.5, cpuMax: 0.5, memory: 2, memoryMax: 2, disk: 20, diskMax: 20 });
assert.equal(burstOptions!.templateId, DAYTONA_IMAGE_NAME);
assert.equal('image' in burstOptions!, false);

async function pauseFixture(snapshotWorkdir?: string, capabilityPath?: string) {
  const files = new Map<string, string>();
  const directories: string[] = [];
  let created: unknown;
  let destroyed = 0;
  let paused = false;
  const sandbox = {
    sandboxId: 'setup-fixture-id',
    filesystem: {
      mkdir: async (dir: string) => { directories.push(dir); },
      writeFile: async (file: string, content: string) => { files.set(file, content); },
      readFile: async (file: string) => files.get(file) ?? '',
      exists: async (file: string) => files.has(file),
    },
    runCommand: async (command: string) => ({ stdout: command === 'pwd' ? '/root\n' : '', stderr: '', exitCode: 0 }),
    pause: async () => { paused = true; },
    resume: async () => { paused = false; },
    getInfo: async () => ({ status: paused ? 'paused' : 'running' }),
    destroy: async () => { destroyed++; },
  };
  const compute = {
    sandbox: { create: async (options: unknown) => { created = options; return sandbox; } },
    snapshot: { capabilities: { path: capabilityPath, createOptions: { snapshotVolume: true } } },
  };
  const ctx: TaskContext<ProviderConfig> = {
    participant: { name: 'setup-fixture', requiredEnvVars: [], snapshotWorkdir, sandboxOptions: { image: 'base' }, createCompute: () => compute },
    taskIndex: 0,
    step: (async (_name: string, fn: () => unknown) => fn()) as TaskContext<ProviderConfig>['step'],
    measure: () => {},
    log: () => {},
  };
  const result = await task(ctx);
  assert.equal(result?.data?.verifyPassed, true);
  assert.equal(destroyed, 1);
  assert.deepEqual(created, { image: 'base', snapshotVolume: true });
  assert.ok(directories[0].startsWith(`${capabilityPath ?? snapshotWorkdir ?? '/root'}/bench-pause-resume-`));
}

await pauseFixture('/workspace');
await pauseFixture('/ignored', '/volume');
await pauseFixture();

for (const registry of [stealthProviders, reliabilityProviders]) {
  const amberProvider = registry.find((p) => p.name === 'amber')!;
  assert.equal(amberProvider.supportsCreateNameOption, true);
  assert.equal(amberProvider.snapshotWorkdir, undefined);
}
assert.equal(
  amberProviderTestHooks.amberCreateOptions({ network: 'public' }, { name: 'tti1k-run-i0' }).name,
  'tti1k-run-i0',
);
const wrappedAmber = (amber({ apiKey: 'ak_test', network: 'public' }).sandbox as any).wrap({
  instance: new AmberSandbox(
    new AmberClient({ apiKey: 'ak_test' }, { siteRequest: async () => ({}) }),
    { id: 'box_aaaaaaaaaaaaaaaa', name: 'tti1k-run-i0', state: 'running' },
  ),
  instanceId: 'box_aaaaaaaaaaaaaaaa',
});
assert.equal(wrappedAmber?.instance?.name ?? wrappedAmber?.instance?.data?.name ?? wrappedAmber?.name, 'tti1k-run-i0');

// Amber boots the OCI reference from its prebuilt `ubuntu-24-04` template:
// no artifact to materialize, and the leg still needs AMBER_API_KEY to run.
assert.equal(OCI_PARTICIPANTS.amber.mechanism, 'template');
assert.deepEqual(OCI_PARTICIPANTS.amber.resolve({ artifacts: {} }), {
  sandboxOptions: { templateId: 'ubuntu-24-04' },
  imageRef: 'ubuntu-24-04',
});
assert.equal(ociUnsupportedReason('amber', {}), undefined);
const amberOci = resolveOciParticipants(stealthProviders, {}).find((p) => p.name === 'amber')!;
assert.deepEqual(amberOci.requiredEnvVars, ['AMBER_API_KEY']);
assert.equal(amberProviderTestHooks.amberCreateOptions({ network: 'public' }, amberOci.sandboxOptions).template, 'ubuntu-24-04');
// @computesdk/amber 1.0.4 checks templateId before it reaches Amber: a
// registry-style ref is refused, and a blank one falls back to the default box.
assert.throws(
  () => amberProviderTestHooks.amberCreateOptions({ network: 'public' }, { templateId: 'ubuntu:24.04' }),
  /Amber template must match/,
);
assert.equal(amberProviderTestHooks.amberCreateOptions({ network: 'public' }, { templateId: '  ' }).template, undefined);

for (const registry of [publicProviders, stealthProviders, reliabilityProviders]) {
  const vercelOptions = registry.find((p) => p.name === 'vercel')!.sandboxOptions!;
  assert.deepEqual(vercelOptions, { persistent: false, architecture: 'arm64' });
}
const vercelSourceOptions = stealthProviders.find((p) => p.name === 'vercel')!.sandboxOptions!;
assert.deepEqual(buildRestoreOptions(vercelSourceOptions, 'snap-arm64', 'vercel'), {
  persistent: false,
  snapshotId: 'snap-arm64',
});
const vercelOci = OCI_PARTICIPANTS.vercel.resolve({
  artifacts: { vercel: { ref: 'vcr.vercel.com/computesdk/computesdk-vercel-test/oci-tti-ubuntu-2404:latest' } },
})!;
assert.deepEqual(vercelOci.sandboxOptions, {
  image: 'vcr.vercel.com/computesdk/computesdk-vercel-test/oci-tti-ubuntu-2404:latest',
  persistent: false,
});

console.log('shared benchmark setup tests passed');
