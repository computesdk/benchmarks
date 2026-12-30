import { unzipSync } from 'fflate';
import { anchorbrowser } from '@computesdk/anchorbrowser';
import { browserbase } from '@computesdk/browserbase';
import { browseruse } from '@computesdk/browseruse';
import { browserwasp, fetchSessionDownloads as browserwaspFetchSessionDownloads } from '@computesdk/browserwasp';
import { cloudbrowser } from '@computesdk/cloudbrowser';
import { codewireBrowser } from '@computesdk/codewire-browser';
import { hyperbrowser } from '@computesdk/hyperbrowser';
import { kernel } from '@computesdk/kernel';
import { mosaic } from '../../browser/mosaic-provider.js';
import { notte } from '@computesdk/notte';
import { outcrawl } from '@computesdk/outcrawl';
import { fetchSessionDownloads as platinumFetchSessionDownloads, platinumBrowser } from '@computesdk/platinum-browser';
import { steel } from '@computesdk/steel';
import { styneBrowser } from '@computesdk/styne-browser';
import { tilion } from '@computesdk/tilion';
import type { ConcurrentProviderConfig } from './concurrent-types.js';

/**
 * File-transfer provider configurations.
 *
 * Same browser providers as concurrent-providers.ts (anchorbrowser,
 * browserbase, browseruse, browserwasp, cloudbrowser, codewire-browser,
 * hyperbrowser, kernel, mosaic, notte, outcrawl, platinum-browser, steel,
 * styne, tilion) with the same 1920x1080 viewport. On top of that, each
 * provider can expose
 * hooks that let the benchmark retrieve downloaded bytes when the remote
 * browser cannot hand them back through playwright:
 *
 *   fetchRemoteFile — read an absolute path from the remote browser's
 *     filesystem. Enables the `cdp` mechanism (Browser.setDownloadBehavior to
 *     a known remote dir, then read the file chromium wrote).
 *   fetchSessionDownloads — list files the provider captured as session
 *     downloads. Enables the `provider-api` mechanism (poll the provider's
 *     own downloads/files API for the file the page triggered).
 *
 * Providers with no hook (codewire-browser, outcrawl, styne) can
 * still pass via the `playwright` mechanism; if that fails the download step
 * records a capability result of unsupported rather than failing the task.
 */

export interface RetrievedFile {
  name: string;
  bytes: Buffer;
}

export interface FileTransferProviderConfig extends ConcurrentProviderConfig {
  fetchRemoteFile?: (sessionId: string, remotePath: string) => Promise<Buffer>;
  fetchSessionDownloads?: (sessionId: string) => Promise<RetrievedFile[]>;
  /** Remote dir passed to CDP Browser.setDownloadBehavior. */
  remoteDownloadDir?: string;
  /**
   * CDP download behavior applied at browserContext scope before the
   * provider-api click. Playwright overrides the context's download behavior
   * at init (allowAndName + a runner-local path), so the provider-api attempt
   * must re-point it at the dir the provider's downloads API actually scans.
   */
  downloadBehavior?: { behavior: 'allow' | 'allowAndName'; downloadPath?: string };
}

const VIEWPORT = { width: 1920, height: 1080 };
const API_TIMEOUT_MS = 30_000;

async function httpJson(url: string, headers: Record<string, string>): Promise<any> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

async function httpBytes(url: string, headers: Record<string, string>): Promise<Buffer> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Unpack a zip archive body into {name, bytes} entries, skipping directories. */
function unzipEntries(zipBytes: Buffer): RetrievedFile[] {
  return Object.entries(unzipSync(new Uint8Array(zipBytes)))
    .filter(([name]) => !name.endsWith('/'))
    .map(([name, data]) => ({ name, bytes: Buffer.from(data) }));
}

// ── mosaic: remote fs read (CDP mechanism) ──────────────────────────────────
async function mosaicFetchRemoteFile(sessionId: string, remotePath: string): Promise<Buffer> {
  const baseUrl = (process.env.MOSAIC_API_URL || 'https://sandbox.mosaicos.com').replace(/\/+$/, '');
  const url = `${baseUrl}/v1/sandboxes/${encodeURIComponent(sessionId)}/files/content?path=${encodeURIComponent(remotePath)}`;
  const json = await httpJson(url, { Authorization: `Bearer ${process.env.MOSAIC_API_TOKEN!}` });
  if (typeof json?.content_base64 !== 'string') {
    throw new Error(`mosaic files/content missing content_base64 for ${remotePath}`);
  }
  return Buffer.from(json.content_base64, 'base64');
}

