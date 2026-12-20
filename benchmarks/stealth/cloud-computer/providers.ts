/**
 * Cloud-computer suite participants.
 *
 * The stealth sandbox registry is the source of truth — do NOT duplicate the
 * provider list here. `cloudComputerParticipant` applies the create-option
 * overrides the suite needs, ported from the soak's `soakParticipant`:
 *   - TTL-bound providers get the lifetime the iteration needs, capped at
 *     their known maximum (the task re-derives it once the compute exists and
 *     the SDK's declared `lifetime.maxMs` is readable).
 *   - briq refuses a create-time timeout; its idle sleep window is the bound.
 *   - Sandbox0 carries a shared 900s hardTtl that outranks `timeout`; set both
 *     claim TTLs to the requested lifetime.
 *   - miosa's default SOMA runtime kills detached processes; the firecracker
 *     runtime does not.
 */

import type { ProviderConfig } from '../sandbox/types.js';
import { cloudComputerLifetime, cloudComputerNeededMs } from './cloud-computer.js';

export { providers } from '../sandbox/providers.js';

export function cloudComputerParticipant(p: ProviderConfig): ProviderConfig {
  const opts: Record<string, any> = { ...p.sandboxOptions };
  opts.timeout = cloudComputerLifetime(p.name, cloudComputerNeededMs()).lifetimeMs;
  // Briq refuses create-time timeout; its idle sleep window is the provider bound.
  if (p.name === 'briq') delete opts.timeout;
  // Sandbox0 carries a shared 900s hardTtl (providers.ts) that outranks
  // `timeout` in the adapter; set both claim TTLs to the cloud-computer lifetime.
  if (p.name === 'sandbox0') {
    const secs = Math.ceil(opts.timeout / 1000);
    opts.ttl = secs;
    opts.hardTtl = secs;
  }
  if (p.name === 'miosa') opts.runtime = 'firecracker';
  return { ...p, sandboxOptions: opts };
}
