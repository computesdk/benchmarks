import { anchorbrowser } from '@computesdk/anchorbrowser';
import { browserbase } from '@computesdk/browserbase';
import { browseruse } from '@computesdk/browseruse';
import { browserwasp } from '@computesdk/browserwasp';
import { cloudbrowser } from '@computesdk/cloudbrowser';
import { codewireBrowser } from '@computesdk/codewire-browser';
import { hyperbrowser } from '@computesdk/hyperbrowser';
import { kernel } from '@computesdk/kernel';
import { mosaic } from '../../browser/mosaic-provider.js';
import { notte } from '@computesdk/notte';
import { outcrawl } from '@computesdk/outcrawl';
import { platinumBrowser } from '@computesdk/platinum-browser';
import { steel } from '@computesdk/steel';
import { styneBrowser } from '@computesdk/styne-browser';
import { tilion } from '@computesdk/tilion';

export interface IdleResumeProviderConfig {
  name: string;
  iterations?: number;
  timeout?: number;
  requiredEnvVars: string[];
  createBrowserProvider: () => any;
  sessionCreateOptions?: Record<string, unknown>;
}

/**
 * Idle resume benchmark provider configurations.
 *
 * Same twelve browser-agent providers as browser-session-persistence, and the
 * same session options: sessions are created with `keepAlive: true`, the flag
 * providers expose for "outlive the client". Here the benchmark measures how
 * long a disconnected session stays resumable — the checkpointing story for
 * agent workloads that sit idle between turns. Providers that reject the
 * option are retried without it at create time and recorded via
 * `keepAliveAccepted`.
 */
const VIEWPORT = { width: 1920, height: 1080 };