// ── kernel: remote fs read (CDP mechanism) ──────────────────────────────────
async function kernelFetchRemoteFile(sessionId: string, remotePath: string): Promise<Buffer> {
  const url = `https://api.onkernel.com/browsers/${sessionId}/fs/read_file?path=${encodeURIComponent(remotePath)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${process.env.KERNEL_API_KEY}` },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`kernel read_file ${remotePath} -> ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  // Some deployments wrap file content in JSON; unwrap the obvious shapes.
  if ((res.headers.get('content-type') ?? '').includes('json')) {
    try {
      const json = JSON.parse(body.toString('utf8'));
      const content = json?.content ?? json?.data ?? json?.contents;
      if (typeof content === 'string') return Buffer.from(content);
    } catch { /* fall through to raw body */ }
  }
  return body;
}

// ── platinum-browser: the provider keeps every finished download ────────────
// Platinum retains every file a page downloads — whatever drives the browser —
// and serves them over its own API (GET /v1/browsers/:id/downloads), so the
// provider-api mechanism needs no downloadBehavior override to point Chrome at
// a scanned directory. fetchSessionDownloads() reads them all back.
async function platinumBrowserFetchSessionDownloads(sessionId: string): Promise<RetrievedFile[]> {
  return platinumFetchSessionDownloads(
    {
      apiKey: process.env.PLATINUM_API_KEY!,
      // apiUrl falls back to PLATINUM_API_URL inside the adapter.
    },
    sessionId,
  );
}

// ── browserwasp: the provider keeps every finished download ─────────────────
// browserWasp saves every download in the remote browser's Downloads folder under the site's name
// (it re-points Playwright's allowAndName + runner-local downloadPath there) and serves them over
// its own API (GET /v1/sessions/:id/downloads), so the provider-api mechanism needs no
// downloadBehavior override. fetchSessionDownloads() reads them all back.
async function browserWaspFetchSessionDownloads(sessionId: string): Promise<RetrievedFile[]> {
  return browserwaspFetchSessionDownloads(
    {
      apiKey: process.env.BROWSERWASP_API_KEY!,
      // baseUrl falls back to BROWSERWASP_BASE_URL inside the adapter.
    },
    sessionId,
  );
}

// ── steel: session files zip (provider-api mechanism) ───────────────────────
async function steelFetchSessionDownloads(sessionId: string): Promise<RetrievedFile[]> {
  const zip = await httpBytes(
    `https://api.steel.dev/v1/sessions/${sessionId}/files.zip`,
    { 'steel-api-key': process.env.STEEL_API_KEY! },
  );
  return unzipEntries(zip);
}

// ── browserbase: session downloads zip (provider-api mechanism) ─────────────
async function browserbaseFetchSessionDownloads(sessionId: string): Promise<RetrievedFile[]> {
  const zip = await httpBytes(
    `https://api.browserbase.com/v1/sessions/${sessionId}/downloads`,
    { 'X-BB-API-Key': process.env.BROWSERBASE_API_KEY! },
  );
  return unzipEntries(zip);
}

// ── hyperbrowser: presigned downloads zip (provider-api mechanism) ──────────
async function hyperbrowserFetchSessionDownloads(sessionId: string): Promise<RetrievedFile[]> {
  const json = await httpJson(
    `https://api.hyperbrowser.ai/api/session/${sessionId}/downloads-url`,
    { 'x-api-key': process.env.HYPERBROWSER_API_KEY! },
  );
  const url = json?.downloadsUrl;
  if (!url) return [];
  return unzipEntries(await httpBytes(url, {}));
}

// ── browseruse: per-file presigned URLs (provider-api mechanism) ────────────
async function browseruseFetchSessionDownloads(sessionId: string): Promise<RetrievedFile[]> {
  const json = await httpJson(
    `https://api.browser-use.com/api/v3/browsers/${sessionId}/downloads?includeUrls=true`,
    { 'X-Browser-Use-API-Key': process.env.BROWSER_USE_API_KEY! },
  );
  const files = (json?.files ?? []) as { fileName?: string; name?: string; url?: string }[];
  const out: RetrievedFile[] = [];
  for (const f of files) {
    if (!f.url) continue;
    try {
      out.push({ name: f.fileName ?? f.name ?? 'download', bytes: await httpBytes(f.url, {}) });
    } catch { /* skip unreadable entries */ }
  }
  return out;
}

