import assert from 'node:assert/strict';
import { DAYTONA_IDLE_EXPIRY_DISABLED, DAYTONA_IMAGE_NAME, daytonaSoakSandboxOptions } from '../../sandbox/daytona-options.js';
import type { TaskContext } from '@benchsdk/runner';
import type { ProviderConfig } from './types.js';
import { getCiSandboxOptions } from './resource-options.js';
import { PROVIDER_SIZE_OPTIONS } from './sizes.js';
import { config as pauseConfig, task } from './sandbox-pause-resume.bench.js';
import { task as cpuBurstTask } from './sandbox-cpu-burst.bench.js';
import { providers as publicProviders } from '../../sandbox/providers.js';
import { providers as compositeProviders } from '../composite/providers.js';
import { providers as stealthProviders } from './providers.js';
import { providers as reliabilityProviders } from './sandbox-reliability.providers.js';
import { getSandboxOptionsWithResources } from './sizes.js';
import { OCI_PARTICIPANTS, REFERENCE_IMAGE, ociUnsupportedReason, resolveOciParticipants } from './oci-tti.js';
import { getVolumeAdapter } from './volumes-adapters.js';
import { buildRestoreOptions } from '../src/util/snapshot.js';
import { amber, AmberClient, AmberSandbox, amberProviderTestHooks } from '@computesdk/amber';
import { cubicle, CUBICLE_SIZE_SHAPES, cubicleMetadata } from '@computesdk/cubicle';

const lease = 3_600_000;
const base = { timeout: 600_000, hardTtl: 900, templateId: 'custom' };
assert.deepEqual(getCiSandboxOptions('sail', base, lease), { timeout: lease, hardTtl: 900, templateId: 'custom', sizeClass: 'xl' });
assert.equal(base.timeout, 600_000);
assert.equal(getCiSandboxOptions('sail', base, 240_000, 'deadline').timeout, 240_000);
assert.deepEqual(getCiSandboxOptions('sandbox0', { hardTtl: 900 }, lease), { memory: 16384, timeout: lease, ttl: 3600, hardTtl: 3600 });
assert.deepEqual(getCiSandboxOptions('sandbox0', { hardTtl: 900 }, 240_000, 'deadline'), { timeout: 240_000, ttl: 240, hardTtl: 240 });
assert.equal(getCiSandboxOptions('e2b', { timeout: 600_000 }, lease).timeout, lease);
assert.deepEqual(getCiSandboxOptions('beam', {}, lease), { cpu: 8, memory: 16384, dockerEnabled: true, timeout: lease });
assert.deepEqual(getCiSandboxOptions('beam', {}, 240_000, 'deadline'), { timeout: 240_000 });
const mosaic = getCiSandboxOptions('mosaic', {}, lease);
for (const [key, value] of Object.entries(PROVIDER_SIZE_OPTIONS.mosaic.xlarge!)) assert.equal(mosaic[key], value);

// offbox is enrolled across every sandbox registry, maps each market tier to
// the exact ComputeSDK sizeClass, boots the OCI reference image directly, and
// exposes no ComputeSDK volume surface (only per-sandbox disk).
for (const registry of [publicProviders, stealthProviders, reliabilityProviders]) {
  const offbox = registry.find((p) => p.name === 'offbox');
  assert.ok(offbox, 'offbox must be registered');
  assert.deepEqual(offbox!.requiredEnvVars, ['OFFBOX_API_KEY']);
}
for (const registry of [stealthProviders, reliabilityProviders]) {
  const offbox = registry.find((p) => p.name === 'offbox');
  assert.equal(offbox!.supportsCreateNameOption, true);
}
assert.deepEqual(compositeProviders.find((p) => p.name === 'offbox')?.categories, ['sandbox']);
for (const [tier, sizeClass] of [['small', 'sm'], ['medium', 'md'], ['large', 'lg'], ['xlarge', 'xl']] as const) {
  assert.deepEqual(getSandboxOptionsWithResources('offbox', undefined, tier), { sizeClass });
}
assert.deepEqual(getCiSandboxOptions('offbox', {}, lease), { sizeClass: 'xl', timeout: lease });
assert.deepEqual(getCiSandboxOptions('offbox', { timeout: 600_000 }, 240_000, 'deadline'), { timeout: 240_000 });
assert.equal(OCI_PARTICIPANTS.offbox.mechanism, 'image');
assert.deepEqual(OCI_PARTICIPANTS.offbox.resolve({ artifacts: {} }), {
  sandboxOptions: { image: REFERENCE_IMAGE },
  imageRef: REFERENCE_IMAGE,
});
assert.equal(ociUnsupportedReason('offbox', {}), undefined);
assert.equal(getVolumeAdapter('offbox'), undefined);

