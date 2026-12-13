import { beforeEach, describe, expect, test, vi } from 'vitest';

const execa = vi.hoisted(() => vi.fn(async () => ({ stdout: '' })));
vi.mock('execa', () => ({ execa }));

const { concatThumbs } = await import('./images');

describe('concatThumbs', () => {
  beforeEach(() => execa.mockClear());

  test('shrinks each frame to fit before stacking them', async () => {
    await concatThumbs('/work', ['a.jpg', 'b.jpg']);

    // Five full-size frames of a vertical 4K video (2160x3840) would stack
    // to 19,200 px, past ImageMagick's 16KP height limit.
    expect(execa).toHaveBeenCalledWith(
      'convert',
      ['a.jpg', 'b.jpg', '-resize', '1920x1920>', '-append', 'hovernail.jpg'],
      { cwd: '/work' },
    );
  });
});
