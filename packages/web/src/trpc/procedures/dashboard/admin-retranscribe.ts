import { Channel, db, Retranscription, UploadRecord } from '@letschurch/db';
import { COHERE_TRANSCRIBE_2 } from '@letschurch/temporal/util/transcript-engine';
import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, min, sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  type RETRANSCRIPTION_STATUSES,
  retranscribePageSchema,
  retranscribeUploadsSchema,
  speakerLossSchema,
  startRetranscribeSchema,
} from '@/schemas/dashboard/retranscribe';
import {
  cancelRetranscribe,
  getRetranscribeFailure,
  getRetranscribeProgress,
  getRetranscribeStatus,
  startRestoreTranscript,
  startRetranscribe,
} from '@/temporal';
import logger from '@/util/logger';
import { getSpeakerLoss } from '@/util/speaker-loss';
import { getEngineSpeeds, getUploadSpeeds } from '@/util/transcription-speed';

import { authProcedure, router } from '../../trpc';

const moduleLogger = logger.child({
  module: 'trpc/procedures/dashboard/admin-retranscribe',
});

const adminProcedure = authProcedure.use(async ({ ctx, next }) => {
  if (ctx.session.appUser.role !== 'ADMIN') {
    moduleLogger.warn(
      { appUserId: ctx.session.appUserId },
      'Non-admin user attempted admin retranscribe action',
    );
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  return next();
});

const PAGE_SIZE = 25;
const RECENT_RUNS = 10;

async function channelIdOf(slug: string) {
  const channel = await db.query.Channel.findFirst({
    columns: { id: true },
    where: (t, { eq }) => eq(t.slug, slug),
  });
  if (!channel) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: `Channel not found: ${slug}`,
    });
  }
  return channel.id;
}

async function resolveScope(
  scope: z.infer<typeof startRetranscribeSchema>['scope'],
) {
  return scope.kind === 'channel'
    ? { kind: scope.kind, channelId: await channelIdOf(scope.channelSlug) }
    : scope;
}

const ended = (status: (typeof RETRANSCRIPTION_STATUSES)[number]) =>
  sql<number>`count(*) filter (where ${eq(Retranscription.status, status)})`.mapWith(
    Number,
  );

/** The latest runs, newest first, with how many uploads ended each way. */
async function getRuns() {
  const startedAt = min(Retranscription.startedAt);
  return db
    .select({
      runId: Retranscription.runId,
      mode: Retranscription.mode,
      dryRun: Retranscription.dryRun,
      startedAt,
      counts: {
        running: ended('running'),
        done: ended('done'),
        checked: ended('checked'),
        held_back: ended('held_back'),
        failed: ended('failed'),
        restored: ended('restored'),
      },
    })
    .from(Retranscription)
    .groupBy(
      Retranscription.runId,
      Retranscription.mode,
      Retranscription.dryRun,
    )
    .orderBy(desc(startedAt))
    .limit(RECENT_RUNS);
}

