import {
  AppUser,
  Channel,
  db,
  UploadModeration,
  UploadRecord,
} from '@letschurch/db';
import { BACKGROUND_QUEUE, PRIORITY_USER } from '@letschurch/temporal/queues';
import { UPLOAD_ID_KEY } from '@letschurch/temporal/search-attributes';
import {
  staticMeta,
  uploadDashboardLinks,
} from '@letschurch/temporal/util/dashboard-links';
import { POLICY_AREAS } from '@letschurch/temporal/util/moderation-policy';
import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';

import { makeModerateUploadWorkflowId, startBackground } from '@/temporal';
import logger from '@/util/logger';
import { reindexUploads } from '@/util/search-sync';

import { authProcedure, router } from '../../trpc';

const moduleLogger = logger.child({
  module: 'trpc/procedures/dashboard/admin-moderation',
});

const adminProcedure = authProcedure.use(async ({ ctx, next }) => {
  if (ctx.session.appUser.role !== 'ADMIN') {
    moduleLogger.warn(
      {
        appUserId: ctx.session.appUserId,
        context: { role: ctx.session.appUser.role },
      },
      'Non-admin user attempted admin moderation action',
    );
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  return next();
});

const statusSchema = z.enum(['PENDING', 'DISMISSED', 'ACTIONED', 'CLEAR']);

const areaLabels: Record<string, string> = Object.fromEntries(
  POLICY_AREAS.map((a) => [a.id, a.label]),
);

const PAGE_SIZE = 25;

export const adminModerationRouter = router({
  /** Policy area labels, so the page can show names for the stored ids. */
  areas: adminProcedure.query(() =>
    POLICY_AREAS.map((a) => ({ id: a.id, label: a.label })),
  ),

  /** Flagged uploads waiting for an admin, for the admin index card. */
  pendingCount: adminProcedure.query(() =>
    db
      .select({ count: count() })
      .from(UploadModeration)
      .innerJoin(
        UploadRecord,
        eq(UploadRecord.id, UploadModeration.uploadRecordId),
      )
      .where(
        and(
          eq(UploadModeration.status, 'PENDING'),
          isNull(UploadRecord.deletedAt),
        ),
      )
      .then((r) => r[0]?.count ?? 0),
  ),

  list: adminProcedure
    .input(
      z.object({
        status: statusSchema.default('PENDING'),
        page: z.number().int().min(1).max(10_000).default(1),
      }),
    )
    .query(async ({ input }) => {
      const where = and(
        eq(UploadModeration.status, input.status),
        isNull(UploadRecord.deletedAt),
      );
      const [rows, totals] = await Promise.all([
        db
          .select({
            uploadRecordId: UploadModeration.uploadRecordId,
            status: UploadModeration.status,
            screenModel: UploadModeration.screenModel,
            screenDecision: UploadModeration.screenDecision,
            screenDecisionProbabilities:
              UploadModeration.screenDecisionProbabilities,
            screenAreas: UploadModeration.screenAreas,
            screenChunks: UploadModeration.screenChunks,
            screenedAt: UploadModeration.screenedAt,
            llmModel: UploadModeration.llmModel,
            llmDecision: UploadModeration.llmDecision,
            llmAreas: UploadModeration.llmAreas,
            llmConfidence: UploadModeration.llmConfidence,
            llmRationale: UploadModeration.llmRationale,
            llmEvidence: UploadModeration.llmEvidence,
            llmJudgedAt: UploadModeration.llmJudgedAt,
            reviewedAt: UploadModeration.reviewedAt,
            reviewNote: UploadModeration.reviewNote,
            reviewerUsername: AppUser.username,
            title: UploadRecord.title,
            visibility: UploadRecord.visibility,
            scheduledPublishAt: UploadRecord.scheduledPublishAt,
            channelId: Channel.id,
            channelName: Channel.name,
            channelSlug: Channel.slug,
          })
          .from(UploadModeration)
          .innerJoin(
            UploadRecord,
            eq(UploadRecord.id, UploadModeration.uploadRecordId),
          )
          .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
          .leftJoin(AppUser, eq(AppUser.id, UploadModeration.reviewedById))
          .where(where)
          // Pending: oldest first, so the queue is worked in order. Others:
          // most recent first.
          .orderBy(
            input.status === 'PENDING'
              ? UploadModeration.screenedAt
              : desc(UploadModeration.updatedAt),
          )
          .limit(PAGE_SIZE)
          .offset((input.page - 1) * PAGE_SIZE),
        db
          .select({ status: UploadModeration.status, count: count() })
          .from(UploadModeration)
          .innerJoin(
            UploadRecord,
            eq(UploadRecord.id, UploadModeration.uploadRecordId),
          )
          .where(isNull(UploadRecord.deletedAt))
          .groupBy(UploadModeration.status),
      ]);
      const counts = { PENDING: 0, DISMISSED: 0, ACTIONED: 0, CLEAR: 0 };
      for (const t of totals) counts[t.status] = t.count;
      return {
        items: rows.map((r) => ({
          ...r,
          // Highest first, labelled; the page shows the top few.
          screenAreas: Object.entries(r.screenAreas)
            .map(([id, probability]) => ({
              id,
              label: areaLabels[id] ?? id,
              probability,
            }))
            .sort((a, b) => b.probability - a.probability),
          llmAreas: (r.llmAreas ?? []).map((id) => ({
            id,
            label: areaLabels[id] ?? id,
          })),
        })),
        counts,
        page: input.page,
        pageSize: PAGE_SIZE,
        totalPages: Math.max(1, Math.ceil(counts[input.status] / PAGE_SIZE)),
      };
    }),

  resolve: adminProcedure
    .input(
      z.object({
        uploadRecordId: z.uuid(),
        status: z.enum(['DISMISSED', 'ACTIONED', 'PENDING']),
        note: z.string().trim().max(2000).optional(),
        // Only with ACTIONED: also take the upload out of public view.
        makePrivate: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.makePrivate && input.status !== 'ACTIONED') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Only a confirmed violation can make the upload private',
        });
      }
      const reopening = input.status === 'PENDING';
      const now = new Date();
      const updated = await db.transaction(async (tx) => {
        const rows = await tx
          .update(UploadModeration)
          .set({
            status: input.status,
            reviewedById: reopening ? null : ctx.session.appUserId,
            reviewedAt: reopening ? null : now,
            reviewNote: reopening ? null : input.note || null,
            updatedAt: now,
          })
          .where(eq(UploadModeration.uploadRecordId, input.uploadRecordId))
          .returning({ uploadRecordId: UploadModeration.uploadRecordId });
        if (rows.length === 0) return false;
        if (input.makePrivate) {
          await tx
            .update(UploadRecord)
            .set({
              visibility: 'PRIVATE',
              // Same as a dashboard visibility change: a pending scheduled
              // publish must not undo this.
              scheduledPublishAt: null,
              scheduledVisibility: null,
              updatedAt: now,
            })
            .where(eq(UploadRecord.id, input.uploadRecordId));
        }
        return true;
      });
      if (!updated) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No moderation screen for this upload',
        });
      }
      if (input.makePrivate) await reindexUploads([input.uploadRecordId]);

      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          targetId: input.uploadRecordId,
          context: { status: input.status, makePrivate: input.makePrivate },
        },
        'Resolved moderation screen',
      );
      return { success: true };
    }),

  /**
   * Exclude a channel from (or return it to) the automatic post-transcribe
   * screen. Site admins only; the library backfill and manual re-screens
   * still cover excluded channels.
   */
  setChannelExclusion: adminProcedure
    .input(z.object({ channelId: z.uuid(), exclude: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const updated = await db
        .update(Channel)
        .set({ excludeFromModeration: input.exclude, updatedAt: new Date() })
        .where(eq(Channel.id, input.channelId))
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
          targetId: input.channelId,
          context: { exclude: input.exclude },
        },
        'Changed channel moderation exclusion',
      );
      return { success: true };
    }),

  /**
   * Run the screen again from scratch (Jev, then Luna when flagged),
   * replacing the stored screen, judgement and any review.
   */
  rescreen: adminProcedure
    .input(z.object({ uploadRecordId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const upload = await db
        .select({ channelId: UploadRecord.channelId })
        .from(UploadRecord)
        .where(
          and(
            eq(UploadRecord.id, input.uploadRecordId),
            isNull(UploadRecord.deletedAt),
          ),
        )
        .then((r) => r[0]);
      if (!upload) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Upload not found' });
      }
      try {
        await startBackground('moderateUploadWorkflow', {
          taskQueue: BACKGROUND_QUEUE,
          priority: { priorityKey: PRIORITY_USER },
          workflowId: makeModerateUploadWorkflowId(input.uploadRecordId),
          ...staticMeta({
            summary: 'Re-screen (moderation)',
            links: uploadDashboardLinks(upload.channelId, input.uploadRecordId),
          }),
          args: [input.uploadRecordId, { force: true }],
          typedSearchAttributes: [
            { key: UPLOAD_ID_KEY, value: input.uploadRecordId },
          ],
          workflowIdReusePolicy: 'ALLOW_DUPLICATE',
        });
      } catch (error) {
        // Matched by name: web must not value-import Temporal error classes.
        if (
          error instanceof Error &&
          error.name === 'WorkflowExecutionAlreadyStartedError'
        ) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A screen of this upload is already running',
          });
        }
        throw error;
      }
      moduleLogger.info(
        { appUserId: ctx.session.appUserId, targetId: input.uploadRecordId },
        'Started moderation re-screen',
      );
      return { success: true };
    }),
});
