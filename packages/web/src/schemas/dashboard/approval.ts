import { z } from 'zod';

import { IncomingIdSchema } from '../common';

export const MAX_REVIEWER_NOTES = 2_000;

/** A creator's private note to the admins approving their channel or church. */
export const reviewerNotesSchema = z
  .string()
  .trim()
  .max(MAX_REVIEWER_NOTES, `Use at most ${MAX_REVIEWER_NOTES} characters`)
  .optional();

export const nameSchema = (required: string) =>
  z.string().trim().min(1, required).max(200, 'Use at most 200 characters');

/**
 * A public web address. An email address or @name typed as one would still
 * parse, with what's before the @ as a login.
 */
export const httpUrlSchema = z
  .url({
    protocol: /^https?$/,
    message: 'Enter the full address, starting with https://',
  })
  .max(2_000, 'This address is too long')
  .refine(
    (url) => !/^https?:[\\/]*[^\\/?#]*@/i.test(url),
    'Enter a web address, not an email address or username',
  );

export const optionalUrlSchema = httpUrlSchema.optional().or(z.literal(''));

/** The social and podcast links channels and organizations both have. */
export const socialLinksSchema = z.object({
  facebookUrl: optionalUrlSchema,
  instagramUrl: optionalUrlSchema,
  xUrl: optionalUrlSchema,
  youtubeUrl: optionalUrlSchema,
  tiktokUrl: optionalUrlSchema,
  linkedinUrl: optionalUrlSchema,
  threadsUrl: optionalUrlSchema,
  applePodcastsUrl: optionalUrlSchema,
  spotifyUrl: optionalUrlSchema,
  rssUrl: optionalUrlSchema,
});

export const approvalSubjectSchema = z.object({
  kind: z.enum(['channel', 'organization']),
  id: IncomingIdSchema,
});
