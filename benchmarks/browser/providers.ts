import { anchorbrowser } from '@computesdk/anchorbrowser';
import { browserbase } from '@computesdk/browserbase';
import { browseruse } from '@computesdk/browseruse';
import { cloudbrowser } from '@computesdk/cloudbrowser';
import { codewireBrowser } from '@computesdk/codewire-browser';
import { hyperbrowser } from '@computesdk/hyperbrowser';
import { kernel } from '@computesdk/kernel';
import { mosaic } from './mosaic-provider.js';
import { notte } from '@computesdk/notte';
import { outcrawl } from '@computesdk/outcrawl';
import { platinumBrowser } from '@computesdk/platinum-browser';
import { steel } from '@computesdk/steel';
import { styneBrowser } from '@computesdk/styne-browser';
import { tilion } from '@computesdk/tilion';
import { browserwasp } from '@computesdk/browserwasp';
import type { BrowserProviderConfig } from './types.js';

/**
 * Browser provider benchmark configurations.
 *
 * All providers use ComputeSDK's browser packages directly (no ComputeSDK API key).
 */
export const browserProviders: BrowserProviderConfig[] = [
  {
    name: 'anchorbrowser',
    requiredEnvVars: ['ANCHORBROWSER_API_KEY'],
    createBrowserProvider: () => anchorbrowser({
      apiKey: process.env.ANCHORBROWSER_API_KEY!,
    }),
    sessionCreateOptions: {
      proxies: false,
      stealth: false,
      recording: false,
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
      recording: false,
      enableNativeSelectPolyfill: false,
    },
  },
  {
    name: 'browseruse',
    requiredEnvVars: ['BROWSER_USE_API_KEY'],
    createBrowserProvider: () => browseruse({
      apiKey: process.env.BROWSER_USE_API_KEY!
    }),
    sessionCreateOptions: {
      proxies: false,
      stealth: false,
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
    sessionCreateOptions: { stealth: false, proxies: false, headless: true },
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
    // CDP-only provider (chromium.connectOverCDP), not a playwright-native
    // one. `stealth`/`proxies: false` are accepted as no-ops; the adapter
    // models neither.
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      headless: true,
    },
  },
  {
    name: 'hyperbrowser',
    requiredEnvVars: ['HYPERBROWSER_API_KEY'],
    createBrowserProvider: () => hyperbrowser({
      apiKey: process.env.HYPERBROWSER_API_KEY!
    }),
    sessionCreateOptions: {
      region: 'us-east',
      stealth: false,
    },
  },
  {
    name: 'kernel',
    requiredEnvVars: ['KERNEL_API_KEY'],
    createBrowserProvider: () => kernel({
      apiKey: process.env.KERNEL_API_KEY!
    }),
    sessionCreateOptions: { stealth: false },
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
      proxies: false,
      stealth: false,
    },
  },
  {
    name: 'outcrawl',
    requiredEnvVars: ['OUTCRAWL_API_KEY'],
    createBrowserProvider: () => outcrawl({
      apiKey: process.env.OUTCRAWL_API_KEY!,
    }),
    sessionCreateOptions: { stealth: false },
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
    sessionCreateOptions: { stealth: false, proxies: false, headless: true },
  },
  {
    name: 'steel',
    requiredEnvVars: ['STEEL_API_KEY'],
    createBrowserProvider: () => steel({
      apiKey: process.env.STEEL_API_KEY!
    }),
    sessionCreateOptions: { stealth: false },
  },
  {
    name: 'styne',
    requiredEnvVars: ['STYNE_API_KEY'],
    createBrowserProvider: () => styneBrowser({
      apiKey: process.env.STYNE_API_KEY!,
    }),
    sessionCreateOptions: { stealth: false },
  },
  {
    name: 'tilion',
    requiredEnvVars: ['TILION_API_KEY', 'TILION_BASE_URL'],
    createBrowserProvider: () => tilion({
      apiKey: process.env.TILION_API_KEY!,
      baseUrl: process.env.TILION_BASE_URL!,
    }),
    sessionCreateOptions: { stealth: false },
  },
  {
    name: 'browserwasp',
    requiredEnvVars: ['BROWSERWASP_API_KEY'],
    createBrowserProvider: () => browserwasp({ apiKey: process.env.BROWSERWASP_API_KEY! }),
    // Stealth is always on and the browser always has a display: the adapter warns once and
    // ignores stealth: false.
    sessionCreateOptions: { region: 'us-east-1', stealth: false, recording: false },
  },
  // add browser providers above
];
