import { z } from 'zod';

// Shared by the admin moderation page's URL and its tRPC procedures, so this
// must stay importable from the browser.

export const moderationStatusSchema = z.enum([
  'PENDING',
  'DISMISSED',
  'ACTIONED',
  'CLEAR',
]);
export type ModerationStatus = z.infer<typeof moderationStatusSchema>;

const decisionSchema = z.enum(['allow', 'review', 'reject']);

/**
 * The screen scores every policy area; below this it's noise. The page only
 * shows areas at or above it, and the area filter matches the same ones.
 */
export const AREA_PROBABILITY_THRESHOLD = 0.2;

const filterShape = {
  q: z.string().trim().min(1).max(200),
  screen: decisionSchema,
  // 'none': the LLM hasn't given a second opinion (yet).
  llm: z.enum([...decisionSchema.options, 'none']),
  // A policy area id. Not an enum: stored screens can name retired areas.
  area: z.string().min(1).max(64),
  channel: z.uuid(),
  sort: z.enum(['title', 'channel', 'screen', 'screenedAt']),
  dir: z.enum(['asc', 'desc']),
};
const visibilitySchema = z.enum(['PUBLIC', 'UNLISTED', 'PRIVATE']);
const pageSchema = z.number().int().min(1).max(10_000);

export const moderationCommentListInputSchema = z.object({
  ...z.object(filterShape).partial().shape,
  status: moderationStatusSchema.default('PENDING'),
  page: pageSchema.default(1),
});
export type ModerationCommentListInput = z.infer<
  typeof moderationCommentListInputSchema
>;

export const moderationListInputSchema =
  moderationCommentListInputSchema.extend({
    visibility: visibilitySchema.optional(),
  });
export type ModerationListInput = z.infer<typeof moderationListInputSchema>;

export const moderationKindSchema = z.enum(['uploads', 'comments', 'images']);
export type ModerationKind = z.infer<typeof moderationKindSchema>;

export const moderationChannelsInputSchema = z.object({
  kind: moderationKindSchema,
  status: moderationStatusSchema,
});

/** An invalid param is dropped rather than breaking the page. */
function lenient<T extends z.ZodType>(schema: T) {
  return schema.optional().catch(undefined);
}

export const moderationSearchSchema = z.object({
  kind: lenient(moderationKindSchema),
  status: lenient(moderationStatusSchema),
  page: lenient(pageSchema),
  // The router parses a hand-typed `?q=2026` as a number.
  q: z.preprocess(
    (value) => (typeof value === 'number' ? String(value) : value),
    lenient(filterShape.q),
  ),
  screen: lenient(filterShape.screen),
  llm: lenient(filterShape.llm),
  area: lenient(filterShape.area),
  channel: lenient(filterShape.channel),
  visibility: lenient(visibilitySchema),
  sort: lenient(filterShape.sort),
  dir: lenient(filterShape.dir),
});
export type ModerationSearch = Partial<z.infer<typeof moderationSearchSchema>>;
