/**
 * Standardized large resource sizing for sandbox benchmarks (8 vCPU / 16 GiB
 * RAM) — at or above the Actions product's CI floor (4 vCPU / 8 GiB / 16 GiB).
 * Shared by dax.bench.ts and ci-capabilities.bench.ts.
 *
 * Each provider uses different parameter names and units, so we map per-provider.
 * Providers not listed here don't support CPU/memory configuration at sandbox
 * creation time (or size via their providers.ts sandboxOptions / factory).
 * Note: E2B sets CPU/memory at template build time, not at sandbox creation.
 * Note: lightning is sized via LIGHTNING_INSTANCE_TYPE=cpu-8 (8 vCPU / 16 GiB), applied on
 * the provider factory in providers.ts — the SDK ignores an instanceType passed to create().
 */
import { VMTier } from '@codesandbox/sdk';
import { PROVIDER_SIZE_OPTIONS } from './sizes.js';

/** Superserve CI template id (built by benchmarks/stealth/scripts/build-superserve-ci-template.ts):
 *  node:22, 8 vCPU / 16 GiB / 32 GiB disk — fresh kernel and enough disk for
 *  the CI free-space floor. Passed as the raw UUID per Superserve's request. */
const SUPERSERVE_CI_TEMPLATE_ID = '96d65ab3-926a-45f5-9060-2fd3632d364c';

/** Create options for providers that run Docker only in sandboxes that ask for it. */
export const DOCKER_OPTIONS: Record<string, Record<string, any>> = {
  // Boots node:24 with Docker installed and grants what dockerd needs.
  beam: { dockerEnabled: true },
};

