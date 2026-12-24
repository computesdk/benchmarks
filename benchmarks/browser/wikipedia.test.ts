import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import type { TaskContext } from '@benchsdk/runner';
import {
  clickFirstWikipediaArticleLink,
  findVisibleArticleLinkInPage,
  firstWikipediaArticleLink,
  isArticleLink,
  seedWikipediaCookie,
  WIKIPEDIA_ARTICLE_LINK_SELECTOR,
} from './wikipedia.js';
import { firstArticleLink, runActionLoop as runNativeActionLoop } from '../stealth/browser/playwright-workload.js';
import type { ConcurrentProviderConfig } from '../stealth/browser/concurrent-types.js';

// One round is sufficient to exercise the barrier, measurement, and cleanup.
process.env.CONCURRENT_ROUNDS_PER_LEVEL = '1';
process.env.CONCURRENT_LEVEL_COOLDOWN_MS = '0';
const originalSlug = process.env.BENCHMARK_SLUG;
process.env.BENCHMARK_SLUG = '';
const shared = await import('../stealth/browser/browser-concurrency.bench.js');
const publicEntry = await import('./browser-concurrent.bench.js');
if (originalSlug === undefined) delete process.env.BENCHMARK_SLUG;
else process.env.BENCHMARK_SLUG = originalSlug;

test('public concurrency uses the shared task and a nonempty default slug', () => {
  assert.equal(publicEntry.task, shared.task);
  assert.equal(publicEntry.config.benchmarkSlug, 'browser-concurrency');
});

const VALID_ARTICLE_HREFS = [
  '/wiki/Poland',
  '/wiki/Poland#History',
  '//en.wikipedia.org/wiki/Poland',
  'https://en.wikipedia.org/wiki/Poland',
  'http://en.wikipedia.org/wiki/Poland',
  'https://en.wikipedia.org/wiki/Foo/Bar',
];

const INVALID_ARTICLE_HREFS: Array<string | null> = [
  null,
  '',
  '#section',
  '/wiki/',
  '/wiki/#section',
  '/wiki/File:Wiki_letter_w.svg',
  '/wiki/File%3AWiki_letter_w.svg',
  '/wiki/Help:Contents',
  '/wiki/Special:Random',
  '/wiki/Poland?action=edit',
  'https://foundation.wikimedia.org/wiki/Maps_Terms_of_Use',
  '//foundation.wikimedia.org/wiki/Maps_Terms_of_Use',
  'https://en.wiktionary.org/wiki/torren',
  'https://commons.wikimedia.org/wiki/Main_Page',
  'https://fr.wikipedia.org/wiki/Paris',
  'https://example.com/wiki/Article',
  'https://en.wikipedia.org:8443/wiki/Poland',
  'https://user:pass@en.wikipedia.org/wiki/Poland',
  'javascript:void("/wiki/Poland")',
  '/wiki/%E0%A4%A',
  '/wiki/../w/index.php',
];

test('isArticleLink only accepts English Wikipedia article URLs without namespaces', () => {
  for (const valid of VALID_ARTICLE_HREFS) {
    assert.equal(isArticleLink(valid), true, `expected valid article link: ${valid}`);
  }
  for (const invalid of INVALID_ARTICLE_HREFS) {
    assert.equal(isArticleLink(invalid), false, `expected rejected link: ${String(invalid)}`);
  }
});

interface FakeAnchor {
  href: string | null;
  visible?: boolean;
  display?: string;
  visibility?: string;
  width?: number;
  height?: number;
  checkVisibilityResult?: boolean;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { width: number; height: number };
  checkVisibility(): boolean;
}

function fakeAnchor(href: string | null, opts: Partial<FakeAnchor> = {}): FakeAnchor {
  const visible = opts.visible ?? true;
  return {
    href,
    display: opts.display ?? (visible ? 'inline' : 'none'),
    visibility: opts.visibility ?? 'visible',
    width: opts.width ?? (visible ? 40 : 0),
    height: opts.height ?? (visible ? 16 : 0),
    checkVisibilityResult: opts.checkVisibilityResult ?? visible,
    getAttribute(name: string) {
      return name === 'href' ? href : null;
    },
    getBoundingClientRect() {
      return { width: this.width!, height: this.height! };
    },
    checkVisibility() {
      return this.checkVisibilityResult!;
    },
  };
}

