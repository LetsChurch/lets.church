import { describe, expect, test, vi } from 'vitest';

vi.mock('@letschurch/db', () => ({}));
vi.mock('@letschurch/opensearch', () => ({}));
// The real module reads API keys from the environment on import.
const EMBED_DIMS = 4;
vi.mock('../../util/llm', () => ({ EMBED_DIMS: 4 }));

const { mediaSummaryFields } = await import('./index-document');

const vector = Array.from({ length: EMBED_DIMS }, () => 0.5);
const withAudio = {
  streams: [{ codec_type: 'video' }, { codec_type: 'audio' }],
};
const silent = JSON.stringify({ streams: [{ codec_type: 'video' }] });

describe('mediaSummaryFields', () => {
  test('encodes both summary vectors when the upload has them', () => {
    const fields = mediaSummaryFields({
      summaryEmbedding: vector,
      searchSummaryEmbedding: vector,
      probe: withAudio,
    });
    expect(fields).toEqual({
      summaryEmbedding: expect.any(String),
      searchSummaryEmbedding: expect.any(String),
    });
  });

  test('skips an upload with audio that has no summary yet', () => {
    expect(
      mediaSummaryFields({
        summaryEmbedding: null,
        searchSummaryEmbedding: null,
        probe: withAudio,
      }),
    ).toBeNull();
  });

  test('skips an upload without a usable probe', () => {
    expect(
      mediaSummaryFields({
        summaryEmbedding: vector,
        searchSummaryEmbedding: null,
        probe: null,
      }),
    ).toBeNull();
  });

  test('indexes a video with no audio track without summary vectors', () => {
    expect(
      mediaSummaryFields({
        summaryEmbedding: null,
        searchSummaryEmbedding: null,
        probe: silent,
      }),
    ).toEqual({});
  });
});
