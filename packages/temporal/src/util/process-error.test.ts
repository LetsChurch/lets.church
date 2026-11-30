import { describe, expect, test } from 'vitest';

import { compactProcessError } from './process-error';

const processError = (stderr: string, extra: object = {}) =>
  Object.assign(
    new Error(`Command failed with exit code 69: ffmpeg\n\n${stderr}`),
    {
      shortMessage: 'Command failed with exit code 69: ffmpeg',
      stderr,
      ...extra,
    },
  );

describe('compactProcessError', () => {
  test('keeps the headline and the end of stderr, small enough to report', () => {
    const stderr = [
      ...Array.from(
        { length: 50_000 },
        (_, i) => `[h264 @ 0x1] illegal reordering_of_pic_nums_idc ${i}`,
      ),
      '[Parsed_showinfo_1 @ 0x2] n: 3 pts: 15',
      'Conversion failed!',
    ].join('\n');
    expect(stderr.length).toBeGreaterThan(2_000_000);

    const err = compactProcessError(processError(stderr)) as Error;

    expect(err.message.length).toBeLessThan(5_000);
    expect(err.message).toMatch(/^Command failed with exit code 69: ffmpeg\n/);
    expect(err.message).toMatch(/Conversion failed!$/);
    expect(err.message).not.toContain('showinfo');
    expect(err).not.toHaveProperty('stderr');
  });

  test('leaves other errors and cancellations alone', () => {
    const plain = new Error('boom');
    expect(compactProcessError(plain)).toBe(plain);
    const canceled = processError('x', { isCanceled: true });
    expect(compactProcessError(canceled)).toBe(canceled);
  });
});