export const LARGE_RESOURCE_OPTIONS: Record<string, Record<string, any>> = {
  runtime:      { vcpus: 8, memMiB: 16384 },
  'run-cloud': { cpu: 8, memory: 16384 },
  // archil maps vcpus -> vcpuCount, memoryMiB -> memSizeMiB on the VM create
  // (persistent mode only; ignored on the shared-disk exec path).
  archil:       { vcpus: 8, memoryMiB: 16384 },
  arker:        { templateId: 'ubuntu-full-8' },           // 8 vCPU / 16 GiB golden
  modal:        { ...PROVIDER_SIZE_OPTIONS.modal.xlarge },  // 8 vCPU / 16 GiB, reserved
  luxor:        { cpuCores: 8, memoryMb: 16384, diskSizeGb: 20 }, // default disk cannot hold the OpenCode install
  tensorlake:   { cpus: 8, memoryMb: 16000 },               // per-sandbox RAM cap is 16000 MB
  // Tuist Linux xl is 8 vCPU guaranteed / 16 GiB (16 burst vCPUs available).
  tuist:        { ...PROVIDER_SIZE_OPTIONS.tuist.xlarge },
  isorun:       { vcpus: 8, memMiB: 16384 },
  runloop:      { launch_parameters: { resource_size_request: 'CUSTOM_SIZE', custom_cpu_cores: 8, custom_gb_memory: 16 } },
  upstash:      { size: 'large' },                          // large = 8 cores, 16 GB
  vercel:       { resources: { vcpus: 8 } },               // no memory control
  blaxel:       {
    memory: 16384,                                          // CPU derived: cores = memory_MB / 2048 = 8
    timeout: 900_000,                                       // Server-side TTL backstop if client cleanup cannot run
    volumes: [
      {
        name: 'dax-root',
        type: 'ephemeral',
        sizeMb: 16384,
        mountPath: '/',                                     // Keep the writable root off RAM
      },
    ],
  },
  // Briq's xl sizeClass is its 8 vCPU / 16 GiB shape.
  briq:         { sizeClass: 'xl' },
  beam:         { cpu: 8, memory: 16384 },                   // cpu = cores, memory = MiB
  cloudflare:   { vcpu: 8, memoryMib: 16384, diskMb: 20000, image: 'builder' },
  codesandbox:  { vmTier: VMTier.Small },                  // Small = 8 CPU, 16 GiB
  northflank:   { deploymentPlan: process.env.NORTHFLANK_DEPLOYMENT_PLAN || 'nf-compute-50', ephemeralStorageSize: 5120 },  // 5 GiB ephemeral storage
  superserve:   { templateId: SUPERSERVE_CI_TEMPLATE_ID },   // node:22, 8 vCPU / 16 GiB / 32 GiB disk
  createos:     { shape: 's-8vcpu-16gb', ephemeralDiskMb: 61440 }, // 8 vCPU, 16 GiB RAM, 60 GiB disk
  opencomputer: { cpuCount: 4, memoryMB: 16384, timeout: 600_000 },
  microsandbox: { cpus: 8, memoryMib: 16384, rootDiskMib: 20480 }, // 20 GiB writable disk
  mosaic:       { ...PROVIDER_SIZE_OPTIONS.mosaic.xlarge },
  buddy:        { cpu: 8, memoryMb: 16384 },               // provider maps cpu/memory to its 8x16 preset (8 vCPU / 16 GB)
  miosa:        { vcpus: 8, memory: 16384 },               // maps to MIOSA size contract "large" (8 vCPU / 16 GiB)
  // givemeanode has no 8 vCPU / 16 GiB named shape; asking for 8 vCPU and 16 GiB
  // selects sandbox-lg (8 vCPU / 32 GiB). The actual memory is reported by the
  // benchmark script, so the mismatch is visible in results.
  sfcompute:  { vcpus: 8, memoryMiB: 16384 },
  gravixlayer:  { templateId: 'base-xlarge' },                 // built-in 8 vCPU / 16 GiB tier
  // Sandbox0 exposes only memory. Overrides the 128 MiB TTI size;
  // getSandboxOptionsWithResources preserves hardTtl from providers.ts.
  sandbox0:     { memory: 16384 },
  uno:          { vcpus: 8, memoryMiB: 16384, diskMiB: 20480 }, // default 10 GB disk is below the 14,000 MiB free floor
  novita:       { ...PROVIDER_SIZE_OPTIONS.novita.xlarge },  // 8 vCPU / 16 GiB template
  sail:         { sizeClass: 'xl' },                         // xl = 8 vCPU / 16 GiB
  freestyle:    { sizeClass: 'xl' },                         // applied by computesdk#1075; older adapters run 4/8
  railway:      { resources: { cpu: 8, memoryGB: 16 } },
  // Promigence sizes a sandbox created from an image (see sizes.ts): xl is
  // its large tier, 8 vCPU / 32 GiB. The deadline sandbox keeps the base.
  promigence:   { image: 'node:22', sizeClass: 'xl' },
  // Styne `large` is 8 vCPU / 16 GiB; raise the default 300s lifetime.
  styne:        { size: 'large', timeout: 900_000 },
  // Groundbox/Orble xl is 8 vCPU / 16 GiB. Tangle takes raw cpu/memory (MB);
  // its server-default lifetime is unpublished, so set the same backstop.
  groundbox:    { sizeClass: 'xl' },
  orble:        { sizeClass: 'xl' },
  // Pethost sizeClass xl is its LARGE size, 8 vCPU / 16 GiB.
  pethost:      { sizeClass: 'xl' },
  // Heaven sizeClass xl is 8 vCPU / 16 GiB.
  heaven:       { sizeClass: 'xl' },
  // Kubi has one size (4 vCPU / 8 GiB, no 8/16 shape); its default 5-minute
  // lifetime is below the 10-min build deadline, so raise it (same backstop as blaxel/novita).
  kubi:         { timeout: 900_000 },
  // LithosBox sizeClass xl is exactly 8 vCPU / 16 GiB. It sets no lifetime unless asked.
  lithosbox:    { sizeClass: 'xl' },
  // Offbox sizeClass xl is exactly 8 vCPU / 16 GiB; 15-minute TTL backstop.
  offbox:       { sizeClass: 'xl', timeout: 900_000 },
  // Offstage has one fixed shape (a macOS user account on an Apple silicon Mac;
  // POST /v1/sandboxes takes no CPU/memory/disk fields). 15-minute default
  // lifetime is set explicitly as the build backstop.
  offstage:     { timeout: 900_000 },
  // BoxLite defaults to node:22-alpine (no bash); pass Debian node:22 so
  // bash/build workloads run. sizeClass xs-2xl (up to 16 vCPUs); xl is 8 vCPU / 16 GiB.
  boxlite:      { image: 'node:22', sizeClass: 'xl' },
  // Amber sizeClass xl is its l shape: 8 vCPU / 16 GiB.
  amber:        { sizeClass: 'xl' },
  // Codewire sizeClass xs-2xl (up to 16 vCPU / 32 GiB); xl is 8 vCPU / 16 GiB.
  codewire:     { sizeClass: 'xl' },
  // DigitalOcean has no 8 vCPU / 16 GiB mars slug (xs 1/1, md 2/4, lg 4/8, 2xl 16/32);
  // lg is the largest shape at or under 8/16 and meets the 4/8 CI floor.
  digitalocean: { sizeClass: 'lg' },
  // InstaBox's smallest tier is 2 vCPU / 4 GiB, so market small is unsupported; xl is 8 vCPU / 16 GiB.
  instabox:     { ...PROVIDER_SIZE_OPTIONS.instabox.xlarge }, // 8 vCPU / 16 GiB
  lumicage:     { ...PROVIDER_SIZE_OPTIONS.lumicage.xlarge }, // 8 vCPU / 16 GiB template
  tangle:       { cpu: 8, memory: 16384, timeout: 900_000 },
  // Boat sizes via fixed machine `type`; `large` is 8 vCPU / 16 GB (as in dax.bench.ts).
  boat:         { type: 'large' },
  // Platinum sizeClass xl is 8 vCPU / 16 GiB.
  platinum:     { sizeClass: 'xl' },
  // Maritime takes raw vcpu/memoryMib on create (1-16 vCPU, 1024-65536 MiB).
  maritime:     { vcpu: 8, memoryMib: 16384 },
  // Lizard `large` is 8 vCPU / 16 GiB.
  lizard:       { size: 'large' },
  // Kedge sizeClass xl is 8 vCPU / 16 GiB.
  kedge:        { sizeClass: 'xl' },
  // inis sizeClass xl is 8 vCPU / 16 GiB.
  inis:         { sizeClass: 'xl' },
  // BuildPulse sizeClass xl is x64-8x (8 vCPU / 16 GiB).
  buildpulse:   { sizeClass: 'xl' },
  // bead sizeClass xl is its `large` machine (8 vCPU / 16 GiB).
  bead:         { sizeClass: 'xl' },
  // getrollouts is intentionally absent: it sizes only through per-account
  // `sizeTemplates`, so (like kosa8) it runs its `base` template; the CI
  // deadline still comes from getCiSandboxOptions' explicit timeout.
  // Sprites S2 sizes via config.max_cpus / max_ram_gb (default 8 vCPU / 8 GiB).
  sprites:      { config: { max_cpus: 8, max_ram_gb: 16 } },
  // Cubicle sizeClass xl is its `large` Box: 8 vCPU / 16 GiB / 80 GiB disk
  // (requires the team plan; payg allows md/lg). Paid Boxes have no fixed
  // lifetime, so no TTL backstop is needed.
  cubicle:      { ...PROVIDER_SIZE_OPTIONS.cubicle.xlarge },
  // Corevelos standard sizeClass is unverified for 8/16, so xlarge uses native
  // cpu (whole vCPUs) + memory (MiB); 15-minute TTL backstop (default is 10m).
  corevelos:    { ...PROVIDER_SIZE_OPTIONS.corevelos.xlarge, timeout: 900_000 },
  // PC Place has no 8 vCPU / 16 GiB shape; xl is 8 vCPU / 32 GB (closest
  // ladder tier; 8 vCPUs match). It has no lifetime/timeout field to set.
  pcplace:      { ...PROVIDER_SIZE_OPTIONS.pcplace.xlarge },
  // floo's fixed sizes are 1/512, 2/2048, 4/4096 and 8/16384 (vCPU/MiB): only
  // market xlarge is met, using native cpu + memoryMiB. A persistent sandbox
  // lives floo's full 24h regardless of `timeout`, so opt out of persistence;
  // non-persistent makes the 15-minute timeout a real TTL backstop.
  floo:         { ...PROVIDER_SIZE_OPTIONS.floo.xlarge, timeout: 900_000, experimentalPersistent: false },
  // Munito xlarge is its xl shape (8 vCPU / 16 GiB). 20 GiB disk (disk_gib)
  // clears the CI 14,000 MiB free-space floor (default is 10 GiB); the 900s
  // timeout is a real TTL backstop over the adapter's 1h default.
  munito:       { ...PROVIDER_SIZE_OPTIONS.munito.xlarge, disk_gib: 20, timeout: 900_000 },
};

