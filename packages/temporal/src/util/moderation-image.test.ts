import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { middleOf, moderationImages, sampledFrames } from './moderation-image';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'moderation-image-'));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function prepared(image: Buffer): Promise<Buffer[]> {
  const path = join(dir, 'image');
  await writeFile(path, image);
  return moderationImages(path);
}

function solid(
  width: number,
  height: number,
  background: { r: number; g: number; b: number; alpha?: number },
) {
  return sharp({
    create: {
      width,
      height,
      channels: background.alpha === undefined ? 3 : 4,
      background,
    },
  });
}

/** An uncompressed grey TIFF with two pages; sharp can't write one. */
function twoPageTiff(...pages: [width: number, height: number][]) {
  const header = Buffer.from([0x49, 0x49, 42, 0, 0, 0, 0, 0]);
  const parts = [header];
  let offset = header.length;
  // Where to write the offset of the next page's directory.
  let link = { buffer: header, at: 4 };
  for (const [width, height] of pages) {
    const pixels = Buffer.alloc(width * height, 200);
    const tags = [
      [256, width],
      [257, height],
      [258, 8],
      [259, 1],
      [262, 1],
      [273, offset],
      [277, 1],
      [278, height],
      [279, pixels.length],
    ] as const;
    const directory = Buffer.alloc(2 + tags.length * 12 + 4);
    directory.writeUInt16LE(tags.length, 0);
    tags.forEach(([tag, value], i) => {
      directory.writeUInt16LE(tag, 2 + i * 12);
      directory.writeUInt16LE(4, 4 + i * 12);
      directory.writeUInt32LE(1, 6 + i * 12);
      directory.writeUInt32LE(value, 10 + i * 12);
    });
    link.buffer.writeUInt32LE(offset + pixels.length, link.at);
    link = { buffer: directory, at: directory.length - 4 };
    parts.push(pixels, directory);
    offset += pixels.length + directory.length;
  }
  return Buffer.concat(parts);
}

const RED = { r: 255, g: 0, b: 0 };

/** The mean of each colour channel, 0 to 255. */
async function means(image: Buffer) {
  const { channels } = await sharp(image).stats();
  return channels.map((c) => c.mean);
}

describe('moderationImages', () => {
  // Jev rejects the request when a side is outside 280 to 1568 px.
  test.each([
    ['a tiny avatar', 32, 32, 1],
    ['a wide banner', 3000, 60, 2],
    ['a tall strip', 60, 3000, 2],
    ['a large photo', 4000, 3000, 1],
    ['a one-pixel line', 4000, 1, 2],
  ])('fits %s to the size Jev takes, as a JPEG', async (_name, w, h, n) => {
    const images = await prepared(await solid(w, h, RED).png().toBuffer());
    expect(images).toHaveLength(n);
    for (const image of images) {
      const { format, width, height } = await sharp(image).metadata();
      expect(format).toBe('jpeg');
      for (const side of [width, height]) {
        expect(side).toBeGreaterThanOrEqual(280);
        expect(side).toBeLessThanOrEqual(1568);
      }
    }
  });

  test('turns a sideways photo upright', async () => {
    const [image] = await prepared(
      await solid(600, 300, RED)
        .jpeg()
        .withMetadata({ orientation: 6 })
        .toBuffer(),
    );
    const { width, height } = await sharp(image).metadata();
    expect([width, height]).toEqual([300, 600]);
  });

  test('draws a transparent image on white and on black, so white text shows', async () => {
    const images = await prepared(
      await solid(400, 400, { r: 0, g: 0, b: 0, alpha: 0 })
        .composite([
          {
            input: await solid(200, 200, { r: 255, g: 255, b: 255 })
              .png()
              .toBuffer(),
          },
        ])
        .png()
        .toBuffer(),
    );
    expect(images).toHaveLength(2);
    const [onWhite, onBlack] = await Promise.all(images.map(means));
    expect(onWhite?.[0]).toBeGreaterThan(250);
    expect(onBlack?.[0]).toBeGreaterThan(40);
    expect(onBlack?.[0]).toBeLessThan(90);
  });

  test('shows the middle of a very tall picture at full size', async () => {
    const [, middle] = await prepared(
      await solid(400, 6000, { r: 0, g: 0, b: 0 })
        .composite([{ input: await solid(400, 400, RED).png().toBuffer() }])
        .png()
        .toBuffer(),
    );
    const { width, height } = await sharp(middle).metadata();
    expect([width, height]).toEqual([400, 400]);
    expect((await means(middle!))[0]).toBeGreaterThan(200);
  });

  test('screens only the page that is shown of a file that is not an animation', async () => {
    // Its second page is smaller than the first, which only a still can have.
    expect(await prepared(twoPageTiff([900, 100], [50, 50]))).toHaveLength(2);
  });

  test('looks past the first frame of an animation', async () => {
    const frames = await Promise.all(
      [0, 0, 0, 0, 0, 255].map((r) =>
        solid(300, 300, { r, g: 0, b: 0 }).png().toBuffer(),
      ),
    );
    const images = await prepared(
      await sharp(frames, { join: { animated: true } })
        .gif({ delay: Array(6).fill(100) })
        .toBuffer(),
    );
    const last = images.at(-1);
    expect(last && (await means(last))[0]).toBeGreaterThan(200);
  });

  test('screens an animation whose last frame is damaged by the others', async () => {
    const pixels = Buffer.alloc(300 * 900 * 3);
    for (let i = 0; i < pixels.length; i++) {
      pixels[i] = (i * 7 + Math.floor(i / 900) * 13) % 256;
    }
    const gif = await sharp(pixels, {
      raw: { width: 300, height: 900, channels: 3, pageHeight: 300 },
    })
      .gif({ delay: [100, 100, 100] })
      .toBuffer();
    // Codes in the last frame's data that point past what was sent so far.
    gif.fill(0xff, gif.length - 100, gif.length - 90);
    const path = join(dir, 'damaged.gif');
    await writeFile(path, gif);
    await expect(sharp(path, { page: 2 }).stats()).rejects.toThrow('gifload');
    expect(await moderationImages(path)).toHaveLength(2);
  });
});

test('sampledFrames keeps the first and last of a long animation', () => {
  expect(sampledFrames(1)).toEqual([0]);
  expect(sampledFrames(4)).toEqual([0, 1, 2, 3]);
  expect(sampledFrames(100)).toEqual([0, 33, 66, 99]);
});

test('middleOf covers every shape the site crops to', () => {
  expect(middleOf(1000, 1000)).toBeNull();
  expect(middleOf(1920, 1080)).toBeNull();
  expect(middleOf(640, 15000)).toEqual({
    left: 0,
    top: 7180,
    width: 640,
    height: 640,
  });
  expect(middleOf(3000, 100)).toEqual({
    left: 1400,
    top: 0,
    width: 200,
    height: 100,
  });
});
