import {
  AppUser,
  Channel,
  CommentModeration,
  db,
  ImageModeration,
  UploadModeration,
  UploadRecord,
  UploadUserComment,
} from '@letschurch/db';
import { BACKGROUND_QUEUE, PRIORITY_USER } from '@letschurch/temporal/queues';
import { UPLOAD_ID_KEY } from '@letschurch/temporal/search-attributes';
import {
  staticMeta,
  uploadDashboardLinks,
} from '@letschurch/temporal/util/dashboard-links';
import { IMAGE_POLICY_AREAS } from '@letschurch/temporal/util/image-moderation-policy';
import { POLICY_AREAS } from '@letschurch/temporal/util/moderation-policy';
import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import {
  moderationChannelsInputSchema,
  moderationCommentListInputSchema,
  moderationKindSchema,
  moderationListInputSchema,
} from '@/schemas/dashboard/moderation';
import {
  makeModerateCommentWorkflowId,
  makeModerateUploadWorkflowId,
  startBackground,
} from '@/temporal';
import logger from '@/util/logger';
import {
  announceChannelUploads,
  wakeAnnouncers,
} from '@/util/notification-wake';
import { reindexUploads } from '@/util/search-sync';
import { getPublicMediaUrl, imageUrl } from '@/util/server-env';

import { authProcedure, router } from '../../trpc';
import {
  countImages,
  deleteImageCopies,
  deleteLiveImage,
  imageModerationFilters,
  selectImageChannels,
  selectImages,
  takeDownImage,
} from './image-moderation';
import {
  commentModerationFilters,
  moderationOrderBy,
  uploadModerationFilters,
} from './moderation-filters';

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

const areaLabels: Record<string, string> = Object.fromEntries(
  POLICY_AREAS.map((a) => [a.id, a.label]),
);
const imageAreaLabels: Record<string, string> = Object.fromEntries(
  IMAGE_POLICY_AREAS.map((a) => [a.id, a.label]),
);

const PAGE_SIZE = 25;

const Reviewer = alias(AppUser, 'reviewer');

function labelScreenAreas(
  screenAreas: Record<string, number>,
  labels = areaLabels,
) {
  return Object.entries(screenAreas)
    .map(([id, probability]) => ({
      id,
      label: labels[id] ?? id,
      probability,
    }))
    .sort((a, b) => b.probability - a.probability);
}

/** Delete a flagged image from the site, or say that nothing was changed. */
async function deleteFlaggedImage(image: { path: string; location: string }) {
  try {
    await deleteLiveImage(image);
  } catch (error) {
    moduleLogger.error(
      {
        targetId: image.path,
        err: error instanceof Error ? error : new Error(String(error)),
      },
      'Could not delete a flagged image from storage',
    );
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message:
        'The image could not be deleted from storage, so nothing was changed. Try again.',
      cause: error,
    });
  }
}

/** Delete a removed image's other copies; returns the locations that failed. */
async function deleteLeftoverCopies(image: { path: string; location: string }) {
  const failures = await deleteImageCopies(image);
  for (const { location, error } of failures) {
    moduleLogger.error(
      {
        targetId: image.path,
        context: { location },
        err: error instanceof Error ? error : new Error(String(error)),
      },
      'Could not delete a copy of a removed image',
    );
  }
  return failures.map((f) => f.location);
}

function labelLlmAreas(llmAreas: string[] | null) {
  return (llmAreas ?? []).map((id) => ({ id, label: areaLabels[id] ?? id }));
}

// A comment counts while its upload is live.
const liveComment = isNull(UploadRecord.deletedAt);

