export interface EverstackHost {
  /** Hostname to connect to over TLS. */
  host: string;
  /** Pathname prefix (if any) from EVERSTACK_AI_GATEWAY_BASE_URL. */
  basePath: string;
}

/**
 * Everstack serves each organization's gateway on its own instance host
 * (`https://<instance>.<region>.everstack.ai`), so the base URL comes from the
 * environment rather than a fixed hostname.
 */
export function resolveEverstackHost(): EverstackHost {
  const base = process.env.EVERSTACK_AI_GATEWAY_BASE_URL;
  if (!base || base.startsWith('your_')) {
    // Keep a non-empty sentinel so the participant is still registered in the
    // roster and requiredEnvVars remain visible, but a placeholder/missing base
    // URL fails with a DNS error instead of silently routing to localhost.
    return { host: 'everstack-ai-gateway.invalid', basePath: '' };
  }
  try {
    const url = new URL(base);
    const basePath = url.pathname.replace(/\/$/, '');
    return { host: url.hostname, basePath };
  } catch {
    return { host: 'everstack-ai-gateway.invalid', basePath: '' };
  }
}
