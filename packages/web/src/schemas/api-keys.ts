import { z } from 'zod';

import { ApiScopeSchema } from '@/api/scopes';

import { IncomingIdSchema } from './common';

export const API_KEY_NAME_MAX = 100;
// A user rarely needs more than one or two; the cap bounds the table and the
// list the security page renders.
export const API_KEY_MAX_ACTIVE = 10;
// Allow-listed lifetimes. `null` means the key works until it is deleted.
export const API_KEY_EXPIRY_DAYS = [30, 90, 365] as const;
// More than anyone is a member of; bounds the array stored on the key.
export const API_KEY_MAX_CHANNELS = 50;

export const createApiKeySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(
      API_KEY_NAME_MAX,
      `Name must be ${API_KEY_NAME_MAX} characters or less`,
    ),
  expiresInDays: z
    .union([z.literal(30), z.literal(90), z.literal(365)])
    .nullable(),
  scopes: z
    .array(ApiScopeSchema)
    .min(1, 'Choose at least one permission')
    .max(50),
  // Null: every channel the owner can upload to, including ones they join
  // later. A list limits the key to those channels.
  channelIds: z
    .array(IncomingIdSchema)
    .min(1, 'Choose at least one channel')
    .max(API_KEY_MAX_CHANNELS)
    .nullable(),
});

export const revokeApiKeySchema = z.object({
  keyId: IncomingIdSchema,
});
