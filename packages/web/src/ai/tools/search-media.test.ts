import { beforeEach, describe, expect, it, vi } from 'vitest';

const { hasOriginalMatch, runMediaHybridSearch } = vi.hoisted(() => ({
  hasOriginalMatch: vi.fn(),
  runMediaHybridSearch: vi.fn(),
}));
vi.mock('@letschurch/opensearch', () => ({
  hasOriginalMatch,
  runMediaHybridSearch,
}));
vi.mock('@letschurch/db', () => ({ db: {} }));
vi.mock('@/util/query-embed', () => ({
  getQueryEmbeddingCached: async () => [1],
}));

const { runAgentMediaSearch } = await import('./search-media');

describe('hasOriginalMatch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    runMediaHybridSearch.mockResolvedValue({ hits: [], total: 0 });
  });
  const search = () =>
    runAgentMediaSearch({ query: 'kyrios', speakerNames: ['James White'] });

  it('asks only when called, about the speakers that were searched', async () => {
    hasOriginalMatch.mockResolvedValue(false);
    const result = await search();
    expect(hasOriginalMatch).not.toHaveBeenCalled();
    expect(await result.hasOriginalMatch()).toBe(false);
    expect(hasOriginalMatch).toHaveBeenCalledWith(
      expect.objectContaining({
        lexicalText: 'kyrios',
        paragraphSpeakers: ['James White'],
      }),
    );
  });

  it('leaves the answer to the next check when the index fails', async () => {
    hasOriginalMatch.mockRejectedValue(new Error('timed out'));
    expect(await (await search()).hasOriginalMatch()).toBe(true);
  });
});