export function getSandboxOptionsWithResources(providerName: string, baseOptions?: Record<string, any>): Record<string, any> {
  const resourceOpts = LARGE_RESOURCE_OPTIONS[providerName];
  if (!resourceOpts) return baseOptions ?? {};
  return { ...baseOptions, ...resourceOpts };
}

export function getCiSandboxOptions(
  provider: string,
  baseOptions: Record<string, any> | undefined,
  timeoutMs: number,
  purpose: 'workload' | 'deadline' = 'workload',
): Record<string, any> {
  const options = { ...(purpose === 'workload'
    ? getSandboxOptionsWithResources(provider, baseOptions)
    : baseOptions) };
  // Briq refuses create-time timeout.
  if (provider === 'briq') delete options.timeout;
  else options.timeout = timeoutMs;
  if (provider === 'run-cloud' && purpose === 'deadline') {
    options.onTimeout = 'destroy';
  }
  // Deadline check: the box must be gone after timeoutMs. Superserve's
  // default is pause-on-timeout (exec keeps working), which reads as
  // "deadline not honored"; autoDeleteSeconds: 0 hard-deletes it instead.
  if (provider === 'superserve' && purpose === 'deadline') {
    options.templateId = SUPERSERVE_CI_TEMPLATE_ID;
    options.autoDeleteSeconds = 0;
  }
  // The deadline sandbox runs no Docker leg.
  if (purpose === 'workload') Object.assign(options, DOCKER_OPTIONS[provider]);
  if (provider === 'sandbox0') {
    options.ttl = Math.ceil(timeoutMs / 1000);
    options.hardTtl = options.ttl;
  }
  return options;
}
