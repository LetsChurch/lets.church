import { beforeEach, describe, expect, it, vi } from 'vitest';

const { cacheGetJson, createChatCompletionTracked } = vi.hoisted(() => ({
  cacheGetJson: vi.fn(),
  createChatCompletionTracked: vi.fn(),
}));

vi.mock('@/util/cache', () => ({ cacheGetJson, cacheSetJson: vi.fn() }));
vi.mock('@letschurch/temporal/util/llm', () => ({
  createChatCompletionTracked,
  OPENROUTER_SEARCH_PARSE_MODEL: 'test',
}));

import { parseSearchQuery } from './parse-query';

const now = new Date('2026-12-29T12:00:00Z');

/** The cache key a parse is looked up under. */
async function keyOf(query: string, candidateChannels: Array<string>) {
  await parseSearchQuery(query, { now, candidateChannels });
  return cacheGetJson.mock.calls.at(-1)?.[0] as string;
}

describe('parseSearchQuery cache key', () => {
  beforeEach(() => {
    // Any cached parse ends the call at the lookup.
    cacheGetJson.mockReset().mockResolvedValue({});
  });

  it('tells channel names from the query, whatever they contain', async () => {
    // Both come from the request, so one must not be able to pose as the other.
    const real = await keyOf('John 3:16 sermons', ['Grace']);
    expect(await keyOf('16 sermons', ['Grace:John 3'])).not.toBe(real);
    expect(await keyOf('16 sermons', ['grace:john 3'])).not.toBe(
      await keyOf('john 3:16 sermons', ['Grace']),
    );
    expect(await keyOf('q', ['a|b'])).not.toBe(await keyOf('q', ['a', 'b']));
  });

  it('ignores the order, case and spacing of the channel names', async () => {
    expect(await keyOf('grace', ['B ', 'a'])).toBe(
      await keyOf('grace', ['A', 'b']),
    );
  });
});