export const adminModerationRouter = router({
  /** Policy area labels, so the page can show names for the stored ids. */
  areas: adminProcedure
    .input(z.object({ kind: moderationKindSchema }))
    .query(({ input }) =>
      (input.kind === 'images' ? IMAGE_POLICY_AREAS : POLICY_AREAS).map(
        (a) => ({ id: a.id as string, label: a.label as string }),
      ),
    ),

  /**
   * Channels to filter a queue by, those with the most in the given status
   * first. Every channel ever screened is listed, so one whose last item was
   * just resolved keeps its name in the filter.
   */
  channels: adminProcedure
    .input(moderationChannelsInputSchema)
    .query(({ input }) => {
      if (input.kind === 'images') return selectImageChannels(db, input.status);
      const table =
        input.kind === 'comments' ? CommentModeration : UploadModeration;
      const matching = count(
        sql`case when ${table.status} = ${input.status} then 1 end`,
      );
      const query = db
        .select({
          id: Channel.id,
          name: Channel.name,
          slug: Channel.slug,
          count: matching,
        })
        .from(UploadRecord)
        .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
        .$dynamic();
      const screened =
        input.kind === 'comments'
          ? query
              .innerJoin(
                UploadUserComment,
                eq(UploadUserComment.uploadRecordId, UploadRecord.id),
              )
              .innerJoin(
                CommentModeration,
                eq(CommentModeration.commentId, UploadUserComment.id),
              )
          : query.innerJoin(
              UploadModeration,
              eq(UploadModeration.uploadRecordId, UploadRecord.id),
            );
      return screened
        .where(isNull(UploadRecord.deletedAt))
        .groupBy(Channel.id)
        .orderBy(desc(matching), sql`lower(${Channel.name})`, Channel.id);
    }),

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
    .input(moderationListInputSchema)
    .query(async ({ input }) => {
      const filters = uploadModerationFilters(input);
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
          .where(and(eq(UploadModeration.status, input.status), filters))
          .orderBy(...moderationOrderBy(UploadModeration, input))
          .limit(PAGE_SIZE)
          .offset((input.page - 1) * PAGE_SIZE),
        db
          .select({ status: UploadModeration.status, count: count() })
          .from(UploadModeration)
          .innerJoin(
            UploadRecord,
            eq(UploadRecord.id, UploadModeration.uploadRecordId),
          )
          .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
          .where(filters)
          .groupBy(UploadModeration.status),
      ]);
      const counts = { PENDING: 0, DISMISSED: 0, ACTIONED: 0, CLEAR: 0 };
      for (const t of totals) counts[t.status] = t.count;
      return {
        items: rows.map((r) => ({
          ...r,
          // Highest first, labelled; the page shows the top few.
          screenAreas: labelScreenAreas(r.screenAreas),
          llmAreas: labelLlmAreas(r.llmAreas),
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
      await wakeAnnouncers([input.uploadRecordId]);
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
   * screen. Site admins only; an admin's manual re-screen still covers
   * excluded channels.
   */
  setChannelExclusion: adminProcedure
    .input(z.object({ channelId: z.uuid(), exclude: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const result = await db.transaction(async (tx) => {
        const updated = await tx
          .update(Channel)
          .set({ excludeFromModeration: input.exclude, updatedAt: new Date() })
          .where(eq(Channel.id, input.channelId))
          .returning({ id: Channel.id });
        if (updated.length === 0) return null;
        if (!input.exclude) return { dequeued: 0 };
        // An excluded channel shouldn't be screened at all, so its uploads
        // still waiting for a decision leave the queue with it. Reviewed
        // ones keep their record.
        const dequeued = await tx
          .delete(UploadModeration)
          .where(
            and(
              eq(UploadModeration.status, 'PENDING'),
              inArray(
                UploadModeration.uploadRecordId,
                tx
                  .select({ id: UploadRecord.id })
                  .from(UploadRecord)
                  .where(eq(UploadRecord.channelId, input.channelId)),
              ),
            ),
          )
          .returning({ id: UploadModeration.uploadRecordId });
        const images = await tx
          .delete(ImageModeration)
          .where(
            and(
              eq(ImageModeration.status, 'PENDING'),
              or(
                eq(ImageModeration.channelId, input.channelId),
                inArray(
                  ImageModeration.uploadRecordId,
                  tx
                    .select({ id: UploadRecord.id })
                    .from(UploadRecord)
                    .where(eq(UploadRecord.channelId, input.channelId)),
                ),
              ),
            ),
          )
          .returning({ path: ImageModeration.path });
        return { dequeued: dequeued.length + images.length };
      });
      if (!result) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Channel not found',
        });
      }
      // Its uploads no longer wait to be screened.
      if (input.exclude) await announceChannelUploads(input.channelId);
      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          targetId: input.channelId,
          context: { exclude: input.exclude, dequeued: result.dequeued },
        },
        'Changed channel moderation exclusion',
      );
      return { success: true, dequeued: result.dequeued };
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

  // ------------------------------------------------------------- comments

  /** Flagged comments waiting for an admin, for the admin index card. */
  pendingCommentCount: adminProcedure.query(() =>
    db
      .select({ count: count() })
      .from(CommentModeration)
      .innerJoin(
        UploadUserComment,
        eq(UploadUserComment.id, CommentModeration.commentId),
      )
      .innerJoin(
        UploadRecord,
        eq(UploadRecord.id, UploadUserComment.uploadRecordId),
      )
      .where(and(eq(CommentModeration.status, 'PENDING'), liveComment))
      .then((r) => r[0]?.count ?? 0),
  ),

  commentList: adminProcedure
    .input(moderationCommentListInputSchema)
    .query(async ({ input }) => {
      const filters = commentModerationFilters(input);
      const [rows, totals] = await Promise.all([
        db
          .select({
            commentId: CommentModeration.commentId,
            status: CommentModeration.status,
            screenModel: CommentModeration.screenModel,
            screenDecision: CommentModeration.screenDecision,
            screenDecisionProbabilities:
              CommentModeration.screenDecisionProbabilities,
            screenAreas: CommentModeration.screenAreas,
            screenedAt: CommentModeration.screenedAt,
            llmModel: CommentModeration.llmModel,
            llmDecision: CommentModeration.llmDecision,
            llmAreas: CommentModeration.llmAreas,
            llmConfidence: CommentModeration.llmConfidence,
            llmRationale: CommentModeration.llmRationale,
            llmJudgedAt: CommentModeration.llmJudgedAt,
            reviewedAt: CommentModeration.reviewedAt,
            reviewNote: CommentModeration.reviewNote,
            reviewerUsername: Reviewer.username,
            text: UploadUserComment.text,
            createdAt: UploadUserComment.createdAt,
            hiddenAt: UploadUserComment.hiddenAt,
            isReply: UploadUserComment.replyingToId,
            authorId: AppUser.id,
            authorUsername: AppUser.username,
            authorRole: AppUser.role,
            uploadRecordId: UploadRecord.id,
            uploadTitle: UploadRecord.title,
            channelName: Channel.name,
            channelSlug: Channel.slug,
          })
          .from(CommentModeration)
          .innerJoin(
            UploadUserComment,
            eq(UploadUserComment.id, CommentModeration.commentId),
          )
          .innerJoin(AppUser, eq(AppUser.id, UploadUserComment.authorId))
          .innerJoin(
            UploadRecord,
            eq(UploadRecord.id, UploadUserComment.uploadRecordId),
          )
          .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
          .leftJoin(Reviewer, eq(Reviewer.id, CommentModeration.reviewedById))
          .where(and(eq(CommentModeration.status, input.status), filters))
          .orderBy(...moderationOrderBy(CommentModeration, input))
          .limit(PAGE_SIZE)
          .offset((input.page - 1) * PAGE_SIZE),
        db
          .select({ status: CommentModeration.status, count: count() })
          .from(CommentModeration)
          .innerJoin(
            UploadUserComment,
            eq(UploadUserComment.id, CommentModeration.commentId),
          )
          .innerJoin(
            UploadRecord,
            eq(UploadRecord.id, UploadUserComment.uploadRecordId),
          )
          .innerJoin(AppUser, eq(AppUser.id, UploadUserComment.authorId))
          .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
          .where(filters)
          .groupBy(CommentModeration.status),
      ]);
      const counts = { PENDING: 0, DISMISSED: 0, ACTIONED: 0, CLEAR: 0 };
      for (const t of totals) counts[t.status] = t.count;
      return {
        items: rows.map(({ isReply, ...r }) => ({
          ...r,
          isReply: isReply !== null,
          screenAreas: labelScreenAreas(r.screenAreas),
          llmAreas: labelLlmAreas(r.llmAreas),
        })),
        counts,
        page: input.page,
        pageSize: PAGE_SIZE,
        totalPages: Math.max(1, Math.ceil(counts[input.status] / PAGE_SIZE)),
      };
    }),

  /**
   * Record an admin's decision on a flagged comment. A confirmed violation
   * hides the comment (and the replies under it) unless the admin keeps it
   * up; dismissing shows it again; reopening leaves it as it is.
   */
  resolveComment: adminProcedure
    .input(
      z.object({
        commentId: z.uuid(),
        status: z.enum(['DISMISSED', 'ACTIONED', 'PENDING']),
        note: z.string().trim().max(2000).optional(),
        hide: z.boolean().default(true),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const reopening = input.status === 'PENDING';
      const hide = input.status === 'ACTIONED' && input.hide;
      const now = new Date();
      const updated = await db.transaction(async (tx) => {
        const rows = await tx
          .update(CommentModeration)
          .set({
            status: input.status,
            reviewedById: reopening ? null : ctx.session.appUserId,
            reviewedAt: reopening ? null : now,
            reviewNote: reopening ? null : input.note || null,
            updatedAt: now,
          })
          .where(eq(CommentModeration.commentId, input.commentId))
          .returning({ commentId: CommentModeration.commentId });
        if (rows.length === 0) return false;
        // Reopening leaves the comment as it was until the next decision.
        if (!reopening) {
          await tx
            .update(UploadUserComment)
            .set({ hiddenAt: hide ? now : null })
            .where(eq(UploadUserComment.id, input.commentId));
        }
        return true;
      });
      if (!updated) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No moderation screen for this comment',
        });
      }
      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          targetId: input.commentId,
          context: { status: input.status, hide },
        },
        'Resolved comment moderation screen',
      );
      return { success: true };
    }),

  /** Screen a comment again from scratch, like `rescreen`. */
  rescreenComment: adminProcedure
    .input(z.object({ commentId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const comment = await db
        .select({ uploadRecordId: UploadUserComment.uploadRecordId })
        .from(UploadUserComment)
        .innerJoin(
          UploadRecord,
          eq(UploadRecord.id, UploadUserComment.uploadRecordId),
        )
        .where(and(eq(UploadUserComment.id, input.commentId), liveComment))
        .then((r) => r[0]);
      if (!comment) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Comment not found',
        });
      }
      try {
        await startBackground('moderateCommentWorkflow', {
          taskQueue: BACKGROUND_QUEUE,
          priority: { priorityKey: PRIORITY_USER },
          workflowId: makeModerateCommentWorkflowId(input.commentId),
          staticSummary: 'Re-screen (comment moderation)',
          args: [input.commentId, { force: true }],
          typedSearchAttributes: [
            { key: UPLOAD_ID_KEY, value: comment.uploadRecordId },
          ],
          workflowIdReusePolicy: 'ALLOW_DUPLICATE',
        });
      } catch (error) {
        if (
          error instanceof Error &&
          error.name === 'WorkflowExecutionAlreadyStartedError'
        ) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A screen of this comment is already running',
          });
        }
        throw error;
      }
      moduleLogger.info(
        { appUserId: ctx.session.appUserId, targetId: input.commentId },
        'Started comment moderation re-screen',
      );
      return { success: true };
    }),

  // --------------------------------------------------------------- images

  /** Flagged images still in use, for the admin index card. */
  pendingImageCount: adminProcedure.query(() =>
    countImages(
      db,
      and(
        eq(ImageModeration.status, 'PENDING'),
        imageModerationFilters({ status: 'PENDING', page: 1 }),
      ),
    ).then((r) => r[0]?.count ?? 0),
  ),

  imageList: adminProcedure
    .input(moderationCommentListInputSchema)
    .query(async ({ input }) => {
      const [rows, totals] = await Promise.all([
        selectImages(db, input, {
          limit: PAGE_SIZE,
          offset: (input.page - 1) * PAGE_SIZE,
        }),
        countImages(db, imageModerationFilters(input)),
      ]);
      const counts = { PENDING: 0, DISMISSED: 0, ACTIONED: 0, CLEAR: 0 };
      for (const t of totals) counts[t.status] = t.count;
      return {
        items: rows.map(({ location, ...r }) => ({
          ...r,
          // Null once the file is gone.
          imageUrl: imageUrl(location, r.path, {
            resize: { width: 640, height: 640 },
          }),
          // The file itself: the preview is small and shows only the first
          // frame of an animation.
          originalUrl: location ? getPublicMediaUrl(location, r.path) : null,
          screenAreas: labelScreenAreas(r.screenAreas, imageAreaLabels),
        })),
        counts,
        page: input.page,
        pageSize: PAGE_SIZE,
        totalPages: Math.max(1, Math.ceil(counts[input.status] / PAGE_SIZE)),
      };
    }),

  /**
   * Record an admin's decision on a flagged image. `remove`, only with a
   * confirmed violation, takes it off the site and deletes the public file,
   * which can't be undone here: its owner has to upload one again.
   */
  resolveImage: adminProcedure
    .input(
      z.object({
        path: z.string().min(1).max(500),
        status: z.enum(['DISMISSED', 'ACTIONED', 'PENDING']),
        note: z.string().trim().max(2000).optional(),
        remove: z.boolean().default(false),
        /** To reopen: when the decision to undo was made. */
        reviewedAt: z.date().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.remove && input.status !== 'ACTIONED') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Only a confirmed violation can remove the image',
        });
      }
      const reopening = input.status === 'PENDING';
      if (reopening && !input.reviewedAt) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Say which decision to undo',
        });
      }
      const now = new Date();
      const result = await db.transaction(async (tx) => {
        const rows = await tx
          .update(ImageModeration)
          .set({
            status: input.status,
            reviewedById: reopening ? null : ctx.session.appUserId,
            reviewedAt: reopening ? null : now,
            reviewNote: reopening ? null : input.note || null,
            updatedAt: now,
          })
          .where(
            and(
              eq(ImageModeration.path, input.path),
              // Only what the admin was looking at: a stale page must not
              // undo another admin's decision, or delete an image they kept.
              input.reviewedAt && reopening
                ? eq(ImageModeration.reviewedAt, input.reviewedAt)
                : eq(ImageModeration.status, 'PENDING'),
            ),
          )
          .returning({ path: ImageModeration.path });
        if (rows.length === 0) return null;
        const removed = input.remove
          ? await takeDownImage(tx, input.path)
          : null;
        // Before the commit, so that when storage fails nothing changed and
        // the admin can try again. Deleting a file twice is harmless.
        if (removed) await deleteFlaggedImage(removed);
        return { removed };
      });
      if (!result) {
        throw new TRPCError({
          code: 'CONFLICT',
          message:
            'Another admin has already changed this image’s review. The list has been refreshed.',
        });
      }
      const { removed } = result;
      // After the commit: another location's outage must not hold up or undo
      // the removal.
      const leftoverLocations = removed
        ? await deleteLeftoverCopies(removed)
        : [];
      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          targetId: input.path,
          context: { status: input.status, removed: removed !== null },
        },
        'Resolved image moderation screen',
      );
      return { success: true, removed: removed !== null, leftoverLocations };
    }),
});
