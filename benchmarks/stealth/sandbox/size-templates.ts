import type { MarketSize } from './sizes.js';

/**
 * Size-tier templates for providers that size at the template (sandboxes
 * can't override vcpu/memory at create). They are per-account setup,
 * provisioned outside this repo by the computesdk account-setup job; the
 * benches only reference the names (via `sizes.ts`).
 */
export interface SizeTemplate {
  name: string;
  vcpu: number;
  memoryMib: number;
}

export type SizeTemplateProvider = 'superserve' | 'novita' | 'lumicage';

const tierName = (vcpu: number, memoryMib: number) => `csdk-node22-${vcpu}cpu-${memoryMib / 1024}gb`;
const tier = (vcpu: number, memoryMib: number): SizeTemplate => ({
  name: tierName(vcpu, memoryMib),
  vcpu,
  memoryMib,
});

// Novita xlarge keeps the legacy name (built out-of-band) until the
// account-setup job provisions csdk-node22-8cpu-16gb there.
const LEGACY_XLARGE: SizeTemplate = { name: 'node22-8cpu-16gb', vcpu: 8, memoryMib: 16384 };

export const SIZE_TEMPLATES: Record<SizeTemplateProvider, Record<MarketSize, SizeTemplate>> = {
  // https://docs.superserve.ai/llms-full.txt (templates/overview, build-spec):
  // every tier is our own template, built by the account-setup job with the
  // OpenSSL coreutils build baked in (the built-in superserve/node-22 can't
  // carry it).
  superserve: {
    small: tier(1, 2048),
    medium: tier(2, 4096),
    large: tier(4, 8192),
    xlarge: tier(8, 16384),
  },
  // https://novita.ai/docs/guides/sandbox-template-build-operations.md —
  // cpuCount/memoryMB are set at template build (E2B-compatible API).
  novita: {
    small: tier(1, 2048),
    medium: tier(2, 4096),
    large: tier(4, 8192),
    xlarge: LEGACY_XLARGE,
  },
  // LumiCage sizes at template build (cpuCount/memoryMB, E2B-compatible API);
  // Pro plan supports up to 8 vCPU / 16 GiB.
  lumicage: {
    small: tier(1, 2048),
    medium: tier(2, 4096),
    large: tier(4, 8192),
    xlarge: tier(8, 16384),
  },
};

/** The setup-provisioned template behind `templateId`, if any. */
export function provisionedSizeTemplate(
  provider: string,
  templateId: unknown,
): SizeTemplate | undefined {
  const tiers = SIZE_TEMPLATES[provider as SizeTemplateProvider];
  if (!tiers || typeof templateId !== 'string') return undefined;
  return Object.values(tiers).find((t) => t.name === templateId);
}

function looksLikeMissingTemplate(err: unknown): boolean {
  const e = err as { name?: unknown; status?: unknown; statusCode?: unknown; message?: unknown } | undefined;
  if (e?.name === 'NotFoundError' || e?.status === 404 || e?.statusCode === 404) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b404\b|not[ _-]?found|does not exist|no such template|unknown template/i.test(msg);
}

/**
 * A "template not provisioned" message when `err` is a create failure caused
 * by a missing setup-provisioned template, else undefined.
 */
export function templateNotProvisionedReason(
  provider: string,
  sandboxOptions: Record<string, unknown> | undefined,
  err: unknown,
): string | undefined {
  const t = provisionedSizeTemplate(provider, sandboxOptions?.templateId);
  if (!t || !looksLikeMissingTemplate(err)) return undefined;
  return (
    `template '${t.name}' (${t.vcpu} vCPU / ${t.memoryMib} MiB) is not provisioned on the ${provider} account; ` +
    'run the computesdk provider account-setup job'
  );
}
