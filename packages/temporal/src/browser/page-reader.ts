import { setTimeout as sleep } from 'node:timers/promises';

import { Semaphore } from 'es-toolkit';
import { chromium, type Browser, type Page } from 'playwright';

import { clipText } from '../util/clip-text';
import { assertPublicUrl } from '../util/import/safe-url';
import logger from '../util/logger';
import type { BrowserProvider, HostedBrowser } from './provider';

const moduleLogger = logger.child({ module: 'temporal/browser/page-reader' });

const NAVIGATION_TIMEOUT_MS = 30_000;
/** The agent asks for many pages at once, too many for a small browser. */
const MAX_OPEN_PAGES = 3;
/** How long to let a page that renders in the browser settle. */
const SETTLE_TIMEOUT_MS = 4_000;
const READ_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_SECONDS = 120;
/** Then stop asking the vendor, and leave the time for web search. */
const MAX_FAILED_STARTS = 2;
export const MAX_PAGE_CHARS = 12_000;
/** Shorter than this, a page may still be drawing itself. */
const ENOUGH_TEXT = 200;
const MAX_URL_CHARS = 2_000;
const MAX_LINKS = 80;
/** Longer ones are trackers, and every link goes to the model each step. */
const MAX_LINK_CHARS = 300;

export type ReadPage = {
  /** Where the browser ended up, after redirects. */
  url: string;
  status: number | null;
  title: string;
  text: string;
  truncated: boolean;
  links: { text: string; url: string }[];
};

export type PageReader = {
  providerId: string;
  read: (url: string) => Promise<ReadPage>;
  close: () => Promise<void>;
};

// Runs in the page, so it's a string: this package has no DOM types.
// The address and status come with the text, from the same document: asked for
// separately, a page could move on to a real church's site in between and have
// its own words credited to it.
const EXTRACT = `(() => ({
  url: String(location.href).slice(0, ${MAX_URL_CHARS + 1}),
  status: performance.getEntriesByType('navigation')[0]?.responseStatus,
  title: String(document.title).slice(0, 1000),
  text: (document.body?.innerText ?? '').slice(0, ${MAX_PAGE_CHARS * 2}),
  links: Array.from(document.querySelectorAll('a[href]'))
    .slice(0, 400)
    .map((a) => ({
      text: (a.innerText || a.getAttribute('aria-label') || '').slice(0, 200),
      url: String(a.href).slice(0, 2000),
    })),
}))()`;