// Exercise the registered Daytona options: a dependency bump must not leave
// any suite pointing at a v0 snapshot, or let long workloads pause after 5m.
for (const registry of [publicProviders, stealthProviders, reliabilityProviders]) {
  const options = registry.find((p) => p.name === 'daytona')!.sandboxOptions!;
  assert.equal(options.templateId, DAYTONA_IMAGE_NAME);
  assert.equal(options.cpuType, 'zen3');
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
assert.equal('cpuType' in restored, false, 'snapshot restore must not resend cpuType');
assert.ok(sourceOptions.resources, 'restoring must not mutate the source options');
assert.equal(sourceOptions.cpuType, 'zen3', 'restoring must not mutate the source cpuType');
assert.deepEqual(
  buildRestoreOptions({ ...daytonaOptions, metadata: { run: 'snap-v2' } }, 'snap-v2', 'daytona').metadata,
  { run: 'snap-v2' },
  'snapshot restore must keep adapter-consumed metadata',
);
assert.deepEqual(buildRestoreOptions({ resources: { cpu: 2 } }, 'snap-other', 'other'), { resources: { cpu: 2 }, snapshotId: 'snap-other' });

const soakDaytona = daytonaSoakSandboxOptions(daytonaOptions);
assert.equal(soakDaytona.cpuType, 'zen3');
assert.equal(soakDaytona.lifecyclePolicy.idleExpirySeconds, DAYTONA_IDLE_EXPIRY_DISABLED);
assert.equal('onIdleTimeout' in soakDaytona.lifecyclePolicy, false);
assert.equal(soakDaytona.lifecyclePolicy.onTimeout, 'delete');
assert.equal(daytonaOptions.lifecyclePolicy.idleExpirySeconds, 900, 'soak options must not mutate the shared defaults');

const oci = OCI_PARTICIPANTS.daytona.resolve({ artifacts: {} })!;
assert.equal(oci.sandboxOptions.image, REFERENCE_IMAGE);
assert.equal(oci.imageRef, REFERENCE_IMAGE);
assert.equal(oci.sandboxOptions.cpuType, 'zen3');
assert.equal(oci.sandboxOptions.timeout, lease);
assert.equal(oci.sandboxOptions.lifecyclePolicy.idleExpirySeconds, 900);
assert.equal('templateId' in oci.sandboxOptions, false);
assert.equal('resources' in oci.sandboxOptions, false);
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
assert.deepEqual(burstOptions!.resources, { cpu: 0.5, memory: 2, disk: 20 });
assert.equal(burstOptions!.templateId, DAYTONA_IMAGE_NAME);
assert.equal('image' in burstOptions!, false);

async function pauseFixture(snapshotWorkdir?: string, capabilityPath?: string, mode: 'shared' | 'modal' = 'shared') {
  const files = new Map<string, string>();
  const directories: string[] = [];
  const calls: string[] = [];
  let created: unknown;
  let destroyed = 0;
  let paused = false;
  const native = {
    experimentalPause: async () => { calls.push('pause'); paused = true; },
    experimentalResume: async () => { calls.push('resume'); paused = false; },
  };
  const variant = mode === 'modal'
    ? {
      name: 'modal',
      sandboxId: 'sx-modal-fixture',
      lifecycle: { getInstance: () => ({ instance: native }) },
      sandboxOptions: pauseConfig.participants.find((p) => p.name === 'modal')!.sandboxOptions,
      snapshot: {},
      expectedCreated: { experimentalPersistent: true },
      expectedPauseVia: 'native.experimentalPause',
    }
    : {
      name: 'setup-fixture',
      sandboxId: 'setup-fixture-id',
      lifecycle: {
        pause: async () => { calls.push('pause'); paused = true; },
        resume: async () => { calls.push('resume'); paused = false; },
      },
      sandboxOptions: { image: 'base' },
      snapshot: { snapshot: { capabilities: { path: capabilityPath, createOptions: { snapshotVolume: true } } } },
      expectedCreated: { image: 'base', snapshotVolume: true },
      expectedPauseVia: 'shared.pause',
    };
  const sandbox = {
    sandboxId: variant.sandboxId,
    ...variant.lifecycle,
    filesystem: {
      mkdir: async (dir: string) => { directories.push(dir); },
      writeFile: async (file: string, content: string) => { files.set(file, content); },
      readFile: async (file: string) => files.get(file) ?? '',
      exists: async (file: string) => files.has(file),
    },
    runCommand: async (command: string) => {
      if (paused) throw new Error('command ran while paused');
      return { stdout: command === 'pwd' ? '/root\n' : '', stderr: '', exitCode: 0 };
    },
    getInfo: async () => ({ status: paused ? 'paused' : 'running' }),
    destroy: async () => { destroyed++; calls.push('destroy'); },
  };
  const compute = {
    sandbox: { create: async (options: unknown) => { created = options; return sandbox; } },
    ...variant.snapshot,
  };
  const ctx: TaskContext<ProviderConfig> = {
    participant: {
      name: variant.name,
      requiredEnvVars: [],
      snapshotWorkdir,
      sandboxOptions: variant.sandboxOptions,
      createCompute: () => compute,
    },
    taskIndex: 0,
    step: (async (_name: string, fn: () => unknown) => fn()) as TaskContext<ProviderConfig>['step'],
    measure: () => {},
    log: () => {},
  };
  const result = await task(ctx);
  assert.equal(result?.data?.verifyPassed, true);
  assert.equal(destroyed, 1);
  assert.deepEqual(created, variant.expectedCreated);
  assert.equal(result?.data?.pauseVia, variant.expectedPauseVia);
  assert.equal(result?.data?.sameBox, true);
  assert.deepEqual(calls, ['pause', 'resume', 'destroy']);
  assert.ok(directories[0].startsWith(`${capabilityPath ?? snapshotWorkdir ?? '/root'}/bench-pause-resume-`));
}

await pauseFixture('/workspace');
await pauseFixture('/ignored', '/volume');
await pauseFixture();
await pauseFixture(undefined, undefined, 'modal');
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

// Tuist: required account token + account handle, Linux md/lg/xl ladder (no
// 1 vCPU tier, so market small is unsupported), and xl-only macOS VMs.
for (const registry of [publicProviders, stealthProviders, reliabilityProviders]) {
  const tuistProvider = registry.find((p) => p.name === 'tuist');
  assert.ok(tuistProvider, 'tuist must be registered');
  assert.deepEqual(tuistProvider.requiredEnvVars, ['TUIST_TOKEN', 'TUIST_ACCOUNT_HANDLE']);
}
assert.deepEqual(compositeProviders.find((p) => p.name === 'tuist')?.categories, ['sandbox']);
assert.equal(PROVIDER_SIZE_OPTIONS.tuist.small, null);
assert.deepEqual(PROVIDER_SIZE_OPTIONS.tuist.medium, { sizeClass: 'md' });
assert.deepEqual(PROVIDER_SIZE_OPTIONS.tuist.large, { sizeClass: 'lg' });
assert.deepEqual(PROVIDER_SIZE_OPTIONS.tuist.xlarge, { sizeClass: 'xl' });
assert.equal(getSandboxOptionsWithResources('tuist', { templateId: 'base' }, 'small'), undefined);
assert.deepEqual(getSandboxOptionsWithResources('tuist', { templateId: 'base' }, 'medium'), { templateId: 'base', sizeClass: 'md' });
assert.deepEqual(getSandboxOptionsWithResources('tuist', { templateId: 'base' }, 'large'), { templateId: 'base', sizeClass: 'lg' });
assert.deepEqual(getSandboxOptionsWithResources('tuist', { templateId: 'base' }, 'xlarge'), { templateId: 'base', sizeClass: 'xl' });
assert.deepEqual(getCiSandboxOptions('tuist', { templateId: 'base' }, lease), { templateId: 'base', sizeClass: 'xl', timeout: lease });
assert.deepEqual(getCiSandboxOptions('tuist', { templateId: 'base' }, 240_000, 'deadline'), { templateId: 'base', timeout: 240_000 });
// Tuist creates from a Tuist template name (templateId), not an arbitrary OCI
// ref, so OCI TTI records an explicit unsupported reason and keeps the leg.
assert.equal(OCI_PARTICIPANTS.tuist, undefined);
assert.match(ociUnsupportedReason('tuist', {})!, /^unsupported: tuist /);
const tuistOci = resolveOciParticipants(stealthProviders, {}).find((p) => p.name === 'tuist')!;
assert.deepEqual(tuistOci.requiredEnvVars, ['TUIST_TOKEN', 'TUIST_ACCOUNT_HANDLE']);
assert.equal('sandboxOptions' in tuistOci, false);
// Cubicle: QEMU/KVM microVMs with curated base images. Its config takes
// CUBICLE_API_KEY plus optional CUBICLE_API_URL; the README size ladder is
// md/lg/xl/2xl (2/4, 4/8, 8/16, 16/32 vCPU/GiB) and there is no 1-vCPU size.
for (const registry of [publicProviders, stealthProviders, reliabilityProviders]) {
  const cubicleProvider = registry.find((p) => p.name === 'cubicle')!;
  assert.ok(cubicleProvider, 'cubicle must be registered');
  assert.deepEqual(cubicleProvider.requiredEnvVars, ['CUBICLE_API_KEY']);
  assert.equal(cubicleProvider.sandboxOptions, undefined);
  assert.equal(cubicleProvider.manualOnly, undefined);
}
for (const registry of [stealthProviders, reliabilityProviders]) {
  assert.equal(registry.find((p) => p.name === 'cubicle')!.supportsCreateNameOption, true);
}
assert.deepEqual(PROVIDER_SIZE_OPTIONS.cubicle, {
  small: null,
  medium: { sizeClass: 'md' },
  large: { sizeClass: 'lg' },
  xlarge: { sizeClass: 'xl' },
});
assert.equal(getSandboxOptionsWithResources('cubicle', {}, 'small'), undefined);
assert.deepEqual(getSandboxOptionsWithResources('cubicle', { baseImage: 'ubuntu-ci' }, 'medium'), {
  baseImage: 'ubuntu-ci',
  sizeClass: 'md',
});
assert.deepEqual(getSandboxOptionsWithResources('cubicle', {}, 'xlarge'), { sizeClass: 'xl' });
assert.deepEqual(getCiSandboxOptions('cubicle', {}, lease), { sizeClass: 'xl', timeout: lease });
assert.deepEqual(CUBICLE_SIZE_SHAPES, {
  md: { size: 'small', vcpus: 2, memoryMiB: 4096, diskMiB: 40_960 },
  lg: { size: 'default', vcpus: 4, memoryMiB: 8192, diskMiB: 40_960 },
  xl: { size: 'large', vcpus: 8, memoryMiB: 16_384, diskMiB: 81_920 },
  '2xl': { size: 'xlarge', vcpus: 16, memoryMiB: 32_768, diskMiB: 163_840 },
});
assert.equal(cubicleMetadata().sandbox.pause?.memory, true);
assert.equal(cubicleMetadata().sandbox.lifetime?.unbounded, true);
assert.equal(cubicleMetadata().sandbox.commandLimit?.maxMs, 604_800_000);
const cubicleCompute = cubicle({ apiKey: 'fixture' });
assert.deepEqual(cubicleCompute.sandbox.pause, { memory: true });
assert.deepEqual(cubicleCompute.snapshot?.capabilities, { scope: 'rootfs', memory: true, destroysSource: false });
// No arbitrary OCI image boot (curated base images only) and no volume surface.
assert.equal(OCI_PARTICIPANTS.cubicle, undefined);
assert.match(ociUnsupportedReason('cubicle', { artifacts: {} }) ?? '', /curated base images/);
assert.equal(getVolumeAdapter('cubicle'), undefined);

console.log('shared benchmark setup tests passed');
