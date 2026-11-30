/** Prepared once by scripts/prepare-daytona-image.ts, outside benchmark timing. */
export const DAYTONA_IMAGE_NAME = 'csdk-node22-v2';

/** Daytona v2 creates from the registered image with per-sandbox resources. */
export function daytonaSandboxOptions() {
  return {
    templateId: DAYTONA_IMAGE_NAME,
    resources: { cpu: 8, memory: 16, disk: 20 },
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
