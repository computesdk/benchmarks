import type { BrowserContext } from 'playwright-core';
import { withTimeout } from '../src/util/timeout.js';

/**
 * Give every Wikipedia session the same cookie state before its first request.
 * Some cloud egress ranges receive HTTP 429 for fresh, cookieless sessions.
 * This only updates the browser's cookie jar; it does not warm DNS, TLS, or HTTP.
 * Call outside measured navigation/action windows.
 */
export async function seedWikipediaCookie(context: Pick<BrowserContext, 'addCookies'>): Promise<void> {
  try {
    await withTimeout(context.addCookies([{
      name: 'WMF-Last-Access-Global',
      // DD-Mon-YYYY in UTC, e.g. 20-Nov-2026.
      value: new Date().toUTCString().slice(5, 16).replaceAll(' ', '-'),
      domain: '.wikipedia.org',
      path: '/',
      secure: true,
      sameSite: 'Lax',
    }]), 5_000, 'Wikipedia cookie setup timed out');
  } catch (error) {
    throw new Error(`Wikipedia cookie setup failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * Returns true if an href points to an English Wikipedia article rather than
 * a namespace page (Help:, File:, Special:) or another Wikimedia project
 * (such as foundation.wikimedia.org/wiki/Maps_Terms_of_Use or en.wiktionary.org).
 */
export function isArticleLink(href: string | null): boolean {
  if (!href) return false;
  let url: URL;
  try {
    url = new URL(href, 'https://en.wikipedia.org');
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.host !== 'en.wikipedia.org' || url.username || url.password) return false;
  if (!url.pathname.startsWith('/wiki/') || url.search) return false;
  const rawTitle = url.pathname.slice('/wiki/'.length);
  if (!rawTitle || rawTitle.includes(':')) return false;
  try {
    const title = decodeURIComponent(rawTitle);
    return title.length > 0 && !title.includes(':');
  } catch {
    return false;
  }
}
