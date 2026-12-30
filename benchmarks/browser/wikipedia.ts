import type { BrowserContext } from 'playwright-core';
import { withTimeout } from '../src/util/timeout.js';

export const WIKIPEDIA_ARTICLE_LINK_SELECTOR = '#mw-content-text a[href*="/wiki/"]';
const VISIBLE_WIKIPEDIA_ARTICLE_LINK_SELECTOR = `${WIKIPEDIA_ARTICLE_LINK_SELECTOR}:visible`;

interface ArticleLinkHandle<Element> {
  asElement(): Element | null;
  dispose(): Promise<void>;
}

interface ArticleLinkPage<Element> {
  evaluateHandle(
    pageFunction: (selector: string) => HTMLAnchorElement | null,
    arg: string,
  ): Promise<ArticleLinkHandle<Element>>;
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
}

interface ClickableArticleLink {
  click(): Promise<unknown>;
  dispose?: () => Promise<void>;
}

// Serialized into the page by `page.evaluateHandle`, so keep it self-contained
// with no outer closures or nested function declarations. Its href rules copy
// `isArticleLink` by hand; wikipedia.test.ts checks that the two agree.
export function findVisibleArticleLinkInPage(selector: string): HTMLAnchorElement | null {
  const links = document.querySelectorAll<HTMLAnchorElement>(selector);
  for (const link of links) {
    const href = link.getAttribute('href');
    if (!href) continue;
    let url: URL;
    try {
      url = new URL(href, 'https://en.wikipedia.org');
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    if (url.host !== 'en.wikipedia.org' || url.username || url.password) continue;
    if (!url.pathname.startsWith('/wiki/') || url.search) continue;
    const rawTitle = url.pathname.slice('/wiki/'.length);
    if (!rawTitle || rawTitle.includes(':')) continue;
    try {
      const title = decodeURIComponent(rawTitle);
      if (!title || title.includes(':')) continue;
    } catch {
      continue;
    }
    const style = window.getComputedStyle(link);
    if (style.visibility !== 'visible' || style.display === 'none') continue;
    if (style.display === 'contents') {
      const range = document.createRange();
      range.selectNodeContents(link);
      const rect = range.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return link;
      continue;
    }
    if (typeof link.checkVisibility === 'function' && !link.checkVisibility()) continue;
    const rect = link.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return link;
  }
  return null;
}

/**
 * Find the first visible English Wikipedia article link in DOM order using a
 * single in-page evaluation (`evaluateHandle`) that returns at most one
 * `ElementHandle`.
 *
 * Avoids `page.$$` (which materializes 50–500+ remote `ElementHandle`s via
 * `Runtime.getProperties`) and sequential `getAttribute('href')` round trips
 * over CDP, which saturate a single Node.js runner event loop under high
 * concurrency.
 */
export async function firstWikipediaArticleLink<Element extends object>(
  page: ArticleLinkPage<Element>,
): Promise<Element> {
  const findOnce = async (): Promise<Element | null> => {
    const handle = await page.evaluateHandle(findVisibleArticleLinkInPage, WIKIPEDIA_ARTICLE_LINK_SELECTOR);
    const element = handle.asElement();
    if (element) return element;
    await handle.dispose().catch(() => {});
    return null;
  };

  const immediate = await findOnce();
  if (immediate) return immediate;

  const waited = await page.waitForSelector(VISIBLE_WIKIPEDIA_ARTICLE_LINK_SELECTOR, { timeout: 10_000 });
  if (waited && typeof (waited as { dispose?: () => Promise<void> }).dispose === 'function') {
    void (waited as { dispose: () => Promise<void> }).dispose().catch(() => {});
  }

  const found = await findOnce();
  if (found) return found;
  throw new Error('No visible same-origin article body link found on page');
}

/**
 * Select and click the first visible English Wikipedia article link.
 */
export async function clickFirstWikipediaArticleLink<Element extends ClickableArticleLink>(
  page: ArticleLinkPage<Element>,
): Promise<void> {
  const link = await firstWikipediaArticleLink(page);
  try {
    await link.click();
  } catch (err) {
    void link.dispose?.().catch(() => {});
    throw err;
  }
}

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
