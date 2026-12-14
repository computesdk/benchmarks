export interface MosaicBrowserConfig {
  apiKey: string;
  baseUrl?: string;
}

export interface MosaicSessionCreateOptions {
  region?: string;
  headless?: boolean;
  viewport?: { width: number; height: number };
  keepAlive?: boolean;
  timeout?: number;
}

interface MosaicBrowserResponse {
  id: string;
  cdp_url: string;
}

const DEFAULT_BASE_URL = 'https://sandbox.mosaicos.com';

function toConnectUrl(cdpUrl: string): string {
  return cdpUrl.includes('/devtools/')
    ? cdpUrl
    : cdpUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
}

/**
 * Minimal ComputeSDK-compatible browser provider adapter for Mosaic Browser.
 */
export function mosaic(config: MosaicBrowserConfig) {
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
    'content-type': 'application/json',
  };

  async function getById(sessionId: string) {
    const res = await fetch(`${baseUrl}/v1/browsers/${encodeURIComponent(sessionId)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.apiKey}` },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Mosaic session getById failed (${res.status}): ${text}`);
    }
    const data = (await res.json()) as MosaicBrowserResponse;
    return {
      sessionId: data.id,
      connectUrl: toConnectUrl(data.cdp_url),
    };
  }

  return {
    async getConnectUrl(sessionId: string) {
      const live = await getById(sessionId);
      return live.connectUrl;
    },
    session: {
      async create(options: MosaicSessionCreateOptions = {}) {
        const body: Record<string, unknown> = {};
        if (options.region) body.region = options.region;
        if (typeof options.headless === 'boolean') body.headless = options.headless;
        if (options.viewport) body.viewport = options.viewport;
        if (typeof options.timeout === 'number' && Number.isFinite(options.timeout) && options.timeout >= 30) {
          body.ttl_seconds = Math.floor(options.timeout);
        }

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
        return {
          sessionId: data.id,
          connectUrl: toConnectUrl(data.cdp_url),
        };
      },

      getById,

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
