export interface MosaicBrowserConfig {
  apiKey: string;
  baseUrl?: string;
}

export interface MosaicSessionCreateOptions {
  region?: string;
  headless?: boolean;
  viewport?: { width: number; height: number };
}

interface MosaicBrowserResponse {
  id: string;
  cdp_url: string;
}

const DEFAULT_BASE_URL = 'https://sandbox.mosaicos.com';

/**
 * Minimal ComputeSDK-compatible browser provider adapter for Mosaic Browser.
 */
export function mosaic(config: MosaicBrowserConfig) {
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
    'content-type': 'application/json',
  };

  return {
    session: {
      async create(options: MosaicSessionCreateOptions = {}) {
        const body: Record<string, unknown> = {};
        if (options.region) body.region = options.region;
        if (typeof options.headless === 'boolean') body.headless = options.headless;
        if (options.viewport) body.viewport = options.viewport;

        const res = await fetch(`${baseUrl}/v1/browsers`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Mosaic session create failed (${res.status}): ${text}`);
        }
        const data = (await res.json()) as MosaicBrowserResponse;
        const connectUrl = data.cdp_url.includes('/devtools/')
          ? data.cdp_url
          : data.cdp_url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
        return {
          sessionId: data.id,
          connectUrl,
        };
      },

      async destroy(sessionId: string) {
        const res = await fetch(`${baseUrl}/v1/browsers/${encodeURIComponent(sessionId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${config.apiKey}` },
        });
        if (!res.ok && res.status !== 404) {
          const text = await res.text().catch(() => '');
          throw new Error(`Mosaic session destroy failed (${res.status}): ${text}`);
        }
      },
    },
  };
}
