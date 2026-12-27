import {
  KEEP_SPEAKERS_CHOICES,
  RETRANSCRIBE_MODES,
} from '@letschurch/temporal/util/transcript-engine';
import { z } from 'zod';

// Which uploads a run picks.
const selection = {
  scope: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('all') }),
    z.object({
      kind: z.literal('channel'),
      channelSlug: z.string().trim().min(1).max(200),
    }),
    z.object({
      kind: z.literal('uploads'),
      uploadRecordIds: z.array(z.uuid()).min(1).max(500),
    }),
  ]),
  // Picks uploads by the language on record; named uploads ignore it.
  languages: z
    .array(z.string().regex(/^[a-z]{2}$/, 'Use two-letter codes, such as en'))
    .min(1)
    .max(20)
    .default(['en']),
  limit: z.number().int().min(1).max(1_000_000).optional(),
};

export const startRetranscribeSchema = z.object({
  mode: z.enum(RETRANSCRIBE_MODES),
  dryRun: z.boolean(),
  /** For `full`; left out, it's `named`. */
  keepSpeakers: z.enum(KEEP_SPEAKERS_CHOICES).optional(),
  ...selection,
});

export const RETRANSCRIPTION_STATUSES = [
  'running',
  'done',
  'checked',
  'held_back',
  'failed',
  'restored',
] as const;

export const retranscribePageSchema = z
  .number()
  .int()
  .min(1)
  .max(100_000)
  .default(1);

export const speakerLossSchema = z.object({
  ...selection,
  page: retranscribePageSchema,
});

export const retranscribeUploadsSchema = z.object({
  runId: z.string().max(100),
  status: z.enum(RETRANSCRIPTION_STATUSES),
  page: retranscribePageSchema,
});
