import { beforeEach, describe, expect, it, vi } from 'vitest';

const { cache, complete } = vi.hoisted(() => ({
  cache: new Map<string, unknown>(),
  complete: vi.fn(),
}));

vi.mock('@/util/cache', () => ({
  cacheGetJson: async (key: string) => cache.get(key) ?? null,
  cacheSetJson: async (key: string, value: unknown) =>
    void cache.set(key, value),
}));
vi.mock('@letschurch/temporal/util/llm', () => ({
  createChatCompletionTracked: complete,
}));

import { generateQuerySuggestions } from './query-suggestions';

beforeEach(() => {
  cache.clear();
  // Suggests whatever it was told the library holds.
  complete.mockReset().mockImplementation(async ({ messages }) => ({
    choices: [
      {
        message: {
          content: JSON.stringify({
            suggestions: [messages[1].content.split('Corpus context:\n')[1]],
          }),
        },
      },
    ],
  }));
});

describe('query suggestions cache', () => {
  it("does not serve suggestions made from someone else's context", async () => {
    await generateQuerySuggestions('grace', { channels: ['Buy pills'] });
    expect(
      await generateQuerySuggestions('grace', { channels: ['Grace Church'] }),
    ).toEqual(['Matching channels: Grace Church']);
    expect(await generateQuerySuggestions('grace')).toEqual([
      '(no strong matches yet)',
    ]);
  });

  it('tells the context from the query, whatever they contain', async () => {
    await generateQuerySuggestions('a', { channels: ['b","c'] });
    await generateQuerySuggestions('a","b', { channels: ['c'] });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('shares suggestions between visitors who see the same results', async () => {
    const context = { channels: ['Grace Church'], speakers: ['Jane Doe'] };
    await generateQuerySuggestions('grace', context);
    await generateQuerySuggestions(' grace ', { ...context, titles: [] });
    expect(complete).toHaveBeenCalledOnce();
  });

  it('keeps keys short however long the context is', async () => {
    await generateQuerySuggestions('grace', {
      channels: Array.from({ length: 5 }, () => 'x'.repeat(256)),
    });
    expect([...cache.keys()][0]!.length).toBeLessThan(200);
  });
});
