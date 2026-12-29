import { expect, test, vi } from 'vitest';

const consume = vi.hoisted(() => vi.fn());
vi.mock('./rate-limit', () => ({ consumeTokenBucketWithFallback: consume }));

import { enforceImageUploadLimit } from './image-upload-rate-limit';

test('each user has their own bucket, and a refusal says when to retry', async () => {
  consume.mockResolvedValueOnce({ allowed: true, retryAfterSeconds: 0 });
  await enforceImageUploadLimit('user-1');
  expect(consume).toHaveBeenCalledWith(
    expect.objectContaining({ key: 'image-upload:user-1', cost: 1 }),
  );

  consume.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 41.2 });
  await expect(enforceImageUploadLimit('user-1')).rejects.toMatchObject({
    code: 'TOO_MANY_REQUESTS',
    message: 'Too many uploads. Try again in 42 seconds.',
  });
});
