/** Prepared once by scripts/prepare-daytona-image.ts, outside benchmark timing. */
export const DAYTONA_IMAGE_NAME = 'csdk-node22-v2';

/**
 * Daytona `lifecyclePolicy.idleExpirySeconds` sentinel that clears the idle
 * pair (`DISABLED` in the v2 SDK). Create-time omission can still inherit a
 * project idle default, so soak passes this explicitly.
 */
export const DAYTONA_IDLE_EXPIRY_DISABLED = -1;

/**
 * Daytona v2 creates from the registered image with per-sandbox resources.
 * v2 `cpu` is cores (1 core = 2 vCPUs) and only the guaranteed request: the
 * sandbox boots `cpuMax * 2` vCPUs, Daytona's cap when `cpuMax` is omitted.
 * Each limit equals its request so the shape is a fixed 8 vCPU / 16 GiB.
 */
export function daytonaSandboxOptions() {
  return {
    templateId: DAYTONA_IMAGE_NAME,
    // Daytona lets callers choose the CPU family; pin it so runs compare like-for-like.
    cpuType: 'zen3',
    resources: { cpu: 4, cpuMax: 4, memory: 16, memoryMax: 16, disk: 20, diskMax: 20 },
    // Snapshot and filesystem workloads can exceed v2's five-minute default.
    // Suites with their own lifetime (CI deadlines, soak) override timeout.
    timeout: 3_600_000,
    lifecyclePolicy: {
      idleExpirySeconds: 900,
      onIdleTimeout: 'delete',
      onTimeout: 'delete',
    },
  };
}

/**
 * Soak keeps one sandbox across daily ~6h shifts. The detached chain writer
 * does not count as Daytona activity once the launching command returns, so
 * the shared 15-minute idle delete would reap the box before the next 24h
 * check. Keep the wall-clock timeout (the soak overrides it to the epoch)
 * and clear idle expiry.
 */
export function daytonaSoakSandboxOptions(
  base: Record<string, any> = daytonaSandboxOptions(),
): Record<string, any> {
  return {
    ...base,
    lifecyclePolicy: {
      onTimeout: base.lifecyclePolicy?.onTimeout ?? 'delete',
      idleExpirySeconds: DAYTONA_IDLE_EXPIRY_DISABLED,
    },
  };
}
