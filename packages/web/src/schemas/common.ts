import short from 'short-uuid';
import { z } from 'zod';

import { thumbnailFeatured } from '@/util/image-sizes';
import type { ResizeType } from '@/util/url';

export const multipartUploadSchema = z.object({
  targetId: z.string(),
  uploadMimeType: z.string(),
  // Cap the declared size so a caller can't force a huge presigned-part-URL
  // array (one URL per PART_SIZE chunk). PART_SIZE is 10MB and S3 allows at most
  // 10,000 parts, so 100GB is the hard ceiling regardless.
  bytes: z
    .number()
    .int()
    .nonnegative()
    .max(10_000_000 * 10_000),
});

export const finalizeMultipartUploadSchema = z.object({
  s3UploadId: z.string(),
  s3UploadKey: z.string(),
  s3PartETags: z.array(z.string()),
});

export const ThumbnailSize = z.enum([
  'featured',
  'og',
  'card',
  'table',
  'poster',
]);

type Resize = {
  resize: {
    type?: (typeof ResizeType)[keyof typeof ResizeType];
    width: number;
    height?: number;
  };
  format?: 'jpg';
  quality?: number;
};

/**
 * Link-preview image: the featured crop, always re-encoded as JPEG. Imgproxy
 * otherwise keeps the source format, and an uploaded PNG thumbnail at 1280x720
 * can run past 1 MiB, which is over Signal Desktop's link-preview image limit
 * (`MAX_IMAGE_BYTES_TO_LOAD`), so the preview showed no image. Only previews
 * use it: in the app, a transparent PNG or animated GIF thumbnail keeps its
 * format.
 */
const ogImage = {
  resize: thumbnailFeatured,
  format: 'jpg',
  quality: 80,
} as const;

export function getThumbnailResize(
  size: z.infer<typeof ThumbnailSize>,
): Resize {
  if (size === 'featured') {
    return { resize: thumbnailFeatured };
  }

  if (size === 'og') {
    return ogImage;
  }

  if (size === 'poster') {
    return { resize: { width: 1280 } };
  }

  if (size === 'card') {
    return { resize: { width: 512 } };
  }

  if (size === 'table') {
    return { resize: { width: 120 } };
  }

  return { resize: { width: 1280 } };
}

const UuidSchema = z.uuid();
export const idTranslator = short(short.constants.flickrBase58);

export const IncomingIdSchema = z.string().transform((val, ctx) => {
  if (UuidSchema.safeParse(val).success) {
    return val.toLowerCase();
  }

  if (idTranslator.validate(val)) {
    return idTranslator.toUUID(val).toLowerCase();
  }

  ctx.addIssue({
    code: 'custom',
    message: 'Invalid ID: must be a valid UUID or base58 string',
  });

  return z.NEVER;
});

export const OutgoingIdSchema = z.string().transform((val, ctx) => {
  if (UuidSchema.safeParse(val).success) {
    return idTranslator.fromUUID(val);
  }

  if (idTranslator.validate(val)) {
    return val;
  }

  ctx.addIssue({
    code: 'custom',
    message: 'Invalid ID: must be a valid UUID or base58 string',
  });

  return z.NEVER;
});
