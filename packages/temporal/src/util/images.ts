import { encode as encodeBlurhash } from 'blurhash';
import { invariant } from 'es-toolkit';
import { execa } from 'execa';
import sharp from 'sharp';

import { imageMagickJsonSchema } from './zod';

export async function imgJson(cwd: string, inputFileNames: string[]) {
  const res = await execa('convert', [...inputFileNames, 'json:'], { cwd });
  const [json] = imageMagickJsonSchema.parse(JSON.parse(res.stdout));
  invariant(json, 'No JSON output from ImageMagick!');
  return json.image;
}

/** Longest side of each frame in the hovernail strip. */
export const HOVERNAIL_FRAME_MAX = 1920;

/**
 * Stack frames into one vertical strip. Each is first shrunk to fit a
 * HOVERNAIL_FRAME_MAX box (never enlarged): full-size frames from a vertical
 * 4K video (2160x3840) stack past ImageMagick's 16KP height limit.
 */
export function concatThumbs(cwd: string, inputFileNames: Array<string>) {
  return execa(
    'convert',
    [
      ...inputFileNames,
      '-resize',
      `${HOVERNAIL_FRAME_MAX}x${HOVERNAIL_FRAME_MAX}>`,
      '-append',
      'hovernail.jpg',
    ],
    { cwd },
  );
}

export function oxiPng(cwd: string, inputFileNames: Array<string>) {
  return execa('oxipng', ['-o', 'max', ...inputFileNames], { cwd });
}

export function jpegOptim(cwd: string, inputFileNames: Array<string>) {
  return execa('jpegoptim', [...inputFileNames], { cwd });
}

export async function imageToBlurhash(path: string) {
  const {
    data,
    info: { width, height },
  } = await sharp(path)
    .resize(1600, 900, { fit: 'outside' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  return encodeBlurhash(
    new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
    width,
    height,
    4,
    4,
  );
}
