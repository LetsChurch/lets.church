// @vitest-environment node
import { AsyncLocalStorage } from 'node:async_hooks';

import { afterEach, expect, it, vi } from 'vitest';

const incoming = vi.hoisted(() => ({
  request: (): Request => new Request('http://x'),
}));
vi.mock('@tanstack/react-start', () => ({
  createIsomorphicFn: () => ({
    client: () => ({ server: (run: unknown) => run }),
  }),
}));
vi.mock('@tanstack/react-start/server', () => ({
  getRequest: () => incoming.request(),
}));

import { getContext } from './react';

afterEach(() => {
  vi.unstubAllGlobals();
});

it("never sends one visitor's calls with another's session", async () => {
  const visitor = new AsyncLocalStorage<string>();
  incoming.request = () =>
    new Request('http://x', { headers: { cookie: visitor.getStore() ?? '' } });
  // Answers each call with the cookie it came with.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit) => {
      const { cookie } = options.headers as Record<string, string>;
      const calls = new URL(url).pathname.split(',').length;
      return Response.json(
        Array.from({ length: calls }, () => ({
          result: { data: { json: cookie } },
        })),
      );
    }),
  );
  const load = (cookie: string) =>
    visitor.run(cookie, () =>
      getContext().trpcClient.common.getCurrentUser.query(),
    );

  await expect(
    Promise.all([load('a=1'), load('b=2'), load('')]),
  ).resolves.toEqual(['a=1', 'b=2', undefined]);
});
