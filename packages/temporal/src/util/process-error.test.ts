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

  test('keeps the cause when the end of stderr is statistics', () => {
    const stderr = [
      'Stream mapping:',
      ...Array.from(
        { length: 200 },
        (_, i) =>
          `frame=${i} fps=54 size=N/A time=00:00:${i} speed=2.2x\rframe=${i} fps=54 speed=2.2x`,
      ),
      ...Array.from(
        { length: 1_000 },
        (_, i) =>
          `[hevc @ 0x${i.toString(16)}] Invalid NAL unit ${i}, skipping.`,
      ),
      "[hls @ 0x1] Opening 'VIDEO_480P_0003.m4s.tmp' for writing",
      '[fc#0 @ 0x2] Task finished with error code: -1094995529 (Invalid data found when processing input)',
      ...Array.from(
        { length: 40 },
        (_, i) => `[h264_ama @ 0x3] PSNR MEAN  Y: 75.${i}  U: 99.99  V: 99.99`,
      ),
      'Conversion failed!',
    ].join('\n');

    const err = compactProcessError(processError(stderr)) as Error;

    expect(err.message).toContain(
      '[fc#0 @ 0x2] Task finished with error code: -1094995529 (Invalid data found when processing input)',
    );
    // One line per kind of error, the latest.
    expect(err.message.match(/Invalid NAL unit/g)).toHaveLength(1);
    expect(err.message).toContain('Invalid NAL unit 999,');
    expect(err.message).not.toMatch(/frame=|Opening '/);
    expect(err.message).toMatch(/Conversion failed!$/);
    expect(err.message.length).toBeLessThan(7_000);
  });

  test('trims to whole lines', () => {
    const stderr = Array.from(
      { length: 30 },
      (_, i) => `line ${i} ${'x'.repeat(200)}`,
    ).join('\n');

    const err = compactProcessError(processError(stderr)) as Error;
    const [, ...rest] = err.message.split('\n');

    expect(rest.length).toBeGreaterThan(0);
    for (const line of rest) expect(line).toMatch(/^line \d+ x{200}$/);
    expect(err.message).toContain('line 29 ');
  });

  test('keeps a cause the tail had no room for', () => {
    const stderr = [
      '[fc#0 @ 0x2] Task finished with error code: -1094995529 (Invalid data found when processing input)',
      ...Array.from(
        { length: 29 },
        (_, i) => `[out#0 @ 0x3] summary ${i} ${'x'.repeat(150)}`,
      ),
    ].join('\n');

    const err = compactProcessError(processError(stderr)) as Error;

    expect(err.message).toContain('Task finished with error code');
    expect(err.message).toContain('summary 28 ');
  });

  test('leaves other errors and cancellations alone', () => {
    const plain = new Error('boom');
    expect(compactProcessError(plain)).toBe(plain);
    const canceled = processError('x', { isCanceled: true });
    expect(compactProcessError(canceled)).toBe(canceled);
  });
});
