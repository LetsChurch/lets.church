import sharp from 'sharp';

// Jev takes PNG or JPEG stills, 280 to 1568 px a side, and rejects the whole
// request otherwise (https://docs.typesafe.ai/images).
const MIN_SIDE = 280;
const MAX_SIDE = 1024;
/** Frames of an animation to look at, spread from the first to the last. */
const MAX_FRAMES = 4;
/** Longer than this and shrinking the whole picture blurs what's in it. */
const EXTREME_RATIO = 2.5;
/** At least as wide as any shape the site crops pictures to (image-sizes.ts). */
const WIDEST_CROP = 2;

const WHITE = '#ffffff';
const BLACK = '#000000';

/** Which frames of an animation to screen: always the first and the last. */
export function sampledFrames(frames: number, max = MAX_FRAMES): number[] {
  if (frames <= max) return Array.from({ length: frames }, (_, i) => i);
  return Array.from({ length: max }, (_, i) =>
    Math.round((i * (frames - 1)) / (max - 1)),
  );
}

type Region = { left: number; top: number; width: number; height: number };

/**
 * The middle of a very long picture, which is what the site shows of it: a
 * square of a tall one, a 2:1 piece of a wide one. Null for other pictures.
 */
export function middleOf(width: number, height: number): Region | null {
  if (Math.max(width / height, height / width) <= EXTREME_RATIO) return null;
  const w = Math.min(width, height * WIDEST_CROP);
  const h = Math.min(height, width);
  return {
    left: Math.floor((width - w) / 2),
    top: Math.floor((height - h) / 2),
    width: w,
    height: h,
  };
}

async function render(
  path: string,
  page: number,
  background: string,
  region: Region | null,
): Promise<Buffer> {
  const upright = sharp(path, { page }).autoOrient();
  // Resized first, on its own: sharp would otherwise pad before resizing.
  const { data, info } = await (region ? upright.extract(region) : upright)
    .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background })
    .toColourspace('srgb')
    .png()
    .toBuffer({ resolveWithObject: true });
  const padX = Math.max(0, MIN_SIDE - info.width);
  const padY = Math.max(0, MIN_SIDE - info.height);
  return sharp(data)
    .extend({
      left: Math.floor(padX / 2),
      right: Math.ceil(padX / 2),
      top: Math.floor(padY / 2),
      bottom: Math.ceil(padY / 2),
      background,
    })
    .jpeg({ quality: 88 })
    .toBuffer();
}

/**
 * An uploaded image as the JPEGs Jev should see. One, unless part of it could
 * be missed that way: an animation gives several frames, a very long picture
 * also gives its middle at full size, and a picture with transparency is
 * drawn on white and on black, since white text on a transparent background
 * disappears on white.
 */
export async function moderationImages(path: string): Promise<Buffer[]> {
  const { pages = 1, delay, autoOrient } = await sharp(path).metadata();
  const middle = middleOf(autoOrient.width, autoOrient.height);
  // Half the frames when each gives twice the pictures: more than eight
  // pictures could pass Jev's input limit.
  const frames = sampledFrames(
    // Only animations have a delay. Pages of anything else (a TIFF) can differ
    // in size, and just the first is ever shown.
    delay ? pages : 1,
    middle ? MAX_FRAMES / 2 : MAX_FRAMES,
  );
  const draw = async (page: number) => {
    const images: Buffer[] = [];
    const { isOpaque } = await sharp(path, { page }).stats();
    for (const background of isOpaque ? [WHITE] : [WHITE, BLACK]) {
      images.push(await render(path, page, background, null));
      if (middle) images.push(await render(path, page, background, middle));
    }
    return images;
  };
  const images: Buffer[] = [];
  for (const page of frames) {
    try {
      images.push(...(await draw(page)));
    } catch (error) {
      // A GIF can go live with a damaged later frame. The rest must still be
      // screened, above all the first, the only one the site shows.
      if (page === 0) throw error;
    }
  }
  return images;
}
