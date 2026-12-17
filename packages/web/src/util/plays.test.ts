import { expect, it, vi } from 'vitest';

vi.mock('@letschurch/db', () => ({ PLAY_SECONDS: 10, UploadView: {} }));

import { secondsForPlay } from './plays';

it('asks for nearly all of a clip too short for ten seconds', () => {
  expect([null, 0, 3600, 10, 8, 1.2].map(secondsForPlay)).toEqual([
    10, 10, 10, 10, 7, 1,
  ]);
});
