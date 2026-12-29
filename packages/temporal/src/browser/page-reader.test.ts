import { beforeEach, describe, expect, test, vi } from 'vitest';

const connectOverCDP = vi.hoisted(() => vi.fn());
vi.mock('playwright', () => ({ chromium: { connectOverCDP } }));
vi.mock('../util/import/safe-url', () => ({
  assertPublicUrl: vi.fn(async (url: string) => {
    if (url.includes('internal')) throw new Error('blocked');
    return new URL(url);
  }),
}));

const { createPageReader, MAX_PAGE_CHARS, toReadPage } =
  await import('./page-reader');

const LONG = 'Hello '.repeat(50);
let drawn: (string | Error)[] = [];
const PAGE = { url: 'https://a.org/', status: 200 };

describe('toReadPage', () => {
  test('tidies text, and keeps one http(s) link per page', () => {
    const page = toReadPage({
      ...PAGE,
      title: ' A\n church ',
      text: ' Hello   there \n\n\n friend ',
      links: [
        { text: ' About\nus ', url: 'https://a.org/about#team' },
        { text: 'Again', url: 'https://a.org/about' },
        { text: 'Script', url: 'javascript:alert(1)' },
        null,
      ],
    });
    expect(page.title).toBe('A church');
    expect(page.text).toBe('Hello there\nfriend');
    expect(page.links).toEqual([
      { text: 'About us', url: 'https://a.org/about' },
    ]);
  });

  test('survives a page that returns junk or far too much', () => {
    expect(toReadPage({ ...PAGE, status: 'x' })).toEqual({
      url: 'https://a.org/',
      status: null,
      title: '',
      text: '',
      truncated: false,
      links: [],
    });
    expect(toReadPage({ ...PAGE, text: 5, links: 'x' }).links).toEqual([]);
    const long = toReadPage({ ...PAGE, text: 'a'.repeat(MAX_PAGE_CHARS + 1) });
    expect(long.text).toHaveLength(MAX_PAGE_CHARS);
    expect(long.truncated).toBe(true);
    const url = `https://a.org/${'a'.repeat(5_000)}`;
    expect(toReadPage({ url }).url).toBe('https://a.org');
    // Never credited to the address we asked for, which may have redirected.
    expect(() => toReadPage(null)).toThrow();
    expect(() => toReadPage({ url: 'about:blank' })).toThrow();
  });
});

describe('createPageReader', () => {
  const closeHosted = vi.fn(async () => undefined);
  const open = vi.fn(async () => ({
    cdpUrl: 'wss://browser.test/?token=secret',
    close: closeHosted,
  }));
  const provider = { id: 'test', isConfigured: () => true, open };

  beforeEach(() => {
    vi.clearAllMocks();
    drawn = [];
    const evaluate = () => {
      const next = drawn.shift() ?? LONG;
      if (next instanceof Error) throw next;
      return { result: { value: { ...PAGE, text: next } } };
    };
    const cdp = {
      send: async (method: string) =>
        method === 'Runtime.evaluate'
          ? evaluate()
          : {
              'Page.getFrameTree': { frameTree: { frame: { id: 'f' } } },
              'Page.createIsolatedWorld': { executionContextId: 1 },
            }[method],
      detach: async () => undefined,
    };
    const page = {
      goto: async () => undefined,
      waitForLoadState: async () => undefined,
      context: () => ({ newCDPSession: async () => cdp }),
      // Where a hostile page goes once it has been read.
      url: () => 'https://real-church.org/',
      close: async () => undefined,
    };
    connectOverCDP.mockResolvedValue({
      isConnected: () => true,
      contexts: () => [{ newPage: async () => page }],
      close: async () => undefined,
    });
  });

  test('shares one browser between reads and stops it', async () => {
    const reader = createPageReader(provider);
    await Promise.all([
      reader.read('https://a.org'),
      reader.read('https://a.org/b'),
    ]);
    await reader.close();
    expect(open).toHaveBeenCalledTimes(1);
    expect(closeHosted).toHaveBeenCalledTimes(1);
  });

  test('waits for a page to draw its text', async () => {
    drawn = ['', 'Loading'];
    const page = await createPageReader(provider).read('https://a.org');
    expect(page.text).toBe(LONG.trim());
  });

  test('reads the page that follows a bot check or redirect', async () => {
    drawn = ['Just a moment…', new Error('Cannot find context')];
    const page = await createPageReader(provider).read('https://a.org');
    expect(page).toMatchObject({ ...PAGE, text: LONG.trim() });
  });

  test('replaces a browser that died', async () => {
    const reader = createPageReader(provider);
    await reader.read('https://a.org');
    const alive = await connectOverCDP.mock.results[0]!.value;
    alive.isConnected = () => false;
    connectOverCDP.mockResolvedValueOnce({
      ...alive,
      isConnected: () => true,
    });
    await reader.read('https://a.org/b');
    await reader.read('https://a.org/c');
    await reader.close();
    expect(open).toHaveBeenCalledTimes(2);
    expect(closeHosted).toHaveBeenCalledTimes(2);
  });

  test('stops asking a vendor that is down', async () => {
    const down = vi.fn(async () => {
      throw new Error('down');
    });
    const reader = createPageReader({ ...provider, open: down });
    for (let i = 0; i < 4; i += 1) {
      await expect(reader.read('https://a.org')).rejects.toThrow();
    }
    expect(down).toHaveBeenCalledTimes(2);
  });

  test('gives up on a stalled browser when aborted', async () => {
    connectOverCDP.mockResolvedValue({
      isConnected: () => true,
      contexts: () => [{ newPage: () => new Promise(() => undefined) }],
      close: async () => undefined,
    });
    const controller = new AbortController();
    const reader = createPageReader(provider, controller.signal);
    const read = reader.read('https://a.org');
    setTimeout(() => controller.abort(new Error('too slow')), 10);
    await expect(read).rejects.toThrow('too slow');
    await reader.close();
    expect(closeHosted).toHaveBeenCalledTimes(1);
  });

  test('never starts a browser for an internal address, or for no reads', async () => {
    const reader = createPageReader(provider);
    await expect(reader.read('http://internal/')).rejects.toThrow('blocked');
    await reader.close();
    expect(open).not.toHaveBeenCalled();
  });

  test('stops a browser it cannot reach, without leaking its URL', async () => {
    connectOverCDP.mockRejectedValue(
      new Error('wss://browser.test/?token=secret'),
    );
    const error = await createPageReader(provider)
      .read('https://a.org')
      .catch((e: Error) => e);
    expect(String(error)).toContain('Could not connect');
    expect(String(error)).not.toContain('secret');
    expect(closeHosted).toHaveBeenCalledTimes(1);
  });
});
