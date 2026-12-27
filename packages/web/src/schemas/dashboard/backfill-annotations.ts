import { z } from 'zod';

const sinceSchema = z.iso
  .datetime()
  .refine((since) => Date.parse(since) <= Date.now(), {
    error: 'The start time must be in the past',
  });

export const remainingBackfillAnnotationsSchema = z.object({
  since: sinceSchema,
});

export const startBackfillAnnotationsSchema = z.object({
  since: sinceSchema,
  strategy: z.enum(['whole-sermon', 'windows']),
  limit: z.number().int().min(1).max(1_000_000).optional(),
});

export type BackfillAnnotationsStrategy = z.infer<
  typeof startBackfillAnnotationsSchema
>['strategy'];