function evalInFakeDom<T>(
  anchors: FakeAnchor[],
  fn: (selector: string) => T,
  selector: string,
): T {
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelectorAll: (sel: string) => {
        assert.equal(sel, WIKIPEDIA_ARTICLE_LINK_SELECTOR);
        return anchors;
      },
      createRange: () => ({
        selectNodeContents: () => {},
        getBoundingClientRect: () => ({ width: 40, height: 16 }),
      }),
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      getComputedStyle: (el: FakeAnchor) => ({
        display: el.display ?? 'inline',
        visibility: el.visibility ?? 'visible',
      }),
    },
  });
  try {
    return fn(selector);
  } finally {
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDocument });
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
  }
}

test('in-page link filter accepts exactly the hrefs isArticleLink accepts', () => {
  for (const href of [...VALID_ARTICLE_HREFS, ...INVALID_ARTICLE_HREFS]) {
    const anchor = fakeAnchor(href);
    const result = evalInFakeDom(
      [anchor],
      findVisibleArticleLinkInPage as unknown as (selector: string) => FakeAnchor | null,
      WIKIPEDIA_ARTICLE_LINK_SELECTOR,
    );
    assert.equal(result !== null, isArticleLink(href), `in-page filter and isArticleLink disagree on ${String(href)}`);
  }
});

test('firstArticleLink selects the first visible English Wikipedia article in a single evaluateHandle', async () => {
  const mapCredit = fakeAnchor('https://foundation.wikimedia.org/wiki/Maps_Terms_of_Use');
  const wiktionary = fakeAnchor('https://en.wiktionary.org/wiki/torren');
  const fileLink = fakeAnchor('/wiki/File:Map.svg');
  const encodedNamespace = fakeAnchor('/wiki/File%3AMap.svg');
  const hiddenInfobox = fakeAnchor('/wiki/Denmark', {
    display: 'inline',
    width: 0,
    height: 0,
    checkVisibilityResult: false,
  });
  const visibilityHidden = fakeAnchor('/wiki/Hidden', { visibility: 'hidden' });
  const queryLink = fakeAnchor('/wiki/Poland?action=edit');
  const malformedEscape = fakeAnchor('/wiki/%E0%A4%A');
  const firstVisibleArticle = fakeAnchor('/wiki/Poland');
  const secondVisibleArticle = fakeAnchor('/wiki/Germany');

  let evaluateCalls = 0;
  let waitCalls = 0;
  const page = {
    waitForSelector: async () => {
      waitCalls++;
      return {};
    },
    evaluateHandle: async <Arg>(fn: (arg: Arg) => HTMLAnchorElement | null, arg: Arg) => {
      evaluateCalls++;
      const matched = evalInFakeDom(
        [
          mapCredit,
          wiktionary,
          fileLink,
          encodedNamespace,
          hiddenInfobox,
          visibilityHidden,
          queryLink,
          malformedEscape,
          firstVisibleArticle,
          secondVisibleArticle,
        ],
        fn as unknown as (selector: string) => FakeAnchor | null,
        arg as unknown as string,
      );
      return {
        asElement: () => matched,
        dispose: async () => {},
      };
    },
    $$: async () => {
      throw new Error('page.$$ must not be called');
    },
  } as unknown as Parameters<typeof firstArticleLink>[0];

  const picked = await firstArticleLink(page);
  assert.equal(picked, firstVisibleArticle);
  assert.equal(evaluateCalls, 1, 'finds link in a single evaluateHandle round trip');
  assert.equal(waitCalls, 0, 'skips waitForSelector when an eligible link is already present');
});

