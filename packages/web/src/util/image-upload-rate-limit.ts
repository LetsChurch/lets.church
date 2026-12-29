import { TRPCError } from '@trpc/server';

import { consumeTokenBucketWithFallback } from './rate-limit';

// Plenty for someone trying out pictures; it only stops a script.
const IMAGE_UPLOAD_BUCKET = { capacity: 20, refillTokensPerSecond: 1 / 60 };

/**
 * Limit how often someone not yet trusted can upload an image: each one starts
 * a paid moderation screen (docs/security.md §6 says who that covers).
 */
export async function enforceImageUploadLimit(appUserId: string) {
  const limit = await consumeTokenBucketWithFallback({
    key: `image-upload:${appUserId}`,
    cost: 1,
    ...IMAGE_UPLOAD_BUCKET,
  });
  if (!limit.allowed) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: `Too many uploads. Try again in ${Math.max(1, Math.ceil(limit.retryAfterSeconds))} seconds.`,
    });
  }
}
