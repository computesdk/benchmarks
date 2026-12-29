import { VMTier } from '@codesandbox/sdk';
import { SIZE_TEMPLATES, type SizeTemplateProvider } from './size-templates.js';

/**
 * Market size tiers — mirrors PLATFORM_SIZES in benchmarks-platform
 * (lib/sandboxes/sizes.ts): small / medium / large / xlarge.
 */
export const MARKET_SIZES = {
  small: { cpus: 1, memoryMb: 2048 },
  medium: { cpus: 2, memoryMb: 4096 },
  large: { cpus: 4, memoryMb: 8192 },
  xlarge: { cpus: 8, memoryMb: 16384 },
} as const;

export type MarketSize = keyof typeof MARKET_SIZES;
export const MARKET_SIZE_NAMES = Object.keys(MARKET_SIZES) as MarketSize[];

const templateTiers = (provider: SizeTemplateProvider, extra: Record<string, unknown> = {}) =>
  Object.fromEntries(
    Object.entries(SIZE_TEMPLATES[provider]).map(([tier, t]) => [tier, { templateId: t.name, ...extra }]),
  ) as unknown as Record<MarketSize, Record<string, unknown>>;

const allTiers = (
  build: (cpus: number, memoryMb: number) => Record<string, any>,
): Record<MarketSize, Record<string, any>> =>
  Object.fromEntries(
    MARKET_SIZE_NAMES.map((s) => [s, build(MARKET_SIZES[s].cpus, MARKET_SIZES[s].memoryMb)]),
  ) as Record<MarketSize, Record<string, any>>;

/**
 * Per-provider sandbox options per market size tier. Each provider uses
 * different parameter names and units, so we map per-provider.
 *
 * Providers that accept raw cpu/memory parameters get all four tiers; providers
 * sized by a prebuilt template or named preset only get the tiers they can
 * actually provision — a tier with no entry means "no such size", not
 * "quietly run the wrong size" (the benchmark marks that tier unsupported).
 *
 * Notes:
 * - E2B sets CPU/memory at template build time, not at sandbox creation —
 *   small–large use per-size team templates via sizeClass; its xlarge comes
 *   from the 'csdk-node22-8cpu-16gb' templateId in providers.ts.
 * - lightning is sized via LIGHTNING_INSTANCE_TYPE (8 vCPU / 16 GiB),
 *   applied on the provider factory in providers.ts — the SDK ignores an
 *   instanceType passed to create().
 * - archil's exec mode has no VM sizing; persistent VMs take sizeClass.
 * - `null` marks a tier the provider explicitly cannot provision — needed
 *   for xlarge, where a missing entry falls back to the base options.
 * - Providers not listed here don't support CPU/memory configuration at
 *   sandbox creation time; they run whatever their baseOptions provision.
 */