test('firstWikipediaArticleLink waits for a visible /wiki/ link before retrying and fails fast if none is eligible', async () => {
  const visibleArticle = fakeAnchor('/wiki/Poland');
  let evaluateCalls = 0;
  let disposedNullHandles = 0;
  let waitedSelector = '';
  let waitedHandleDisposed = false;

  const delayedPage = {
    evaluateHandle: async <Arg>(fn: (arg: Arg) => HTMLAnchorElement | null, arg: Arg) => {
      evaluateCalls++;
      const anchors = evaluateCalls === 1 ? [] : [fakeAnchor('/wiki/File:Map.svg'), visibleArticle];
      const matched = evalInFakeDom(
        anchors,
        fn as unknown as (selector: string) => FakeAnchor | null,
        arg as unknown as string,
      );
      return {
        asElement: () => matched,
        dispose: async () => {
          if (!matched) disposedNullHandles++;
        },
      };
    },
    waitForSelector: async (selector: string) => {
      waitedSelector = selector;
      return {
        dispose: async () => {
          waitedHandleDisposed = true;
        },
      };
    },
  };

  const picked = await firstWikipediaArticleLink(delayedPage);
  assert.equal(picked, visibleArticle);
  assert.equal(evaluateCalls, 2);
  assert.equal(disposedNullHandles, 1);
  assert.equal(waitedSelector, `${WIKIPEDIA_ARTICLE_LINK_SELECTOR}:visible`);
  assert.equal(waitedHandleDisposed, true);

  let missingEvaluateCalls = 0;
  const missingPage = {
    evaluateHandle: async <Arg>(fn: (arg: Arg) => HTMLAnchorElement | null, arg: Arg) => {
      missingEvaluateCalls++;
      const matched = evalInFakeDom(
        [fakeAnchor('/wiki/File:Map.svg'), fakeAnchor('/wiki/Hidden', { visible: false })],
        fn as unknown as (selector: string) => FakeAnchor | null,
        arg as unknown as string,
      );
      return {
        asElement: () => matched,
        dispose: async () => {},
      };
    },
    waitForSelector: async () => ({}),
  };

  await assert.rejects(
    firstWikipediaArticleLink(missingPage),
    /No visible same-origin article body link found on page/,
  );
  assert.equal(missingEvaluateCalls, 2);
});

test('clickFirstWikipediaArticleLink disposes its handle only if clicking fails', async () => {
  let disposedOnSuccess = 0;
  let clicked = 0;
  await clickFirstWikipediaArticleLink({
    evaluateHandle: async () => ({
      asElement: () => ({
        click: async () => { clicked++; },
        dispose: async () => { disposedOnSuccess++; },
      }),
      dispose: async () => {},
    }),
    waitForSelector: async () => ({}),
  });
  assert.equal(clicked, 1);
  assert.equal(disposedOnSuccess, 0);

  let disposedOnFailure = 0;
  await assert.rejects(
    clickFirstWikipediaArticleLink({
      evaluateHandle: async () => ({
        asElement: () => ({
          click: async () => { throw new Error('click failed'); },
          dispose: async () => { disposedOnFailure++; },
        }),
        dispose: async () => {},
      }),
      waitForSelector: async () => ({}),
    }),
    /click failed/,
  );
  assert.equal(disposedOnFailure, 1);
});

