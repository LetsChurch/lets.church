import { countPendingAnnotationBackfill } from '@letschurch/temporal/util/annotation-backfill';
import { TRPCError } from '@trpc/server';

import {
  remainingBackfillAnnotationsSchema,
  startBackfillAnnotationsSchema,
} from '@/schemas/dashboard/backfill-annotations';
import {
  cancelBackfillAnnotations,
  getBackfillAnnotationsFailure,
  getBackfillAnnotationsProgress,
  getBackfillAnnotationsRun,
  startBackfillAnnotations,
} from '@/temporal';
import logger from '@/util/logger';

import { authProcedure, router } from '../../trpc';

const moduleLogger = logger.child({
  module: 'trpc/procedures/dashboard/admin-backfill-annotations',
});

const adminProcedure = authProcedure.use(async ({ ctx, next }) => {
  if (ctx.session.appUser.role !== 'ADMIN') {
    moduleLogger.warn(
      { appUserId: ctx.session.appUserId },
      'Non-admin user attempted admin annotation backfill action',
    );
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  return next();
});

/** Redo the archive's annotations: see docs/annotation-evaluation.md. */
export const adminBackfillAnnotationsRouter = router({
  getRun: adminProcedure.query(async () => {
    const run = await getBackfillAnnotationsRun();
    if (!run) return null;
    const failure =
      run.status === 'failed' ? await getBackfillAnnotationsFailure() : null;
    return { ...run, failure };
  }),

  /** Apart from `getRun`, which must not wait for a worker. */
  getProgress: adminProcedure.query(getBackfillAnnotationsProgress),

  /** How many uploads a run with this start time would redo. */
  getRemaining: adminProcedure
    .input(remainingBackfillAnnotationsSchema)
    .query(({ input }) =>
      countPendingAnnotationBackfill(new Date(input.since)),
    ),

  start: adminProcedure
    .input(startBackfillAnnotationsSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        await startBackfillAnnotations(input);
      } catch (err) {
        if (
          err instanceof Error &&
          err.name === 'WorkflowExecutionAlreadyStartedError'
        ) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Annotations are already being redone',
          });
        }
        throw err;
      }
      moduleLogger.info(
        { appUserId: ctx.session.appUserId, context: input },
        'Started backfilling annotations',
      );
      return { success: true };
    }),

  cancel: adminProcedure.mutation(async ({ ctx }) => {
    await cancelBackfillAnnotations();
    moduleLogger.info(
      { appUserId: ctx.session.appUserId },
      'Cancelled backfilling annotations',
    );
    return { success: true };
  }),
});