export const PROVIDER_SIZE_OPTIONS: Record<string, Partial<Record<MarketSize, Record<string, any> | null>>> = {
  // Runtime sizes per create (vcpu, memoryGB in 10^9 bytes, fractions taken), so
  // each tier is its exact vCPUs and MiB (2048 MiB = 2.147483648 GB), on its `max`
  // cpu class: its fastest vCPUs (AMD Zen 5), sold to any customer at one price
  // per vCPU with 2 to 4 GB each.
  runtime: allTiers((c, m) => ({ vcpus: c, memoryGB: (m * 1024 * 1024) / 1e9, cpu: 'max' })),
  // --- raw cpu/memory parameters: all four tiers ---
  'run-cloud': allTiers((c, m) => ({ cpu: c, memory: m })),
  // Modal's VM runtime gives the guest one vCPU per core of cpuLimit. Request
  // the full limit so the tier measures reserved CPU, not burst capacity.
  modal: allTiers((c, m) => ({ cpu: c, cpuLimit: c, memoryMiB: m, templateId: 'node:22' })),
  // diskSizeGb: default disk is small; 20 GiB headroom is harmless for cpu.
  luxor: allTiers((c, m) => ({ cpuCores: c, memoryMb: m, diskSizeGb: 20 })),
  // Tensorlake's bench account rejects creates over its per-sandbox RAM cap
  // of 16000 MB — xlarge must floor under it or create is a limit error.
  // small stays under the tighter quota observed earlier (run-6: 0/3 at 1c/2G).
  tensorlake: {
    ...allTiers((c, m) => ({ cpus: c, memoryMb: m })),
    small: { cpus: 1, memoryMb: 1024 },
    xlarge: { cpus: 8, memoryMb: 16000 },
  },
  // Tuist Linux sandboxes come in md (2 vCPU guaranteed / 4 GiB), lg (4/8)
  // and xl (8/16); there is no 1 vCPU tier, so market small is unsupported.
  // macOS VMs are xl only (8 vCPU / 16 GiB), covered by the same xlarge tier.
  tuist: { small: null, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // InstaBox's smallest tier is 2 vCPU / 4 GiB, so market small is
  // unsupported; md/lg/xl map to medium/large/xlarge. It also offers 2xl
  // (16/32) and 3xl (32/64), which have no market tier.
  instabox: { small: null, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // isorun sizes to named tiers (micro 1/256, nano 1/1024, small 2/4096,
  // medium 4/8192, large 8/16384): market medium/large/xlarge map onto
  // small/medium/large, but there is no 1 vCPU / 2048 MiB tier — market
  // small is unsupported rather than substituted.
  isorun: {
    medium: { vcpus: 2, memMiB: 4096 },
    large: { vcpus: 4, memMiB: 8192 },
    xlarge: { vcpus: 8, memMiB: 16384 },
  },
  runloop: allTiers((c, m) => ({
    launch_parameters: { resource_size_request: 'CUSTOM_SIZE', custom_cpu_cores: c, custom_gb_memory: m / 1024 },
  })),
  // Vercel has no memory control at create time.
  vercel: allTiers((c) => ({ resources: { vcpus: c } })),
  // Blaxel derives cores = memory_MB / 2048; volume keeps the writable root off RAM.
  blaxel: allTiers((c, m) => ({
    memory: m,
    timeout: 900_000, // Server-side TTL backstop if client cleanup cannot run
    volumes: [{ name: 'cpu-root', type: 'ephemeral', sizeMb: 16384, mountPath: '/' }],
  })),
  // Briq's named sizes map 1:1 onto the market tiers via ComputeSDK sizeClass.
  briq: {
    small: { sizeClass: 'sm' },
    medium: { sizeClass: 'md' },
    large: { sizeClass: 'lg' },
    xlarge: { sizeClass: 'xl' },
  },
  // beam: cpu = cores, memory = MiB
  beam: allTiers((c, m) => ({ cpu: c, memory: m })),
  cloudflare: allTiers((c, m) => ({ vcpu: c, memoryMib: m, diskMb: 20000, image: 'builder' })),
  microsandbox: allTiers((c, m) => ({ cpus: c, memoryMib: m, rootDiskMib: 20480 })), // 20 GiB writable disk
  // Mosaic's 8 vCPU / 16 GiB offering is a build shape, not a create shape:
  // POST /v1/sandboxes only accepts 2048/1, 4096/2 and 8192/4. The xlarge
  // environment is materialized by the workflow pre-step (build-mosaic-
  // environment.ts); restoring it via snapshotId boots at its captured
  // shape — the memoryMb/vcpus sent alongside just have to be a supported
  // create pair, the gateway validates then ignores them on restore.
  mosaic: {
    ...allTiers((c, m) => ({ vcpus: c, memoryMb: m })),
    xlarge: { snapshotId: 'node22-8cpu-16gb', vcpus: 4, memoryMb: 8192 },
  },
  buddy: allTiers((c, m) => ({ cpu: c, memoryMb: m })),
  miosa: allTiers((c, m) => ({ vcpus: c, memory: m })),
  sfcompute: allTiers((c, m) => ({ vcpus: c, memoryMiB: m })),
  // Sandbox0 exposes only memory — vcpus are reported by the benchmark script.
  sandbox0: allTiers((c, m) => ({ memory: m })),
  // Uno takes vcpus/memoryMiB on create (adapter maps them to vcpu/ram_mb);
  // without an entry every tier ran its 2 vCPU / 2 GiB default.
  uno: allTiers((c, m) => ({ vcpus: c, memoryMiB: m })),
  // Daytona v2 accepts resources on image creates; cpu is cores (2 vCPUs each)
  // and memory is GiB. Limits equal requests so the sandbox can't boot more
  // vCPUs than the tier. The base participant supplies the prepared Node 22
  // image, so tiers only size resources.
  daytona: allTiers((c, m) => ({
    resources: { cpu: c / 2, cpuMax: c / 2, memory: m / 1024, memoryMax: m / 1024, disk: 20, diskMax: 20 },
  })),
  // createos resolves cpus/memoryMb through its live shape catalog to the
  // smallest fitting shape; xlarge stays pinned to the proven explicit shape.
  createos: {
    small: { cpus: 1, memoryMb: 2048, ephemeralDiskMb: 61440 },
    medium: { cpus: 2, memoryMb: 4096, ephemeralDiskMb: 61440 },
    large: { cpus: 4, memoryMb: 8192, ephemeralDiskMb: 61440 },
    xlarge: { shape: 's-8vcpu-16gb', ephemeralDiskMb: 61440 },
  },

  // Sprites S2 sizes via CreateSpriteRequest.config {max_cpus, max_ram_gb};
  // the adapter passes provider options straight into the create body. The
  // older {cpus, ram_mb} was silently ignored, so every tier ran on the
  // default size. v1 Sprites ignore both.
  sprites: allTiers((c, m) => ({ config: { max_cpus: c, max_ram_gb: m / 1024 } })),
  // CodeSandbox VM tiers map 1:1 onto the market sizes.
  codesandbox: {
    small: { vmTier: VMTier.Pico },
    medium: { vmTier: VMTier.Nano },
    large: { vmTier: VMTier.Micro },
    xlarge: { vmTier: VMTier.Small },
  },
  // opencomputer sizes in physical cores (cpuCount = vCPUs / 2); skip small
  // since 1 vCPU would require a fractional core.
  opencomputer: {
    medium: { cpuCount: 1, memoryMB: 4096, timeout: 600_000 },
    large: { cpuCount: 2, memoryMB: 8192, timeout: 600_000 },
    xlarge: { cpuCount: 4, memoryMB: 16384, timeout: 600_000 },
  },
  // SDK standard sizes (computesdk INSTANCE_SIZE_PROFILES sm/md/lg = 1/2G,
  // 2/4G, 4/8G — the market tiers): the adapter maps sizeClass onto its
  // native shape. xlarge keeps the proven factory shape (providers.ts).
  namespace: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' } },
  // Archil sizes persistent VMs only (workflows set ARCHIL_EXECUTION=persistent).
  archil: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // --- named presets / template-locked offerings ---
  // Arker sizes per create (resources.vcpu/memory_mib), bounded by the forked
  // golden. templateId: undefined drops the 1 vCPU 'ubuntu-small' base so the
  // adapter picks the smallest ubuntu-coding golden that fits. xlarge stays
  // pinned to ubuntu-full-8 so it remains comparable with earlier runs.
  arker: {
    small: { templateId: undefined, sizeClass: 'sm' },
    medium: { templateId: undefined, sizeClass: 'md' },
    large: { templateId: undefined, sizeClass: 'lg' },
    xlarge: { sizeClass: 'xl', templateId: 'ubuntu-full-8' },
  },
  // Agent37 sizes per create: 2/4, 4/8, 4/16, 4/32 only (4 vCPU ceiling, more
  // is silently capped). No 1 vCPU / 2 GiB or 8 vCPU / 16 GiB shape.
  agent37: { small: null, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: null },
  // E2B fixes CPU/RAM per template; sizeClass boots the per-size team template
  // built by the computesdk Provider Setup job. templateId: undefined drops the
  // base 'csdk-node22-8cpu-16gb' default, which would conflict. xlarge keeps that base.
  e2b: { small: { templateId: undefined, sizeClass: 'sm' }, medium: { templateId: undefined, sizeClass: 'md' }, large: { templateId: undefined, sizeClass: 'lg' } },
  // upstash box sizes small/medium/large = 2c/4GB, 4c/8GB, 8c/16GB — market
  // medium/large/xlarge; there is no 1-core offering for market small.
  upstash: {
    medium: { size: 'small' },
    large: { size: 'medium' },
    xlarge: { size: 'large' },
  },
  // Northflank sm/md/lg plans are 1/2, 2/4 and 4/8 (vCPU/GB) via sizeClass;
  // xlarge keeps the plan resolved by find-northflank-plan.ts.
  northflank: {
    small: { sizeClass: 'sm' },
    medium: { sizeClass: 'md' },
    large: { sizeClass: 'lg' },
    xlarge: { deploymentPlan: process.env.NORTHFLANK_DEPLOYMENT_PLAN || 'nf-compute-50', ephemeralStorageSize: 5120 }, // 5 GiB ephemeral storage
  },
  // Superserve sizes at the template (sandboxes can't override it). All four
  // tiers are per-account setup (size-templates.ts), provisioned by the
  // computesdk account-setup job with the OpenSSL coreutils build baked in.
  // https://docs.superserve.ai/llms-full.txt
  superserve: templateTiers('superserve'),
  // Gravix built-ins map 1:1 onto the market tiers: base-small 1/2G,
  // base-medium 2/4G, base-large 4/8G, base-xlarge 8/16G.
  gravixlayer: {
    small: { templateId: 'base-small' },
    medium: { templateId: 'base-medium' },
    large: { templateId: 'base-large' },
    xlarge: { templateId: 'base-xlarge' },
  },
  // Freestyle VMs boot at 4 vCPU / 8 GiB and resize grow-only; sizeClass
  // lg/xl is applied by computesdk#1075 (older adapters ignore it and run 4/8).
  freestyle: { small: null, medium: null, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // Promigence sizes a sandbox created from an image: sizeClass md / lg / xl
  // are its small (2 vCPU / 4 GiB), medium (4 vCPU / 16 GiB) and large
  // (8 vCPU / 32 GiB) tiers, the adapter's PROMIGENCE_SIZE_TIERS. Market small
  // is its xsmall-2 tier (1 vCPU / 2 GiB), which that table does not map, so
  // it is named with the native tier option. All four use the same image so
  // the sizes are measured on one userland.
  promigence: {
    small: { image: 'ubuntu:24.04', tier: 'xsmall-2' },
    medium: { image: 'ubuntu:24.04', sizeClass: 'md' },
    large: { image: 'ubuntu:24.04', sizeClass: 'lg' },
    xlarge: { image: 'ubuntu:24.04', sizeClass: 'xl' },
  },
  // Railway sizes per create via resources {cpu, memoryGB} (railway >=3.16).
  railway: allTiers((c, m) => ({ resources: { cpu: c, memoryGB: m / 1024 } })),
  // Sail's standard sizes sm/md/lg/xl are 1/2/4/8 vCPU, each with 16 GiB
  // (its smallest memory limit).
  sail: {
    small: { sizeClass: 'sm' },
    medium: { sizeClass: 'md' },
    large: { sizeClass: 'lg' },
    xlarge: { sizeClass: 'xl' },
  },
  // Styne sizes small/default/large are 2/4, 4/8 and 8/16 (vCPU/GiB); it has
  // no 1-vCPU size, so market small is unsupported.
  styne: { small: null, medium: { size: 'small' }, large: { size: 'default' }, xlarge: { size: 'large' } },
  // Groundbox and Orble size by ComputeSDK sizeClass: sm/md/lg/xl are
  // 1/2, 2/4, 4/8 and 8/16 (vCPU/GiB), sent as exactly that shape.
  groundbox: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  orble: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // Pethost sizes SMALL/DEFAULT/LARGE are 2/4, 4/8 and 8/16 (vCPU/GiB), the
  // adapter's sizeClass md/lg/xl; it has no 1-vCPU size, so market small is unsupported.
  pethost: { small: null, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // Heaven sizeClass sm/md/lg/xl are exactly 1/2, 2/4, 4/8 and 8/16 (vCPU/GiB).
  heaven: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // Kubi has one size, 4 vCPU / 8 GiB (market large, the adapter's default);
  // every other tier is unsupported.
  kubi: { small: null, medium: null, large: {}, xlarge: null },
  // Offbox sizeClass sm/md/lg/xl are exactly 1/2, 2/4, 4/8 and 8/16 (vCPU/GiB).
  offbox: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // Offstage has one fixed Apple-silicon macOS shape (8+ vCPU / 16 GiB) and
  // accepts no sizeClass (no CPU/memory/disk create fields). It matches market
  // xlarge only; smaller tiers are unsupported because cpu.bench.ts normalizes
  // per-vCPU throughput by the tier's nominal vCPU count, so running the same
  // Mac under a smaller tier would inflate its per-vCPU score.
  offstage: { small: null, medium: null, large: null, xlarge: {} },
  // LithosBox sizeClass sm/md/lg/xl are exactly 1/2, 2/4, 4/8 and 8/16 (vCPU/GiB).
  lithosbox: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // BoxLite defaults to node:22-alpine (no bash); pass Debian node:22 so bash
  // workloads (cpu.bench.ts) run. sizeClass sm/md/lg/xl are 1/2, 2/4, 4/8 and 8/16 (vCPU/GiB).
  boxlite: {
    small: { image: 'node:22', sizeClass: 'sm' },
    medium: { image: 'node:22', sizeClass: 'md' },
    large: { image: 'node:22', sizeClass: 'lg' },
    xlarge: { image: 'node:22', sizeClass: 'xl' },
  },
  // Amber sizeClass sm/md/lg/xl are its mu/s/m/l shapes: 1/2, 2/4, 4/8 and 8/16 (vCPU/GiB).
  amber: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // Codewire sizeClass sm/md/lg/xl are 1/2, 2/4, 4/8 and 8/16 (vCPU/GiB).
  codewire: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // DigitalOcean mars slugs are xs (1/1), md (2/4), lg (4/8), and 2xl (16/32);
  // no 1/2 small or 8/16 xlarge slug is enabled.
  digitalocean: { small: null, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: null },
  // Boat sizes via fixed machine `type` (same as dax.bench.ts): small 2/4,
  // default 4/8, large 8/16 (vCPU/GB). No 1-vCPU type, so market small is
  // unsupported. Without this entry xlarge ran the 4 vCPU default type.
  boat: { small: null, medium: { type: 'small' }, large: { type: 'default' }, xlarge: { type: 'large' } },
  // Tangle takes raw cpu (cores) / memory (MB) on create.
  tangle: allTiers((c, m) => ({ cpu: c, memory: m })),
  // Novita sizes at template build (cpuCount/memoryMB, E2B-compatible); tiers
  // are per-account setup (size-templates.ts). Raise the default 300s
  // lifetime — same backstop pattern as blaxel.
  novita: templateTiers('novita', { timeout: 900_000 }),
  // LumiCage sizes at template build (cpuCount/memoryMB, E2B-compatible);
  // tiers are per-account setup (size-templates.ts). Raise the default 300s
  // lifetime — same backstop pattern as blaxel/novita.
  lumicage: templateTiers('lumicage', { timeout: 900_000 }),
  // Platinum sizeClass sm/md/lg/xl is exactly 1/2048, 2/4096, 4/8192 and
  // 8/16384 (vCPU/MiB), the four market tiers.
  platinum: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // Maritime takes raw vcpu (1-16) and memoryMib (1024-65536) on create, so it
  // covers every market tier exactly.
  maritime: allTiers((c, m) => ({ vcpu: c, memoryMib: m })),
  // Lizard's named tiers are mini 1/2, small 2/4, medium 4/8 and large 8/16
  // (vCPU/GiB); market small-medium-large-xlarge map onto mini/small/medium/large.
  lizard: { small: { size: 'mini' }, medium: { size: 'small' }, large: { size: 'medium' }, xlarge: { size: 'large' } },
  // Kedge sizeClass sm/md/lg/xl is 1/2, 2/4, 4/8 and 8/16 (vCPU/GiB).
  kedge: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // inis sizeClass sm/md/lg/xl is 1/2048, 2/4096, 4/8192 and 8/16384 (vCPU/MiB).
  inis: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // BuildPulse sizeClass sm/md/lg/xl is x64-1x/2x/4x/8x (1/2, 2/4, 4/8, 8/16).
  buildpulse: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // bead sizeClass sm/md/lg/xl is 1/2, 2/4, 4/8 and 8/16 (vCPU/GiB).
  bead: { small: { sizeClass: 'sm' }, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // Cubicle's smallest Box size is small (2 vCPU / 4 GiB), so market small
  // (1 vCPU / 2 GiB) is unsupported. sizeClass md/lg/xl map to medium/large/
  // xlarge (2/4, 4/8, 8/16 vCPU/GiB); xl requires the team plan.
  cubicle: { small: null, medium: { sizeClass: 'md' }, large: { sizeClass: 'lg' }, xlarge: { sizeClass: 'xl' } },
  // Corevelos sizeClass sm/md/lg are 1/2048, 2/4096 and 4/8192 (xs is also
  // 1/2048); xl is not a verified standard sizeClass, so market xlarge uses
  // native cpu (whole vCPUs) + memory (MiB), which cannot combine with sizeClass.
  corevelos: {
    small: { sizeClass: 'sm' },
    medium: { sizeClass: 'md' },
    large: { sizeClass: 'lg' },
    xlarge: { cpu: 8, memory: 16384 },
  },
  // PC Place sizeClass sm/md map to its 2gb (1/2) and 4gb (2/4) sizes. Its
  // remaining ladder tiers are lg = 16gb (4 vCPU / 16 GB) and xl = 32gb
  // (8 vCPU / 32 GB); there is no 4/8 or 8/16 shape, so market large/xlarge
  // use the closest tiers (4 and 8 vCPUs match; memory is larger).
  pcplace: {
    small: { sizeClass: 'sm' },
    medium: { sizeClass: 'md' },
    large: { sizeClass: 'lg' },
    xlarge: { sizeClass: 'xl' },
  },
  // floo's fixed sizes are 1/512, 2/2048, 4/4096 and 8/16384 (vCPU/MiB). None
  // of its smaller tiers meets the RAM floor of market small (1/2), medium
  // (2/4) or large (4/8); only xlarge (8/16) matches.
  floo: {
    small: null,
    medium: null,
    large: null,
    xlarge: { cpu: 8, memoryMiB: 16384 },
  },
  // getrollouts fixes CPU and memory per template (E2B-style). One prebuilt
  // template per market tier lives in the benchmark account, built on the
  // provider side: computesdk-1c2g, -2c4g, -4c8g, -8c16g (vCPU / GiB). The
  // xlarge one is the same template DAX already pins (#837). Raise the default
  // 5-minute lifetime like the other template-sized providers.
  getrollouts: {
    small: { templateId: 'computesdk-1c2g', timeout: 900_000 },
    medium: { templateId: 'computesdk-2c4g', timeout: 900_000 },
    large: { templateId: 'computesdk-4c8g', timeout: 900_000 },
    xlarge: { templateId: 'computesdk-8c16g', timeout: 900_000 },
  },
};

/**
 * The xlarge layer — kept as its own map for benchmarks that run a single
 * standardized size.
 */
export const STANDARD_RESOURCE_OPTIONS: Record<string, Record<string, any>> = Object.fromEntries(
  Object.entries(PROVIDER_SIZE_OPTIONS).flatMap(([provider, tiers]) =>
    tiers.xlarge ? [[provider, tiers.xlarge]] : [],
  ),
);

/**
 * Merges a provider's base sandboxOptions with its resource options for
 * `size`. Returns undefined when the provider has no offering at that tier —
 * the caller should treat that as "size not supported" rather than fall back
 * to a wrong-size sandbox. At `xlarge`, providers without an entry keep the
 * default/base options behavior.
 */
export function getSandboxOptionsWithResources(
  providerName: string,
  baseOptions?: Record<string, any>,
  size: MarketSize = 'xlarge',
): Record<string, any> | undefined {
  const resourceOpts = PROVIDER_SIZE_OPTIONS[providerName]?.[size];
  if (resourceOpts === null) return undefined;
  if (resourceOpts === undefined) {
    return size === 'xlarge' ? (baseOptions ?? {}) : undefined;
  }
  return { ...baseOptions, ...resourceOpts };
}