test('native action loop skips remaining actions when clicked-page waitForSelector fails', async () => {
  let headingWaits = 0;
  let headingReads = 0;
  let screenshots = 0;
  let goBacks = 0;
  const page = {
    on: () => page,
    off: () => page,
    mainFrame: () => ({}),
    url: () => 'https://en.wikipedia.org/wiki/Poland',
    title: async () => 'Too Many Requests',
    goto: async () => ({ status: () => 200 }),
    waitForSelector: async (selector: string) => {
      if (selector === '#firstHeading') {
        headingWaits++;
        if (headingWaits % 2 === 0) throw new Error('HTTP 429');
      }
      return {};
    },
    screenshot: async () => { screenshots++; return Buffer.alloc(0); },
    textContent: async (selector: string) => {
      if (selector === '#firstHeading') headingReads++;
      return 'Fixture';
    },
    evaluateHandle: async () => ({
      asElement: () => ({ click: async () => {} }),
      dispose: async () => {},
    }),
    $$: async () => { throw new Error('page.$$ must not be called'); },
    goBack: async () => { goBacks++; },
  } as unknown as Parameters<typeof runNativeActionLoop>[0];

  const actions: Parameters<typeof runNativeActionLoop>[2] = [];
  await runNativeActionLoop(page, 'https://en.wikipedia.org/wiki/Start', actions);
  // 5 loops x (1 heading read before click; 0 after failed Action 6)
  assert.equal(headingReads, 5);
  assert.equal(screenshots, 5);
  assert.equal(goBacks, 0);
  const firstLoop = actions.slice(0, 10);
  assert.equal(firstLoop[5].success, false);
  for (const idx of [6, 7, 8, 9]) {
    assert.equal(firstLoop[idx].success, false);
    assert.equal(firstLoop[idx].error, 'skipped: clicked page waitForSelector failed');
  }
});

test('cookie setup reports errors and bounds an unresponsive cookie jar', async t => {
  await assert.rejects(seedWikipediaCookie({ addCookies: async () => { throw 'CDP disconnected'; } }),
    /Wikipedia cookie setup failed: CDP disconnected/);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = seedWikipediaCookie({ addCookies: () => new Promise(() => {}) });
  const rejected = assert.rejects(pending, /Wikipedia cookie setup failed: Wikipedia cookie setup timed out/);
  t.mock.timers.tick(5_000);
  await rejected;
});

for (const failSetup of [false, true]) {
  test(`concurrency ${failSetup ? 'aborts and cleans up after cookie failure' : 'prepares every session before the action barrier'}`, async t => {
    const sessions = 5;
    let created = 0;
    let prepared = 0;
    let closed = 0;
    let navigated = 0;
    const destroyed = new Set<string>();
    const steps: string[] = [];
    // A virtual clock makes exclusion of cookie setup from totalMs exact.
    let clock = 0;
    const cookieSetupCostMs = 10_000;
    t.mock.method(performance, 'now', () => ++clock);
    t.mock.method(chromium, 'connectOverCDP', async (url: string) => {
      const index = Number(url.split('/').at(-1));
      let hasCookie = false;
      const context = {
        addCookies: async (cookies: Parameters<BrowserContext['addCookies']>[0]) => {
          // Different completion times expose a missing all-context barrier.
          await delay(index);
          clock += cookieSetupCostMs;
          assert.equal(navigated, 0, 'cookie installation sends no warm-up request');
          if (failSetup && index === 2) throw new Error('Cookie jar unavailable');
          assert.equal(cookies[0].domain, '.wikipedia.org');
          hasCookie = true;
          prepared++;
        },
        pages: () => [page],
      };
      const page = {
        context: () => context,
        on: () => page, off: () => page,
        goto: async () => {
          assert.equal(hasCookie, true, 'first navigation has a cookie');
          assert.equal(prepared, sessions, 'all contexts are ready before any action');
          navigated++;
        },
        waitForSelector: async () => ({}),
        screenshot: async () => Buffer.alloc(0),
        textContent: async () => 'Fixture',
        evaluateHandle: async () => ({
          asElement: () => ({ click: async () => {} }),
          dispose: async () => {},
        }),
        $$: async () => { throw new Error('page.$$ must not be called'); },
        goBack: async () => {},
      };
      return { contexts: () => [context], close: async () => { closed++; } } as unknown as Browser;
    });
    const ctx = {
      participant: {
        name: `cookie-barrier-${failSetup}`, requiredEnvVars: [],
        createBrowserProvider: () => ({ session: {
          create: async () => {
            const sessionId = String(created++);
            return { sessionId, connectUrl: `http://fixture/${sessionId}` };
          },
          destroy: async (id: string) => { destroyed.add(id); },
        } }),
      },
      taskIndex: 0, phase: 'c5',
      step: async (name: string, fn: () => unknown) => { steps.push(name); return fn(); },
      measure: () => {}, log: () => {},
    } as unknown as TaskContext<ConcurrentProviderConfig>;
    if (failSetup) {
      await assert.rejects(Promise.resolve(shared.task(ctx)), /Wikipedia cookie setup failed: Cookie jar unavailable/);
      assert.equal(navigated, 0);
      assert.equal(steps.some(name => name.startsWith('actions-')), false);
    } else {
      const result = await shared.task(ctx);
      assert.ok(result);
      assert.equal(result.data?.sessionsAlive, sessions);
      assert.ok(navigated >= sessions);
      const rounds = result.data?.rounds as Array<{ totalMs: number }>;
      assert.ok(rounds[0].totalMs < cookieSetupCostMs * sessions,
        'cookie setup is excluded even as ordinary action bookkeeping changes');
    }
    assert.equal(prepared, failSetup ? sessions - 1 : sessions);
    assert.equal(closed, sessions, 'every CDP connection is closed');
    assert.equal(destroyed.size, sessions, 'every provider session is destroyed');
  });
}

