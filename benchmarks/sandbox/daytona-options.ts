/** Daytona v2 replaces the old 8-vCPU snapshot with an image and resources. */
export function daytonaSandboxOptions() {
  return {
    image: 'node:22',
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