export const idleResumeProviders: IdleResumeProviderConfig[] = [
  {
    name: 'anchorbrowser',
    requiredEnvVars: ['ANCHORBROWSER_API_KEY'],
    createBrowserProvider: () => anchorbrowser({
      apiKey: process.env.ANCHORBROWSER_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      viewport: VIEWPORT,
      keepAlive: true,
    },
  },
  {
    name: 'browserbase',
    requiredEnvVars: ['BROWSERBASE_API_KEY', 'BROWSERBASE_PROJECT_ID'],
    createBrowserProvider: () => browserbase({
      apiKey: process.env.BROWSERBASE_API_KEY!,
      projectId: process.env.BROWSERBASE_PROJECT_ID!,
    }),
    sessionCreateOptions: {
      size: 'xlarge',
      region: 'us-east-1',
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      recordSession: false,
      enableNativeSelectPolyfill: false,
      keepAlive: true,
    },
  },
  {
    name: 'browseruse',
    requiredEnvVars: ['BROWSER_USE_API_KEY'],
    createBrowserProvider: () => browseruse({
      apiKey: process.env.BROWSER_USE_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      keepAlive: true,
    },
  },
  {
    name: 'cloudbrowser',
    requiredEnvVars: ['CLOUDBROWSER_API_KEY'],
    createBrowserProvider: () => cloudbrowser({
      apiKey: process.env.CLOUDBROWSER_API_KEY!,
    }),
    // CDP-only provider (chromium.connectOverCDP). The adapter models neither
    // stealth nor proxies and honours only keepAlive — it warns once per option
    // it drops. They are passed anyway so the enrollment matches every other
    // provider and the bench records the resulting capability outcome.
    sessionCreateOptions: { stealth: false, proxies: false, headless: true, viewport: VIEWPORT, keepAlive: true },
  },
  {
    name: 'codewire-browser',
    requiredEnvVars: ['CODEWIRE_API_KEY'],
    createBrowserProvider: () => codewireBrowser({
      apiKey: process.env.CODEWIRE_API_KEY!,
      // organizationId and apiUrl fall back to CODEWIRE_ORGANIZATION_ID /
      // CODEWIRE_ORG_ID and CODEWIRE_API_URL / CODEWIRE_SERVER_URL inside the
      // adapter, so they are only passed when set explicitly here.
      ...(process.env.CODEWIRE_ORGANIZATION_ID ? { organizationId: process.env.CODEWIRE_ORGANIZATION_ID } : {}),
    }),
    // CDP-only provider (chromium.connectOverCDP). keepAlive: true defaults the
    // session TTL to 3600s, which covers the 300s idle gap without an explicit
    // timeout.
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      keepAlive: true,
    },
  },
  {
    name: 'hyperbrowser',
    requiredEnvVars: ['HYPERBROWSER_API_KEY'],
    createBrowserProvider: () => hyperbrowser({
      apiKey: process.env.HYPERBROWSER_API_KEY!,
    }),
    sessionCreateOptions: {
      region: 'us-east',
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      keepAlive: true,
    },
  },
  {
    name: 'kernel',
    requiredEnvVars: ['KERNEL_API_KEY'],
    createBrowserProvider: () => kernel({
      apiKey: process.env.KERNEL_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      keepAlive: true,
    },
  },
  {
    name: 'mosaic',
    requiredEnvVars: ['MOSAIC_API_TOKEN'],
    createBrowserProvider: () => mosaic({
      apiKey: process.env.MOSAIC_API_TOKEN!,
      baseUrl: process.env.MOSAIC_API_URL,
    }),
    sessionCreateOptions: {
      headless: true,
      viewport: VIEWPORT,
      keepAlive: true,
      timeout: 900,
    },
  },
  {
    name: 'notte',
    requiredEnvVars: ['NOTTE_API_KEY'],
    createBrowserProvider: () => notte({
      apiKey: process.env.NOTTE_API_KEY!,
      region: 'us-east',
    }),
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      keepAlive: true,
    },
  },
  {
    name: 'outcrawl',
    requiredEnvVars: ['OUTCRAWL_API_KEY'],
    createBrowserProvider: () => outcrawl({
      apiKey: process.env.OUTCRAWL_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      keepAlive: true,
      // Held-session idle timeout; the 300s default would expire the idle-300s gap.
      timeout: 900,
    },
  },
  {
    name: 'platinum-browser',
    requiredEnvVars: ['PLATINUM_API_KEY'],
    createBrowserProvider: () => platinumBrowser({
      apiKey: process.env.PLATINUM_API_KEY!,
      // apiUrl falls back to PLATINUM_API_URL inside the adapter.
    }),
    // CDP-only provider (chromium.connectOverCDP); proxies/stealth/headless/
    // viewport/keepAlive are all modelled natively.
    sessionCreateOptions: { stealth: false, proxies: false, headless: true, viewport: VIEWPORT, keepAlive: true },
  },
  {
    name: 'steel',
    requiredEnvVars: ['STEEL_API_KEY'],
    createBrowserProvider: () => steel({
      apiKey: process.env.STEEL_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      keepAlive: true,
      // Session timeout; the 300s default would expire the idle-300s gap.
      timeout: 3600,
    },
  },
  {
    name: 'styne',
    requiredEnvVars: ['STYNE_API_KEY'],
    createBrowserProvider: () => styneBrowser({
      apiKey: process.env.STYNE_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      keepAlive: true,
    },
  },
  {
    name: 'tilion',
    requiredEnvVars: ['TILION_API_KEY', 'TILION_BASE_URL'],
    createBrowserProvider: () => tilion({
      apiKey: process.env.TILION_API_KEY!,
      baseUrl: process.env.TILION_BASE_URL!,
    }),
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      keepAlive: true,
    },
  },
  {
    name: 'browserwasp',
    requiredEnvVars: ['BROWSERWASP_API_KEY'],
    createBrowserProvider: () => browserwasp({ apiKey: process.env.BROWSERWASP_API_KEY! }),
    // Stealth is always on and the browser always has a display: the adapter warns once and
    // ignores stealth: false and headless: true. keepAlive: true keeps the session alive
    // across the 300s idle gap.
    sessionCreateOptions: {
      region: 'us-east-1',
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      recording: false,
      keepAlive: true,
    },
  },
];
