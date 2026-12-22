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
import type { ConcurrentProviderConfig } from './concurrent-types.js';

/**
 * Protected-sites provider configurations — the providers of
 * concurrent-providers.ts plus anchorbrowser, with `stealth: true` (and `proxies: true`
 * where the adapter maps it). Stealth support notes, per the current adapter
 * implementations:
 *
 * - anchorbrowser: runs on Anchor's Mac hardware (the adapter's `hardware`
 *   option). stealth → extra_stealth plus the native CAPTCHA solver; proxies →
 *   Anchor's US proxy.
 * - browserbase: stealth → browserSettings.advancedStealth; proxies →
 *   browserbase managed proxies. Its `solveCaptchas` defaults to true, so
 *   CAPTCHA solving is exercised.
 * - browseruse: stealth is always on (the adapter only warns on the flag);
 *   `proxies` only accepts an array or false — a US datacenter geolocation is
 *   the closest expressible option. No CAPTCHA-solve flag.
 * - browserwasp: stealth is always on (the adapter only warns on stealth:
 *   false); proxies → browserWasp's managed residential proxy.
 * - codewire-browser: neither flag is modelled — stock Chromium on the
 *   organization's default egress. Both are warned about and dropped, so the
 *   run records the capability outcome rather than a stealth result.
 * - hyperbrowser: stealth → useStealth; proxies → useProxy. The underlying
 *   SDK's `solveCaptchas` option is not exposed through sessionCreateOptions.
 * - kernel: stealth → stealth mode (CAPTCHA solving included); proxies →
 *   a kernel managed US residential proxy, which replaces the shared ISP
 *   proxy stealth sessions egress through by default.
 * - notte: stealth is not a per-session option (adapter warns; applied
 *   server-side); proxies → notte's default proxy pool. `solve_captchas`
 *   is not exposed through sessionCreateOptions.
 * - steel: stealth → Steel's Stealth browser plus `solveCaptcha: true`;
 *   proxies → useProxy/proxyUrl.
 * - outcrawl: every session is already a stealth browser on a residential
 *   exit; the adapter adds no params for `stealth`/`proxies: true`.
 * - styne: stealth → `captcha: 'solve'` (metered per solve, on top of the
 *   default unblock + CAPTCHA click); proxies → residential exit.
 * - tilion: the adapter ignores sessionCreateOptions entirely — sessions
 *   are always non-stealth on direct egress. Kept for coverage; expected to
 *   fail protected sites.
 */
const VIEWPORT = { width: 1920, height: 1080 };

export const protectedSitesProviders: ConcurrentProviderConfig[] = [
  {
    name: 'anchorbrowser',
    requiredEnvVars: ['ANCHORBROWSER_API_KEY'],
    createBrowserProvider: () => anchorbrowser({
      apiKey: process.env.ANCHORBROWSER_API_KEY!,
      hardware: 'mac',
    }),
    sessionCreateOptions: {
      stealth: true,
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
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
      stealth: true,
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
      recordSession: false,
      enableNativeSelectPolyfill: false,
    },
  },
  {
    name: 'browseruse',
    requiredEnvVars: ['BROWSER_USE_API_KEY'],
    createBrowserProvider: () => browseruse({
      apiKey: process.env.BROWSER_USE_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: true,
      // browseruse's adapter only accepts a proxy config array (or false).
      proxies: [{ type: 'datacenter', geolocation: { country: 'US' } }],
      headless: true,
      viewport: VIEWPORT,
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
    sessionCreateOptions: { stealth: true, proxies: true, headless: true, viewport: VIEWPORT },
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
    sessionCreateOptions: {
      // Both warned about and ignored by the adapter (stock Chromium, no
      // managed proxy) — included so the enrollment matches every other
      // provider and the bench records the resulting capability outcome.
      stealth: true,
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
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
      stealth: true,
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
    },
  },
  {
    name: 'kernel',
    requiredEnvVars: ['KERNEL_API_KEY'],
    createBrowserProvider: () => kernel({
      apiKey: process.env.KERNEL_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: true,
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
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
      stealth: true, // warned/dropped: notte has no per-session stealth flag
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
    },
  },
  {
    name: 'outcrawl',
    requiredEnvVars: ['OUTCRAWL_API_KEY'],
    createBrowserProvider: () => outcrawl({
      apiKey: process.env.OUTCRAWL_API_KEY!,
    }),
    sessionCreateOptions: {
      // Every Outcrawl session is stealth on a residential exit already.
      stealth: true,
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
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
    sessionCreateOptions: { stealth: true, proxies: true, headless: true, viewport: VIEWPORT },
  },
  {
    name: 'steel',
    requiredEnvVars: ['STEEL_API_KEY'],
    createBrowserProvider: () => steel({
      apiKey: process.env.STEEL_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: true,
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
    },
  },
  {
    name: 'styne',
    requiredEnvVars: ['STYNE_API_KEY'],
    createBrowserProvider: () => styneBrowser({
      apiKey: process.env.STYNE_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: true,
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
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
      // Ignored by the adapter entirely — included for documentation.
      stealth: true,
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
    },
  },
  {
    name: 'browserwasp',
    requiredEnvVars: ['BROWSERWASP_API_KEY'],
    createBrowserProvider: () => browserwasp({ apiKey: process.env.BROWSERWASP_API_KEY! }),
    // Stealth is always on and the browser always has a display: the adapter warns once and
    // ignores headless: true. proxies: true selects browserWasp's managed residential proxy.
    sessionCreateOptions: {
      region: 'us-east-1',
      stealth: true,
      proxies: true,
      headless: true,
      viewport: VIEWPORT,
      recording: false,
    },
  },
];