for (const failSetup of [false, true]) {
  test(`native throughput ${failSetup ? 'cleans up after cookie failure' : 'seeds before its 50 measured actions'}`, async t => {
    const { chromium: native } = await import('playwright-native-core');
    const { playwrightProviders } = await import('../stealth/browser/playwright-providers.js');
    // Satisfy import-time preflight only; this test uses a local stub provider.
    for (const participant of playwrightProviders) {
      for (const name of participant.requiredEnvVars) {
        if (!process.env[name]) {
          const previous = process.env[name];
          process.env[name] = 'fixture';
          t.after(() => {
            if (previous === undefined) delete process.env[name];
            else process.env[name] = previous;
          });
        }
      }
    }
    const { task } = await import('../stealth/browser/browser-playwright-throughput.bench.js');
    let prepared = false;
    let contextClosed = false;
    let browserClosed = false;
    let released = false;
    let navigations = 0;
    const steps: string[] = [];
    const context = {
      addCookies: async () => {
        assert.equal(navigations, 0);
        if (failSetup) throw new Error('Cookie jar unavailable');
        prepared = true;
      },
      newPage: async () => page,
      setDefaultTimeout: () => {}, setDefaultNavigationTimeout: () => {},
      close: async () => { contextClosed = true; },
    };
    const page = {
      context: () => context,
      on: () => page, off: () => page,
      goto: async () => { assert.ok(prepared); navigations++; return { status: () => 200 }; },
      waitForSelector: async () => ({}), screenshot: async () => Buffer.alloc(0),
      textContent: async () => 'Fixture', goBack: async () => {},
      evaluateHandle: async () => ({
        asElement: () => ({ click: async () => {} }),
        dispose: async () => {},
      }),
      $$: async () => { throw new Error('page.$$ must not be called'); },
    };
    t.mock.method(native, 'connect', async () => ({
      version: () => 'fixture', newContext: async () => context,
      close: async () => { browserClosed = true; },
    }));
    const ctx = {
      participant: {
        name: `native-cookie-${failSetup}`, requiredEnvVars: [],
        session: () => ({
          metadata: {}, provision: async () => ({ endpoint: 'http://fixture', headers: {} }),
          cleanup: async () => { released = true; },
        }),
      },
      taskIndex: 0,
      step: async (name: string, fn: () => unknown) => {
        steps.push(name);
        if (name === 'actions') assert.ok(prepared);
        return fn();
      },
      measure: () => {}, log: () => {},
    } as unknown as Parameters<typeof task>[0];
    if (failSetup) {
      await assert.rejects(Promise.resolve(task(ctx)), /Wikipedia cookie setup failed: Cookie jar unavailable/);
      assert.equal(steps.includes('actions'), false);
      assert.equal(navigations, 0);
    } else {
      const result = await task(ctx);
      assert.ok(result);
      assert.equal(result.data?.actionsCompleted, 50);
      assert.equal(navigations, 5);
    }
    assert.ok(contextClosed && browserClosed && released);
  });
}
