import { unzipSync } from 'fflate';
import { anchorbrowser } from '@computesdk/anchorbrowser';
import { browserbase } from '@computesdk/browserbase';
import { browseruse } from '@computesdk/browseruse';
import { hyperbrowser } from '@computesdk/hyperbrowser';
import { kernel } from '@computesdk/kernel';
import { mosaic } from '../../browser/mosaic-provider.js';
import { notte } from '@computesdk/notte';
import { outcrawl } from '@computesdk/outcrawl';
import { steel } from '@computesdk/steel';
import { styneBrowser } from '@computesdk/styne-browser';
import { tilion } from '@computesdk/tilion';
import type { ConcurrentProviderConfig } from './concurrent-types.js';

/**
 * File-transfer provider configurations.
 *
 * Uses the same 1920x1080 viewport as the concurrency benchmark.
 * Each provider can expose hooks that let the benchmark retrieve downloaded bytes when the remote
 * browser cannot hand them back through playwright:
 *
 *   fetchRemoteFile — read an absolute path from the remote browser's
 *     filesystem. Enables the `cdp` mechanism (Browser.setDownloadBehavior to
 *     a known remote dir, then read the file chromium wrote).
 *   fetchSessionDownloads — list files the provider captured as session
 *     downloads. Enables the `provider-api` mechanism (poll the provider's
 *     own downloads/files API for the file the page triggered).
 *
 * Providers with no hook (outcrawl, styne) can still pass via the
 * `playwright` mechanism; if that fails the download step records a
 * capability result of unsupported rather than failing the task.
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

async function httpJson(url: string, headers: Record<string, string>, redirect: RequestRedirect = 'follow'): Promise<any> {
  const res = await fetch(url, { headers, redirect, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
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

const ANCHOR_API_ORIGIN = 'https://api.anchorbrowser.io';

async function anchorFetchSessionDownloads(sessionId: string): Promise<RetrievedFile[]> {
  const headers = { 'anchor-api-key': process.env.ANCHORBROWSER_API_KEY! };
  const response = await httpJson(
    `${ANCHOR_API_ORIGIN}/v1/sessions/${encodeURIComponent(sessionId)}/downloads`,
    headers,
    'error',
  );
  const files = (response?.data?.items ?? []) as {
    file_link?: string;
    suggested_file_name?: string;
    original_file_name?: string;
  }[];
  const downloads: RetrievedFile[] = [];
  for (const file of files) {
    if (!file.file_link) continue;
    try {
      const url = new URL(file.file_link, ANCHOR_API_ORIGIN);
      if (url.protocol !== 'https:') continue;
      const bytes = url.origin === ANCHOR_API_ORIGIN
        ? await anchorFetchDownload(url, headers)
        : await httpBytes(url.href, {});
      downloads.push({
        name: file.suggested_file_name ?? file.original_file_name ?? 'download',
        bytes,
      });
    } catch { /* the benchmark polls again if the file is still being stored */ }
  }
  return downloads;
}

async function anchorFetchDownload(url: URL, headers: Record<string, string>): Promise<Buffer> {
  // Anchor may redirect to storage. Keep its API key on the API origin.
  const res = await fetch(url, {
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const location = res.headers.get('location');
  if (res.status >= 300 && res.status < 400 && location) {
    const destination = new URL(location, url);
    if (destination.protocol === 'https:') return httpBytes(destination.href, {});
  }
  if (!res.ok) throw new Error(`Anchor download returned HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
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
      recording: false,
      viewport: VIEWPORT,
    },
    fetchSessionDownloads: anchorFetchSessionDownloads,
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
];