/** What EXTRACT returned, checked and bounded: the page chose all of it. */
export function toReadPage(raw: unknown): ReadPage {
  const { url, status, title, text, links } = (raw ?? {}) as Record<
    string,
    unknown
  >;
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new Error('It did not open as a web page');
  }
  const flat = (typeof text === 'string' ? text : '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
  const seen = new Set<string>();
  const kept: ReadPage['links'] = [];
  for (const link of Array.isArray(links) ? links : []) {
    if (kept.length >= MAX_LINKS) break;
    const url = (link as { url?: unknown } | null)?.url;
    const label = (link as { text?: unknown } | null)?.text;
    if (typeof url !== 'string' || url.length > MAX_LINK_CHARS) continue;
    if (!/^https?:\/\//i.test(url)) continue;
    const key = url.split('#')[0]!;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({
      text:
        typeof label === 'string'
          ? clipText(label.replace(/\s+/g, ' ').trim(), 100)
          : '',
      url: key,
    });
  }
  return {
    // A page can give itself an address megabytes long. Its site is the part
    // that matters.
    url: url.length > MAX_URL_CHARS ? new URL(url).origin : url,
    status: typeof status === 'number' && status > 0 ? status : null,
    title: clipText(
      (typeof title === 'string' ? title : '').replace(/\s+/g, ' ').trim(),
      300,
    ),
    text: clipText(flat, MAX_PAGE_CHARS),
    truncated: flat.length > MAX_PAGE_CHARS,
    links: kept,
  };
}

/**
 * Reads web pages in one hosted browser, started on the first read and shared
 * by the rest. It only ever loads a URL and reads it: there is no way to
 * click, type or run code. Always `close()` it, which ends the vendor's
 * billing.
 */
export function createPageReader(
  provider: BrowserProvider,
  signal?: AbortSignal,
): PageReader {
  let session: Promise<{ hosted: HostedBrowser; browser: Browser }> | null =
    null;

  const slots = new Semaphore(MAX_OPEN_PAGES);

  let failures = 0;

  async function connect() {
    if (failures >= MAX_FAILED_STARTS) {
      throw new Error(`The ${provider.id} browser is unavailable`);
    }
    try {
      const opened = await start();
      failures = 0;
      return opened;
    } catch (error) {
      failures += 1;
      throw error;
    }
  }

  async function start() {
    const hosted = await provider.open({
      idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
      signal,
    });
    try {
      const browser = await chromium.connectOverCDP(hosted.cdpUrl, {
        timeout: NAVIGATION_TIMEOUT_MS,
      });
      return { hosted, browser };
    } catch {
      await stop(hosted);
      // Playwright's message includes the URL it couldn't reach, which holds
      // credentials.
      throw new Error(`Could not connect to the ${provider.id} browser`);
    }
  }

  /** The shared browser, replaced if it has died since the last read. */
  async function liveBrowser(): Promise<Browser> {
    const current = (session ??= connect());
    let open;
    try {
      open = await current;
    } catch (error) {
      // Let the next read try again.
      if (session === current) session = null;
      throw error;
    }
    if (open.browser.isConnected()) return open.browser;
    if (session === current) {
      session = null;
      await stop(open.hosted);
    }
    return (await (session ??= connect())).browser;
  }

  async function stop(hosted: HostedBrowser) {
    try {
      await hosted.close();
    } catch (error) {
      moduleLogger.error(
        { err: error instanceof Error ? error : new Error(String(error)) },
        `Could not stop a ${provider.id} browser; it ends when its idle timeout does`,
      );
    }
  }

  return {
    providerId: provider.id,
    async read(url) {
      signal?.throwIfAborted();
      // The browser is on the vendor's network, but there's no reason to ask
      // it for an internal address either.
      const target = await assertPublicUrl(url);
      const work = async () => {
        await slots.acquire();
        try {
          signal?.throwIfAborted();
          return await readPage(await liveBrowser(), target.href);
        } finally {
          slots.release();
        }
      };
      // Playwright doesn't take a signal, so a stalled browser would otherwise
      // hold the caller past its deadline.
      return signal ? await untilAborted(work(), signal) : await work();
    },
    async close() {
      const open = await session?.catch(() => null);
      if (!open) return;
      session = null;
      await withTimeout(open.browser.close(), CLOSE_TIMEOUT_MS).catch(
        () => undefined,
      );
      await stop(open.hosted);
    },
  };
}

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal) {
  let onAbort = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${ms / 1000}s`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function textLength(raw: unknown): number {
  const text = (raw as { text?: unknown } | undefined)?.text;
  return typeof text === 'string' ? text.trim().length : 0;
}

async function readPage(browser: Browser, url: string): Promise<ReadPage> {
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = await withTimeout(context.newPage(), NAVIGATION_TIMEOUT_MS);
  try {
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: NAVIGATION_TIMEOUT_MS,
    });
    await page
      .waitForLoadState('networkidle', { timeout: SETTLE_TIMEOUT_MS })
      .catch(() => undefined);
    // Some sites (YouTube) go quiet before they've drawn any text. Polled here,
    // not with waitForFunction, which strict content policies block.
    const giveUpAt = Date.now() + SETTLE_TIMEOUT_MS;
    let raw: unknown;
    let settled = false;
    while (!settled) {
      const late = Date.now() > giveUpAt;
      try {
        // It has no timeout of its own, and a page can hang it.
        raw = await withTimeout(extract(page), READ_TIMEOUT_MS);
      } catch (error) {
        // A page that moves on while it's being read throws: read the next.
        if (late && raw === undefined) throw error;
      }
      settled = late || textLength(raw) > ENOUGH_TEXT;
      if (!settled) await sleep(500);
    }
    return toReadPage(raw);
  } finally {
    await withTimeout(page.close(), CLOSE_TIMEOUT_MS).catch(() => undefined);
  }
}

/**
 * Run EXTRACT in an isolated world, where the page can't have replaced the
 * `slice` that keeps it from sending us hundreds of megabytes.
 */
async function extract(page: Page): Promise<unknown> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
    });
    const { result } = await cdp.send('Runtime.evaluate', {
      contextId: executionContextId,
      expression: EXTRACT,
      returnByValue: true,
    });
    return result.value;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}