// ── notte: session files API (provider-api mechanism) ───────────────────────
async function notteFetchSessionDownloads(sessionId: string): Promise<RetrievedFile[]> {
  // Same host as the notte({ region: 'us-east' }) provider below.
  const base = 'https://us-east.notte.cc';
  const headers = { Authorization: `Bearer ${process.env.NOTTE_API_KEY}` };
  const json = await httpJson(`${base}/sessions/${sessionId}/files?source=session_download`, headers);
  const files = (json?.files ?? []) as { id?: string; filename?: string }[];
  const out: RetrievedFile[] = [];
  for (const f of files) {
    if (!f.id) continue;
    try {
      // Answers with a redirect to a presigned URL; fetch drops the
      // Authorization header on the cross-origin hop.
      out.push({
        name: f.filename ?? 'download',
        bytes: await httpBytes(`${base}/sessions/${sessionId}/files/${f.id}`, headers),
      });
    } catch { /* skip unreadable entries */ }
  }
  return out;
}

// ── anchorbrowser: session downloads API (provider-api mechanism) ───────────
async function anchorbrowserFetchSessionDownloads(sessionId: string): Promise<RetrievedFile[]> {
  const base = 'https://api.anchorbrowser.io';
  const headers = { 'anchor-api-key': process.env.ANCHORBROWSER_API_KEY! };
  const json = await httpJson(`${base}/v1/sessions/${sessionId}/downloads`, headers);
  const items = (json?.data?.items ?? []) as { file_link?: string; suggested_file_name?: string; original_file_name?: string }[];
  const out: RetrievedFile[] = [];
  for (const item of items) {
    // The API key is sent to the Anchor API only, never to another host.
    if (!item.file_link?.startsWith(`${base}/`)) continue;
    try {
      // file_link answers with a short-lived signed URL, not with the file itself.
      const link = await httpJson(item.file_link, headers);
      const url = link?.data?.SignedUrl as string | undefined;
      if (!url) continue;
      out.push({ name: item.suggested_file_name ?? item.original_file_name ?? 'download', bytes: await httpBytes(url, {}) });
    } catch { /* skip unreadable entries */ }
  }
  return out;
}

// ── tilion: session download folder via the Tilion REST API ────────────────
// Tilion keeps Chrome's download folder (/tmp/home/Downloads inside the session
// VM) reachable over REST for the life of the session, with the same bearer key
// as session create:
//   GET /v1/session/{id}/downloads          -> {files: [{name, size, in_progress, ...}]}
//   GET /v1/session/{id}/downloads/{name}   -> the finished file's bytes
//                                             (409 while Chrome is still writing it)
// Both download mechanisms map onto that: the cdp mechanism names the file by
// GUID (Browser.setDownloadBehavior allowAndName) and reads it back by name;
// the provider-api mechanism lists the folder until the file shows up.
const TILION_DOWNLOAD_DIR = '/tmp/home/Downloads';

function tilionBase(): string {
  return (process.env.TILION_BASE_URL ?? 'https://api.tilion.dev').replace(/\/+$/, '');
}

function tilionHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${process.env.TILION_API_KEY}` };
}

async function tilionFetchRemoteFile(sessionId: string, remotePath: string): Promise<Buffer> {
  const name = remotePath.slice(remotePath.lastIndexOf('/') + 1);
  const url =
    `${tilionBase()}/v1/session/${encodeURIComponent(sessionId)}/downloads/${encodeURIComponent(name)}`;
  // Chrome reports 'completed' a moment before the rename off the .crdownload
  // temp name lands; the API answers 409 until the file is final.
  let lastStatus = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await fetch(url, { headers: tilionHeaders(), signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    lastStatus = res.status;
    if (res.status !== 409 && res.status !== 404) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`tilion downloads/${name} -> ${lastStatus}`);
}

async function tilionFetchSessionDownloads(sessionId: string): Promise<RetrievedFile[]> {
  const base = `${tilionBase()}/v1/session/${encodeURIComponent(sessionId)}/downloads`;
  const json = await httpJson(base, tilionHeaders());
  const files = (json?.files ?? []) as { name?: string; in_progress?: boolean }[];
  const out: RetrievedFile[] = [];
  for (const f of files) {
    if (!f.name || f.in_progress) continue;
    try {
      out.push({ name: f.name, bytes: await httpBytes(`${base}/${encodeURIComponent(f.name)}`, tilionHeaders()) });
    } catch { /* still being written; the next poll gets it */ }
  }
  return out;
}

export const fileTransferProviders: FileTransferProviderConfig[] = [
  {
    name: 'anchorbrowser',
    requiredEnvVars: ['ANCHORBROWSER_API_KEY'],
    createBrowserProvider: () => anchorbrowser({
      apiKey: process.env.ANCHORBROWSER_API_KEY!,
    }),
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      recording: false,
    },
    fetchSessionDownloads: anchorbrowserFetchSessionDownloads,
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
    },
    // docs.browserbase.com: 'allow' + downloadPath 'downloads' points the file
    // at the dir Browserbase syncs to cloud storage.
    downloadBehavior: { behavior: 'allow', downloadPath: 'downloads' },
    fetchSessionDownloads: browserbaseFetchSessionDownloads,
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
    },
    fetchSessionDownloads: browseruseFetchSessionDownloads,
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
    sessionCreateOptions: { stealth: false, proxies: false, headless: true, viewport: VIEWPORT },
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
    // CDP-only provider (chromium.connectOverCDP). `stealth`/`proxies: false`
    // are accepted as no-ops; the adapter models neither. No provider-side
    // downloads or remote-fs hook is exposed, so only the `playwright`
    // download mechanism can apply — the download step records
    // downloadSupported = 0 when it does not.
    sessionCreateOptions: {
      stealth: false,
      proxies: false,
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
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      // hyperbrowser requires saveDownloads at session create or the
      // downloads API reports 'not_enabled'.
      saveDownloads: true,
    },
    // docs.hyperbrowser.ai: 'allow' + downloadPath '/tmp/downloads' points the
    // file at the dir saveDownloads syncs to the session downloads zip.
    downloadBehavior: { behavior: 'allow', downloadPath: '/tmp/downloads' },
    fetchSessionDownloads: hyperbrowserFetchSessionDownloads,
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
    },
    remoteDownloadDir: '/tmp',
    fetchRemoteFile: kernelFetchRemoteFile,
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
    remoteDownloadDir: '/tmp',
    fetchRemoteFile: mosaicFetchRemoteFile,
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
    },
    // Notte points every Browser.setDownloadBehavior at the session's
    // download dir, which the session files API lists, so no
    // downloadBehavior override is needed.
    fetchSessionDownloads: notteFetchSessionDownloads,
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
    sessionCreateOptions: { stealth: false, proxies: false, headless: true, viewport: VIEWPORT },
    // Platinum keeps every finished download itself, so only the provider-api
    // mechanism applies; no CDP downloadBehavior override is needed.
    fetchSessionDownloads: platinumBrowserFetchSessionDownloads,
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
    },
    // steel session filesystem is mounted at /files (files API / files.zip).
    downloadBehavior: { behavior: 'allow', downloadPath: '/files' },
    fetchSessionDownloads: steelFetchSessionDownloads,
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
    },
    // Chrome's download folder inside the session VM; the REST downloads API
    // serves it by file name, so both the cdp and provider-api mechanisms work.
    remoteDownloadDir: TILION_DOWNLOAD_DIR,
    downloadBehavior: { behavior: 'allow', downloadPath: TILION_DOWNLOAD_DIR },
    fetchRemoteFile: tilionFetchRemoteFile,
    fetchSessionDownloads: tilionFetchSessionDownloads,
  },
  {
    name: 'browserwasp',
    requiredEnvVars: ['BROWSERWASP_API_KEY'],
    createBrowserProvider: () => browserwasp({ apiKey: process.env.BROWSERWASP_API_KEY! }),
    // Stealth is always on and the browser always has a display: the adapter warns once and
    // ignores stealth: false and headless: true.
    sessionCreateOptions: {
      region: 'us-east-1',
      stealth: false,
      proxies: false,
      headless: true,
      viewport: VIEWPORT,
      recording: false,
    },
    // browserWasp keeps every finished download itself, so only the provider-api
    // mechanism applies; no CDP downloadBehavior override is needed.
    fetchSessionDownloads: browserWaspFetchSessionDownloads,
  },
];
