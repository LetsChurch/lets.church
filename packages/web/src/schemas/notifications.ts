import { NOTIFICATION_KINDS } from '@letschurch/temporal/util/notifications';
import { z } from 'zod';

export const notificationListSchema = z.object({
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.object({ createdAt: z.date(), id: z.uuid() }).nullish(),
});

/** `upTo`: the newest one on screen. Later arrivals haven't been seen. */
export const markAllReadSchema = z.object({ upTo: z.date() });

/**
 * `seenAt`: the `createdAt` it was shown with. A grouped notification moves on
 * as uploads join it, and those haven't been seen. Coerced because the service
 * worker sends plain JSON.
 */
export const markReadSchema = z.object({
  id: z.uuid(),
  seenAt: z.coerce.date(),
});

export const setPreferenceSchema = z.object({
  kind: z.enum(NOTIFICATION_KINDS),
  channel: z.enum(['inApp', 'email', 'push']),
  enabled: z.boolean(),
});

const endpoint = z.url({ protocol: /^https$/ }).max(2048);
const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);

export const pushEndpointSchema = z.object({ endpoint });

export const pushSubscriptionSchema = z.object({
  endpoint,
  // An uncompressed P-256 point (65 bytes) and a 16-byte secret.
  p256dh: base64url.length(87),
  auth: base64url.length(22),
});

export const unsubscribeSchema = z.object({ token: z.string().max(200) });