export const adminRetranscribeRouter = router({
  getStatus: adminProcedure.query(async () => {
    const [status, runs] = await Promise.all([
      getRetranscribeStatus(),
      getRuns(),
    ]);
    const failure = status === 'failed' ? await getRetranscribeFailure() : null;
    return { status, failure, runs };
  }),

  /** Apart from `getStatus`, which must not wait for a worker. */
  getProgress: adminProcedure.query(getRetranscribeProgress),

  start: adminProcedure
    .input(startRetranscribeSchema)
    .mutation(async ({ ctx, input }) => {
      const params = { ...input, scope: await resolveScope(input.scope) };
      try {
        await startRetranscribe(params);
      } catch (err) {
        if (
          err instanceof Error &&
          err.name === 'WorkflowExecutionAlreadyStartedError'
        ) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A retranscription is already running',
          });
        }
        throw err;
      }
      moduleLogger.info(
        { appUserId: ctx.session.appUserId, context: params },
        'Started retranscribing',
      );
      return { success: true };
    }),

  /**
   * The speaker names a `full` run over these uploads would remove. It only
   * reads, but is a mutation so that 500 upload IDs go in a request body; in a
   * query's URL they'd be longer than Node accepts.
   */
  getSpeakerLoss: adminProcedure
    .input(speakerLossSchema)
    .mutation(async ({ input }) =>
      getSpeakerLoss({
        ...input,
        scope: await resolveScope(input.scope),
        pageSize: PAGE_SIZE,
      }),
    ),

  cancel: adminProcedure.mutation(async ({ ctx }) => {
    await cancelRetranscribe();
    moduleLogger.info(
      { appUserId: ctx.session.appUserId },
      'Cancelled retranscribing',
    );
    return { success: true };
  }),

  /** One run's uploads that ended a given way, latest first. */
  getUploads: adminProcedure
    .input(retranscribeUploadsSchema)
    .query(async ({ input }) => {
      const where = and(
        eq(Retranscription.runId, input.runId),
        eq(Retranscription.status, input.status),
      );
      const [uploads, [total]] = await Promise.all([
        db
          .select({
            id: UploadRecord.id,
            title: UploadRecord.title,
            channelId: Channel.id,
            channelName: Channel.name,
            reason: Retranscription.reason,
            stats: Retranscription.stats,
            // A failed one may have replaced the transcript first, and an
            // upload Whisper never did has nothing to go back to. Nor has one
            // whose file was replaced since. A touched-up one is still Whisper's.
            restorable:
              sql<boolean>`${Retranscription.status} in ('done', 'failed') and (${Retranscription.stats} ->> 'restorable')::boolean is true and (${UploadRecord.transcriptEngine} is not distinct from ${COHERE_TRANSCRIBE_2} or (${Retranscription.mode} = 'touch-up' and (${UploadRecord.transcribingFinishedAt} is null or ${UploadRecord.transcribingFinishedAt} <= ${Retranscription.startedAt}))) and (${UploadRecord.uploadFinalizedAt} is null or ${UploadRecord.uploadFinalizedAt} <= ${Retranscription.startedAt})`.mapWith(
                Boolean,
              ),
          })
          .from(Retranscription)
          .innerJoin(
            UploadRecord,
            eq(UploadRecord.id, Retranscription.uploadRecordId),
          )
          .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
          .where(where)
          .orderBy(desc(Retranscription.finishedAt), desc(Retranscription.id))
          .limit(PAGE_SIZE)
          .offset((input.page - 1) * PAGE_SIZE),
        db.select({ n: count() }).from(Retranscription).where(where),
      ]);
      return { uploads, pages: Math.ceil((total?.n ?? 0) / PAGE_SIZE) };
    }),

  getSpeeds: adminProcedure
    .input(z.object({ page: retranscribePageSchema }))
    .query(async ({ input }) => {
      const [engines, compared] = await Promise.all([
        getEngineSpeeds(),
        getUploadSpeeds({
          limit: PAGE_SIZE,
          offset: (input.page - 1) * PAGE_SIZE,
        }),
      ]);
      return {
        engines,
        ...compared,
        pages: Math.ceil(compared.summary.uploads / PAGE_SIZE),
      };
    }),

  /** Put back what the upload had before it was retranscribed. */
  restore: adminProcedure
    .input(z.object({ uploadRecordId: z.uuid() }))
    .mutation(async ({ ctx, input: { uploadRecordId } }) => {
      const running = await db.$count(
        Retranscription,
        and(
          eq(Retranscription.uploadRecordId, uploadRecordId),
          eq(Retranscription.status, 'running'),
        ),
      );
      if (running > 0) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'This upload is being retranscribed right now',
        });
      }
      await startRestoreTranscript(uploadRecordId);
      moduleLogger.info(
        { appUserId: ctx.session.appUserId, targetId: uploadRecordId },
        'Restoring the transcript from before retranscription',
      );
      return { success: true };
    }),

  setAlwaysWhisper: adminProcedure
    .input(z.object({ channelId: z.uuid(), alwaysWhisper: z.boolean() }))
    .mutation(async ({ ctx, input: { channelId, alwaysWhisper } }) => {
      const updated = await db
        .update(Channel)
        .set({ alwaysWhisper, updatedAt: new Date() })
        .where(eq(Channel.id, channelId))
        .returning({ id: Channel.id });
      if (updated.length === 0) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Channel not found',
        });
      }
      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          targetId: channelId,
          context: { alwaysWhisper },
        },
        'Changed whether a channel always uses Whisper',
      );
      return { success: true };
    }),
});
