import { expect, it, vi } from 'vitest';

vi.mock('@letschurch/db', () => ({ db: {}, SearchImpression: {} }));
vi.mock('@/util/jwt', () => ({}));

import { answerImpressions } from './search-impressions';

it('counts a video cited twice in one answer once, with both moments', () => {
  expect(
    answerImpressions([
      { id: 'a', startSeconds: 10 },
      { id: 'b', startSeconds: 5 },
      { id: 'a', startSeconds: 90 },
    ]),
  ).toEqual([
    {
      uploadId: 'a',
      segments: [
        { startSeconds: 10, endSeconds: 10 },
        { startSeconds: 90, endSeconds: 90 },
      ],
    },
    { uploadId: 'b', segments: [{ startSeconds: 5, endSeconds: 5 }] },
  ]);
});
