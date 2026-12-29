import {
  Channel,
  ChannelInvitation,
  ChannelMembership,
  ChannelSubscription,
  db,
  FeaturedUpload,
  Speaker,
  SpeakerAttribution,
  SpeakerLink,
  SpeakerParagraphLabel,
  SpeakerTagRequest,
  type TransactionClient,
  TranscriptParagraph,
  UploadLicense,
  UploadList,
  UploadListEntry,
  UploadRecord,
  UploadSeriesSuggestion,
  UploadUserComment,
  UploadView,
} from '@letschurch/db';
import { suggestSpeakersByEmbedding } from '@letschurch/opensearch';
import { getLocation } from '@letschurch/s3/locations';
import { BACKGROUND_QUEUE, PRIORITY_USER } from '@letschurch/temporal/queues';
import { UPLOAD_ID_KEY } from '@letschurch/temporal/search-attributes';
import {
  staticMeta,
  uploadDashboardLinks,
} from '@letschurch/temporal/util/dashboard-links';
import { emailHtml, sanitizeForHtml } from '@letschurch/temporal/util/email';
import { storedProbeHasAudio } from '@letschurch/temporal/util/zod';
import {
  makeReprocessUploadWorkflowId,
  makeRestoreTranscriptWorkflowId,
  makeRetranscribeUploadWorkflowId,
} from '@letschurch/temporal/workflow-ids';
import { TRPCError } from '@trpc/server';
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import { invariant } from 'es-toolkit';
import { stripIndent } from 'proper-tags';
import sanitizeFilename from 'sanitize-filename';
import { z } from 'zod';

import {
  MAX_BULK_MEDIA_IMPORT_BYTES,
  parseBulkMediaImportCsv,
} from '@/imports/bulk-media-import';
import {
  discardCreatedImportSeries,
  ImportSeriesError,
  resolveImportSeries,
} from '@/imports/series';
import {
  finalizeMultipartUploadSchema,
  multipartUploadSchema,
} from '@/schemas/common';
import {
  addToPlaylistSchema,
  approveSpeakerLinkSchema,
  assignSpeakerLabelsSchema,
  attributeSpeakerSchema,
  bulkSetVisibilitySchema,
  cancelChannelInvitationSchema,
  channelQuerySchema,
  channelUploadsQuerySchema,
  createChannelSchema,
  createPlaylistSchema,
  createSpeakerFromClusterSchema,
  createSpeakerSchema,
  createUploadSchema,
  deletePlaylistSchema,
  deleteSpeakerSchema,
  deleteUploadSchema,
  getSpeakerAppearancesSchema,
  getSpeakerLabelingQueueSchema,
  importFeedSchema,
  importMediaSchema,
  importSeriesSchema,
  inviteChannelMemberSchema,
  playlistQuerySchema,
  playlistUploadCandidatesSchema,
  removeFromPlaylistSchema,
  removeMemberSchema,
  reorderPlaylistSchema,
  requestSpeakerLinkSchema,
  requestSpeakerTagSchema,
  resendChannelInvitationSchema,
  saveSpeakerLabelingSchema,
  searchSpeakersSchema,
  setParagraphLabelSchema,
  speakerLinkActionSchema,
  suggestSpeakerCandidatesSchema,
  tagRequestActionSchema,
  unattributeSpeakerSchema,
  updateChannelSchema,
  mergeUploadRecordPatch,
  patchUploadRecordSchema,
  setUploadLanguageSchema,
  updatePlaylistSchema,
  updateSpeakerSchema,
  updateUploadSchema,
  uploadFormSchema,
  uploadQuerySchema,
  uploadSpeakerQuerySchema,
  uploadIdSchema,
} from '@/schemas/dashboard';
import {
  client,
  completeMultipartMediaUpload,
  deleteUpload,
  importMedia,
  makeProcessMediaWorkflowId,
  sendInvitationEmail,
  startBackground,
  startIndexMediaDocument,
  syncScheduledPublish,
  triggerBulkMediaImport,
  triggerFeedImport,
} from '@/temporal';
import {
  mantineAvatarLg2x,
  mantineAvatarSm2x,
  mantineAvatarXl2x,
} from '@/util/avatar-sizes';
import { creatorEmailLabel } from '@/util/creator-email';
import { coverImageFull, thumbnailMedium } from '@/util/image-sizes';
import { enforceImageUploadLimit } from '@/util/image-upload-rate-limit';
import logger from '@/util/logger';
import {
  multipartKeyTargetId,
  startMultipartUpload,
  thumbnailObjectKeyBase,
} from '@/util/media-multipart';
import { escapeLikePattern } from '@/util/misc';
import {
  announceChannelUploads,
  wakeAnnouncers,
} from '@/util/notification-wake';
import { isPlay } from '@/util/plays';
import { consumeTokenBucketWithFallback } from '@/util/rate-limit';
import { reindexUploads, syncChannelSearch } from '@/util/search-sync';
import {
  getPublicImageUrl,
  getPublicMediaUrl,
  imageUrl,
  transcodedFileUrl,
} from '@/util/server-env';
import { slugify } from '@/util/slugify';
import {
  initialRecordLocation,
  placeImageUpload,
  placeMediaUpload,
  recordLocation,
} from '@/util/storage';
import { isWorkflowRunning } from '@/util/temporal-workflow';
import { resolveThumbnailUrl } from '@/util/thumbnails';
import { titleFromFileName } from '@/util/upload-title';
import { uuidTranslator } from '@/util/uuid';

import {
  assertSpeakerUsable,
  assertUploadInChannel,
  authorizedSpeakerChannelIds,
  speakerSlugify,
  uniqueSpeakerSlug,
} from '../../speaker-labeling/helpers';
import {
  applySpeakerAssignments,
  buildLabelingData,
  buildSpeakerAppearances,
  createSpeakerAndAssign,
} from '../../speaker-labeling/queue';
import { authProcedure, participationProcedure, router } from '../../trpc';
import {
  findPlaylistUploadCandidates,
  findUploadSeries,
} from './playlist-upload-candidates';

const moduleLogger = logger.child({
  module: 'trpc/procedures/dashboard/channel',
});

type UploadMetadataFields = {
  title: string;
  description: string;
  license: (typeof UploadLicense.enumValues)[number];
  publishedAt: Date;
  visibility: 'PUBLIC' | 'PRIVATE' | 'UNLISTED';
  scheduledPublishAt: Date | null;
  userCommentsEnabled: boolean;
  downloadsEnabled: boolean;
};

const uploadMetadataReturning = {
  id: UploadRecord.id,
  title: UploadRecord.title,
  description: UploadRecord.description,
  license: UploadRecord.license,
  visibility: UploadRecord.visibility,
  publishedAt: UploadRecord.publishedAt,
  scheduledPublishAt: UploadRecord.scheduledPublishAt,
  scheduledVisibility: UploadRecord.scheduledVisibility,
  userCommentsEnabled: UploadRecord.userCommentsEnabled,
  downloadsEnabled: UploadRecord.downloadsEnabled,
};

/**
 * Write upload editor metadata. When `syncAfterCommit` is false (locked PATCH),
 * the caller runs `finalizeUploadMetadataSideEffects` after the transaction.
 */
async function persistUploadMetadata({
  uploadId,
  channelId,
  previousScheduledPublishAt,
  fields,
  executor = db,
  syncAfterCommit = true,
}: {
  uploadId: string;
  channelId: string;
  previousScheduledPublishAt: Date | null;
  fields: UploadMetadataFields;
  executor?: Pick<TransactionClient, 'update'> | typeof db;
  syncAfterCommit?: boolean;
}) {
  // With a schedule, `visibility` is what the upload goes live as: hold it
  // PRIVATE until then and publish it dated at the go-live time. (The schema
  // rejects scheduling a PRIVATE upload.)
  const schedule = fields.scheduledPublishAt
    ? {
        visibility: 'PRIVATE' as const,
        publishedAt: fields.scheduledPublishAt,
        scheduledPublishAt: fields.scheduledPublishAt,
        scheduledVisibility: fields.visibility,
      }
    : {
        visibility: fields.visibility,
        publishedAt: fields.publishedAt,
        scheduledPublishAt: null,
        scheduledVisibility: null,
      };
  const scheduleChanged =
    (previousScheduledPublishAt?.getTime() ?? null) !==
    (schedule.scheduledPublishAt?.getTime() ?? null);

  const now = new Date();
  const [updated] = await executor
    .update(UploadRecord)
    .set({
      title: fields.title,
      description: fields.description,
      license: fields.license,
      ...schedule,
      awaitingDetails: false,
      userCommentsEnabled: fields.userCommentsEnabled,
      downloadsEnabled: fields.downloadsEnabled,
      // Stamped in the same statement only when the title or description
      // actually changes (the right-hand columns are the old values; a
      // stored null matches an empty field), so
      // moderation treats the edit as new content. (An ISO string cast to
      // timestamp: a raw Date param would be sent in the host time zone.)
      metadataEditedAt: sql`case when coalesce(${UploadRecord.title}, '') <> ${fields.title} or coalesce(${UploadRecord.description}, '') <> ${fields.description} then ${now.toISOString()}::timestamp else ${UploadRecord.metadataEditedAt} end`,
      updatedAt: now,
    })
    .where(eq(UploadRecord.id, uploadId))
    .returning({
      ...uploadMetadataReturning,
      metadataEditedAt: UploadRecord.metadataEditedAt,
      transcribingFinishedAt: UploadRecord.transcribingFinishedAt,
    });

  if (!updated) {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
  }
  const { metadataEditedAt, transcribingFinishedAt, ...updatedUpload } =
    updated;
  // An upload still processing is screened when its transcript is in; one
  // already screened is screened again with the new text.
  const metadataEdited =
    metadataEditedAt?.getTime() === now.getTime() &&
    transcribingFinishedAt !== null;

  if (syncAfterCommit) {
    await finalizeUploadMetadataSideEffects({
      uploadId: updatedUpload.id,
      channelId,
      scheduleChanged,
      scheduledPublishAt: schedule.scheduledPublishAt,
      metadataEditedAt: metadataEdited ? now : null,
    });
  }

  return {
    success: true as const,
    upload: updatedUpload,
    scheduleChanged,
    schedule,
    metadataEditedAt: metadataEdited ? now : null,
  };
}

/**
 * An upload created through the API or the mirror extension is swept once its
 * `abandonAfter` passes without the file arriving. Once its owner works on it
 * in the dashboard (edits it, or starts uploading its file there), it is a
 * dashboard draft like any other and must not be swept out from under them.
 */
async function keepUploadFromSweeper(uploadId: string) {
  await db
    .update(UploadRecord)
    .set({ abandonAfter: null })
    .where(
      and(eq(UploadRecord.id, uploadId), isNotNull(UploadRecord.abandonAfter)),
    );
}

/**
 * Screen an edited title or description against the moderation policy. A
 * failure to start is logged, not thrown: the edit is saved, and the library
 * backfill picks up uploads whose edit was never screened.
 */
async function startModerationAfterEdit(
  uploadId: string,
  channelId: string,
  editedAt: Date,
) {
  try {
    await startBackground('moderateUploadWorkflow', {
      taskQueue: BACKGROUND_QUEUE,
      priority: { priorityKey: PRIORITY_USER },
      // One per edit: an earlier edit's second opinion can hold its run for
      // hours on Flex, and the newest text is the one to screen.
      workflowId: `moderateUpload:on-edit:${uploadId}:${editedAt.getTime()}`,
      ...staticMeta({
        summary: 'Moderation screen (metadata edit)',
        links: uploadDashboardLinks(channelId, uploadId),
      }),
      args: [uploadId, { refresh: true, notify: true }],
      typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadId }],
    });
  } catch (err) {
    moduleLogger.warn(
      {
        uploadId,
        context: { error: err instanceof Error ? err.message : String(err) },
      },
      'Could not start the moderation screen for an edit',
    );
  }
}

async function finalizeUploadMetadataSideEffects({
  uploadId,
  channelId,
  scheduleChanged,
  scheduledPublishAt,
  metadataEditedAt,
}: {
  uploadId: string;
  channelId: string;
  scheduleChanged: boolean;
  scheduledPublishAt: Date | null;
  metadataEditedAt: Date | null;
}) {
  // First: the schedule step below can throw after the edit is saved.
  if (metadataEditedAt) {
    await startModerationAfterEdit(uploadId, channelId, metadataEditedAt);
  }
  await wakeAnnouncers([uploadId]);
  if (scheduleChanged) {
    try {
      await syncScheduledPublish(uploadId, channelId);
    } catch (err) {
      // Without a running timer a new schedule would never fire, so don't
      // leave one saved that looks armed. (A cleared schedule needs no
      // timer: a stale run re-reads the row at wake and exits.)
      if (scheduledPublishAt) {
        await db
          .update(UploadRecord)
          .set({ scheduledPublishAt: null, scheduledVisibility: null })
          .where(eq(UploadRecord.id, uploadId));
        moduleLogger.error(
          {
            uploadId,
            context: {
              error: err instanceof Error ? err.message : String(err),
            },
          },
          'Failed to arm scheduled publish',
        );
        // Not INTERNAL_SERVER_ERROR: the API hides those messages, and the
        // caller must learn the other changes were saved.
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message:
            'Saved your changes, but scheduling failed. Please try scheduling again.',
        });
      }
      moduleLogger.warn(
        {
          uploadId,
          context: {
            error: err instanceof Error ? err.message : String(err),
          },
        },
        'Failed to wake scheduled publish after clearing it',
      );
    }
  }

  await reindexUploads([uploadId]);
}

// Re-transcriptions per user: a few in a row, then one every ten minutes.
const RETRANSCRIBE_BUCKET = { capacity: 5, refillTokensPerSecond: 1 / 600 };

/**
 * Whether the upload is being processed: its processMedia run, a
 * reprocess-all child, which runs processMedia under its own id, or a
 * retranscription or the undoing of one (all checked directly, since visibility lags a fresh start), or any other processMedia
 * run tagged with it. A language change then would race the new transcript.
 * A replacement file still uploading doesn't count: that workflow type also
 * carries thumbnail uploads, which can wait a day for an abandoned upload.
 */
async function isUploadProcessing(
  uploadId: string,
  processMediaWorkflowId: string | null,
): Promise<boolean> {
  const temporalClient = await client;
  const ids = [
    ...(processMediaWorkflowId ? [processMediaWorkflowId] : []),
    makeReprocessUploadWorkflowId(uploadId),
    makeRetranscribeUploadWorkflowId(uploadId),
    makeRestoreTranscriptWorkflowId(uploadId),
  ];
  for (const id of ids) {
    if (await isWorkflowRunning(id, temporalClient)) return true;
  }
  const { count } = await temporalClient.workflow.count(
    `${UPLOAD_ID_KEY.name} = '${uploadId}' AND ExecutionStatus = 'Running' AND WorkflowType = 'processMediaWorkflow'`,
  );
  return count > 0;
}

const MAX_GENERATED_THUMBNAILS = 1000;

// Frames extracted from the video (current `screenshot_v1_NNN.jpg` and
// legacy `NNNNN.jpg`), as opposed to an image the editor uploaded. Used both in
// JS and as a Postgres regex (`~`), so it sticks to the common syntax.
const VIDEO_FRAME_PATTERN = '/(screenshot_v[0-9]+_[0-9]+|[0-9]{5})\\.jpg$';
const VIDEO_FRAME_REGEX = new RegExp(VIDEO_FRAME_PATTERN);

function isVideoFrame(path: string): boolean {
  return VIDEO_FRAME_REGEX.test(path);
}

// SET expressions that keep an uploaded-image override in
// `customThumbnailPath` before the override is replaced, so the editor can
// switch back to it. Older rows only have their uploaded image as the
// override. Postgres evaluates them against the row as it was before the
// UPDATE.
const overrideIsUpload = sql`(${UploadRecord.overrideThumbnailPath} is not null and ${UploadRecord.overrideThumbnailPath} !~ ${VIDEO_FRAME_PATTERN})`;
const keptCustomThumbnailPath = sql`case when ${overrideIsUpload} then ${UploadRecord.overrideThumbnailPath} else ${UploadRecord.customThumbnailPath} end`;
const keptCustomThumbnailBlurhash = sql`case when ${overrideIsUpload} then ${UploadRecord.overrideThumbnailBlurhash} else ${UploadRecord.customThumbnailBlurhash} end`;

function generatedThumbnailPath(uploadId: string, index: number) {
  return `${uploadId}/screenshot_v1_${String(index).padStart(3, '0')}.jpg`;
}

const { ADMIN_EMAIL, WEB_URL } = z
  .object({
    ADMIN_EMAIL: z.email(),
    WEB_URL: z.url(),
  })
  .parse(process.env);

const channelProcedure = authProcedure
  .input(channelQuerySchema)
  .use(async ({ ctx, input, next }) => {
    // Skip membership query for site admins
    const membership = ctx.isSiteAdmin
      ? null
      : await db.query.ChannelMembership.findFirst({
          where: (t, { and, eq }) =>
            and(
              eq(t.appUserId, ctx.session.appUserId),
              eq(t.channelId, input.channelId),
            ),
        });

    if (!ctx.isSiteAdmin && !membership) {
      moduleLogger.warn('No membership found for channel procedure');

      throw new TRPCError({ code: 'UNAUTHORIZED' });
    }

    // Compute permissions (site admins and channel admins have all permissions)
    const canAdmin = ctx.isSiteAdmin || !!membership?.isAdmin;
    const canEdit = canAdmin || !!membership?.canEdit;
    const canUpload = canAdmin || !!membership?.canUpload;
    const canDownload = canAdmin || !!membership?.canDownload;

    return next({
      ctx: {
        ...ctx,
        membership,
        canAdmin,
        canEdit,
        canUpload,
        canDownload,
      },
    });
  });

export const channelAdminProcedure = channelProcedure.use(
  async ({ ctx, next }) => {
    if (!ctx.canAdmin) {
      moduleLogger.warn(
        {
          appUserId: ctx.session.appUserId,
        },
        'User is not admin of channel',
      );

      throw new TRPCError({ code: 'FORBIDDEN' });
    }

    return next();
  },
);

export const channelUploadProcedure = channelProcedure.use(
  async ({ ctx, next }) => {
    if (!ctx.canUpload) {
      moduleLogger.warn(
        {
          appUserId: ctx.session.appUserId,
        },
        'User cannot upload to channel',
      );

      throw new TRPCError({ code: 'FORBIDDEN' });
    }

    return next();
  },
);

const siteAdminChannelProcedure = channelProcedure.use(
  async ({ ctx, next }) => {
    if (!ctx.isSiteAdmin) {
      moduleLogger.warn(
        { appUserId: ctx.session.appUserId },
        'User is not site admin',
      );
      throw new TRPCError({ code: 'FORBIDDEN' });
    }

    return next();
  },
);

const channelEditProcedure = channelProcedure.use(async ({ ctx, next }) => {
  if (!ctx.canEdit) {
    moduleLogger.warn(
      {
        appUserId: ctx.session.appUserId,
      },
      'User cannot edit content in channel',
    );

    throw new TRPCError({ code: 'FORBIDDEN' });
  }

  return next();
});

/**
 * For editing one upload (`uploadId` in the input): channel editors may edit
 * any upload, and members who may upload may edit the uploads they created.
 * Channel-wide changes (creating series, playlists, or speakers) stay with
 * `channelEditProcedure`.
 */
/**
 * Putting an upload in a series answers Jev's suggestion for it (taken, or
 * another series chosen), and so does taking it out of one. Close the
 * suggestion so it, and its notification, don't come back however the upload
 * later leaves its series.
 */
async function closeSeriesSuggestion(
  executor: Pick<TransactionClient, 'update'> | typeof db,
  { uploadId, appUserId }: { uploadId: string; appUserId: string },
) {
  await executor
    .update(UploadSeriesSuggestion)
    .set({
      dismissedAt: new Date(),
      dismissedById: appUserId,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(UploadSeriesSuggestion.uploadRecordId, uploadId),
        isNull(UploadSeriesSuggestion.dismissedAt),
      ),
    );
}

const uploadEditProcedure = channelProcedure
  .input(z.object({ uploadId: uploadIdSchema }))
  .use(async ({ ctx, input, next }) => {
    if (!ctx.canEdit) {
      const upload = ctx.canUpload
        ? await db.query.UploadRecord.findFirst({
            columns: { appUserId: true },
            where: (t, { and, eq, isNull }) =>
              and(
                eq(t.id, input.uploadId),
                eq(t.channelId, input.channelId),
                isNull(t.deletedAt),
              ),
          })
        : undefined;

      if (!upload || !canEditUpload(ctx, upload)) {
        moduleLogger.warn(
          { appUserId: ctx.session.appUserId, uploadId: input.uploadId },
          'User cannot edit upload',
        );
        throw new TRPCError({ code: 'FORBIDDEN' });
      }
    }

    return next();
  });

// --- Speaker library helpers ---

// Derive a URL-safe slug from a speaker's name (ascii lowercase, hyphenated).
// Re-index every upload attributed to a speaker (after a name change or delete,
// so the doc-level `speakers` rollup + paragraph speakerName stay current).
async function reindexSpeakerUploads(speakerId: string): Promise<void> {
  const uploads = await db
    .selectDistinct({ uploadRecordId: SpeakerAttribution.uploadRecordId })
    .from(SpeakerAttribution)
    .where(eq(SpeakerAttribution.speakerId, speakerId));
  await Promise.all(
    uploads.map((u) => startIndexMediaDocument(u.uploadRecordId)),
  );
}

// Site admins may act on any channel's links/requests regardless of ownership.
function isSiteAdmin(ctx: { session: { appUser: { role: string } } }): boolean {
  return ctx.session.appUser.role === 'ADMIN';
}

// Load a link by id, verifying its speaker is owned by `channelId` (the side
// that may approve/decline). `allowAny` skips the ownership check (site admins).
// Throws NOT_FOUND otherwise.
async function loadOwnedSpeakerLink(
  channelId: string,
  linkId: string,
  allowAny = false,
): Promise<{ id: string; requestedForUploadId: string | null }> {
  const [link] = await db
    .select({
      id: SpeakerLink.id,
      requestedForUploadId: SpeakerLink.requestedForUploadId,
    })
    .from(SpeakerLink)
    .innerJoin(Speaker, eq(SpeakerLink.speakerId, Speaker.id))
    .where(
      allowAny
        ? eq(SpeakerLink.id, linkId)
        : and(eq(SpeakerLink.id, linkId), eq(Speaker.channelId, channelId)),
    );
  if (!link) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Request not found' });
  }
  return link;
}

async function resolveSeriesForImport(
  channelId: string,
  appUserId: string,
  series: z.infer<typeof importSeriesSchema> | undefined,
) {
  if (!series) return undefined;
  try {
    return await resolveImportSeries(channelId, appUserId, series);
  } catch (error) {
    if (error instanceof ImportSeriesError) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
    }
    throw error;
  }
}

/** An upload record in this channel that isn't deleted, for a multipart upload. */
async function findMultipartUploadRecord(channelId: string, uploadId: string) {
  // Ids from the client (or a key prefix) that aren't UUIDs would make
  // Postgres throw on the uuid column; they can't name a record anyway.
  const upload = !z.uuid().safeParse(uploadId).success
    ? undefined
    : await db.query.UploadRecord.findFirst({
        where: (t, { and, eq, isNull }) =>
          and(
            eq(t.id, uploadId.toLowerCase()),
            eq(t.channelId, channelId),
            isNull(t.deletedAt),
          ),
        columns: { id: true, appUserId: true, uploadFinalized: true },
      });

  if (!upload) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Upload record not found in this channel',
    });
  }

  return upload;
}

/**
 * Whether the caller may edit `upload`'s details: an editor may edit any
 * upload, a member who may upload only the ones they created.
 */
function canEditUpload(
  ctx: { canEdit: boolean; canUpload: boolean; session: { appUserId: string } },
  upload: { appUserId: string },
) {
  return (
    ctx.canEdit || (ctx.canUpload && upload.appUserId === ctx.session.appUserId)
  );
}

/**
 * Whether the caller may put a media file on `upload`: an editor may replace
 * any upload's media, an uploader only their own record that has no file yet.
 */
function canUploadMediaTo(
  ctx: { canEdit: boolean; canUpload: boolean; session: { appUserId: string } },
  upload: { appUserId: string; uploadFinalized: boolean },
) {
  return (
    ctx.canEdit ||
    (ctx.canUpload &&
      upload.appUserId === ctx.session.appUserId &&
      !upload.uploadFinalized)
  );
}

// Generous for a church uploading a week's sermons; it only stops a script.
// Each upload spends two tokens: one for its record, one for its file.
const MEDIA_UPLOAD_BUCKET = { capacity: 60, refillTokensPerSecond: 1 / 60 };

async function isChannelApproved(channelId: string) {
  const channel = await db.query.Channel.findFirst({
    columns: { approvedAt: true },
    where: (t, { eq }) => eq(t.id, channelId),
  });
  return channel?.approvedAt != null;
}

async function enforceMediaUploadLimit(appUserId: string) {
  const limit = await consumeTokenBucketWithFallback({
    key: `channel-media-upload:${appUserId}`,
    cost: 1,
    ...MEDIA_UPLOAD_BUCKET,
  });
  if (!limit.allowed) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: `Too many uploads. Try again in ${Math.ceil(limit.retryAfterSeconds)} seconds.`,
    });
  }
}

function assertMultipartPermission(
  ctx: { session: { appUserId: string } },
  allowed: boolean,
  kind: string,
) {
  if (!allowed) {
    moduleLogger.warn(
      { appUserId: ctx.session.appUserId },
      `User cannot upload a ${kind} to this channel`,
    );
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
}

export const channelRouter = router({
  createChannel: participationProcedure
    .input(createChannelSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          context: {
            name: input.name,
          },
        },
        'Creating channel',
      );

      try {
        const slug = input.slug || slugify(input.name);

        const channel = await db.transaction(async (tx) => {
          const [newChannel] = await tx
            .insert(Channel)
            .values({
              name: input.name,
              slug,
              description: input.description || null,
              visibility: input.visibility,
              updatedAt: new Date(),
            })
            .returning({
              id: Channel.id,
              name: Channel.name,
              slug: Channel.slug,
            });

          if (!newChannel) {
            throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
          }

          await tx.insert(ChannelMembership).values({
            channelId: newChannel.id,
            appUserId: ctx.session.appUserId,
            isAdmin: true,
            canEdit: true,
            canUpload: true,
            canDownload: false,
            updatedAt: new Date(),
          });

          return newChannel;
        });

        moduleLogger.info(
          {
            appUserId: ctx.session.appUserId,
            channelId: channel.id,
          },
          'Channel created successfully',
        );

        await syncChannelSearch(channel.id);

        // Send admin notification email
        try {
          const user = await db.query.AppUser.findFirst({
            where: (t, { eq }) => eq(t.id, ctx.session.appUserId),
            columns: {
              username: true,
              fullName: true,
            },
            with: {
              emails: {
                columns: { email: true, verifiedAt: true },
              },
            },
          });

          const creatorEmail = creatorEmailLabel(user?.emails);

          const approvalUrl = `${WEB_URL}/dashboard/admin/channels?filter=pending`;
          const subject = `New Channel Approval Request: ${channel.name}`;
          const text = stripIndent`
            A new channel has been created and is pending approval.

            Channel Name: ${channel.name}
            Channel Slug: ${channel.slug}
            Creator: ${user?.fullName || user?.username || 'Unknown'}
            ${creatorEmail ? `Creator Email: ${creatorEmail}` : ''}

            Please visit ${approvalUrl} to review and approve this channel.
          `;
          const html = emailHtml(
            'New Channel Approval Request',
            stripIndent`
              A new channel has been created and is pending approval.

              <b>Channel Name:</b> ${sanitizeForHtml(channel.name)}<br>
              <b>Channel Slug:</b> ${sanitizeForHtml(channel.slug)}<br>
              <b>Creator:</b> ${sanitizeForHtml(user?.fullName || user?.username || 'Unknown')}<br>
              ${creatorEmail ? `<b>Creator Email:</b> ${sanitizeForHtml(creatorEmail)}<br>` : ''}

              Please <a href="${approvalUrl}">click here</a> to review and approve this channel.

              Alternatively, visit: ${approvalUrl}
            `,
          ).html;

          await startBackground('sendEmailWorkflow', {
            ...staticMeta({ summary: 'Channel approval request email' }),
            args: [
              {
                from: 'hello@lets.church',
                to: ADMIN_EMAIL,
                subject,
                text,
                html,
              },
            ],
            workflowId: `channel-approval:${channel.id}:${Date.now()}`,
            taskQueue: BACKGROUND_QUEUE,
            priority: { priorityKey: PRIORITY_USER },
            retry: { maximumAttempts: 5 },
          });

          moduleLogger.info(
            {
              channelId: channel.id,
              context: {
                adminEmail: ADMIN_EMAIL,
              },
            },
            'Admin notification email workflow started',
          );
        } catch (emailError) {
          // Log but don't fail the channel creation if email fails
          moduleLogger.error(
            {
              channelId: channel.id,
              context: {
                error:
                  emailError instanceof Error
                    ? emailError.message
                    : String(emailError),
              },
            },
            'Failed to send admin notification email',
          );
        }

        return channel;
      } catch (error) {
        moduleLogger.error(
          {
            appUserId: ctx.session.appUserId,
            context: {
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to create channel',
        );

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create channel',
        });
      }
    }),

  getChannels: authProcedure.query(async ({ ctx }) => {
    moduleLogger.info(
      {
        appUserId: ctx.session.appUserId,
      },
      'Fetching channels for user',
    );

    // Get channels where user has a membership
    const memberships = await db.query.ChannelMembership.findMany({
      columns: {
        channelId: true,
        isAdmin: true,
        canEdit: true,
        canUpload: true,
      },
      where: (t, { eq }) => eq(t.appUserId, ctx.session.appUser.id),
    });

    if (memberships.length === 0) {
      return [];
    }

    const channelIds = memberships.map((m) => m.channelId);

    const channels = await db.query.Channel.findMany({
      columns: {
        id: true,
        name: true,
        approvedAt: true,
      },
      where: (t, { inArray }) => inArray(t.id, channelIds),
      orderBy: (t, { asc }) => [asc(t.name)],
    });

    return channels.map((channel) => ({
      ...channel,
      memberships: memberships
        .filter((m) => m.channelId === channel.id)
        .map(({ channelId: _, ...m }) => m),
    }));
  }),

  getChannelDetails: channelProcedure.query(async ({ ctx, input }) => {
    const isSiteAdmin = ctx.isSiteAdmin;

    const channel = await db.query.Channel.findFirst({
      columns: {
        id: true,
        name: true,
        slug: true,
        description: true,
        visibility: true,
        avatarPath: true,
        avatarLocation: true,
        avatarBlurhash: true,
        defaultThumbnailPath: true,
        defaultThumbnailLocation: true,
        defaultThumbnailBlurhash: true,
        createdAt: true,
        updatedAt: true,
        approvedAt: true,
        approvedById: true,
      },
      with: {
        memberships: {
          columns: {
            isAdmin: true,
            canEdit: true,
            canUpload: true,
          },
          with: {
            appUser: {
              columns: {
                id: true,
                username: true,
                fullName: true,
              },
              with: {
                emails: {
                  columns: {
                    email: true,
                    verifiedAt: true,
                  },
                },
              },
            },
          },
        },
      },
      where: (t, { eq }) => eq(t.id, input.channelId),
    });

    if (!channel) {
      moduleLogger.warn(
        {
          appUserId: ctx.session.appUserId,
        },
        'No channel found for user',
      );

      throw new TRPCError({ code: 'NOT_FOUND' });
    }

    // For non-admins, verify membership
    if (!isSiteAdmin) {
      const hasMembership = channel.memberships.some(
        (m) => m.appUser.id === ctx.session.appUser.id,
      );
      if (!hasMembership) {
        throw new TRPCError({ code: 'NOT_FOUND' });
      }
    }

    const [
      viewCountResult,
      subscriberCountResult,
      uploadCountResult,
      speakerCountResult,
      uploadListCountResult,
    ] = await Promise.all([
      db
        .select({ count: count() })
        .from(UploadView)
        .innerJoin(UploadRecord, eq(UploadView.uploadRecordId, UploadRecord.id))
        .where(and(eq(UploadRecord.channelId, input.channelId), isPlay))
        .then((r) => r[0]),
      db
        .select({ count: count() })
        .from(ChannelSubscription)
        .where(eq(ChannelSubscription.channelId, input.channelId))
        .then((r) => r[0]),
      db
        .select({ count: count() })
        .from(UploadRecord)
        .where(
          and(
            eq(UploadRecord.channelId, input.channelId),
            isNull(UploadRecord.deletedAt),
          ),
        )
        .then((r) => r[0]),
      db
        .select({ count: count() })
        .from(Speaker)
        .where(
          and(
            eq(Speaker.channelId, input.channelId),
            isNull(Speaker.deletedAt),
          ),
        )
        .then((r) => r[0]),
      db
        .select({ count: count() })
        .from(UploadList)
        .where(eq(UploadList.channelId, input.channelId))
        .then((r) => r[0]),
    ]);

    const totalViews = Number(viewCountResult?.count ?? 0);
    const uploadRecordCount = Number(uploadCountResult?.count ?? 0);
    const subscriberCount = Number(subscriberCountResult?.count ?? 0);
    const membershipCount = channel.memberships.length;
    const speakerCount = Number(speakerCountResult?.count ?? 0);
    const uploadListCount = Number(uploadListCountResult?.count ?? 0);

    const { avatarPath, avatarLocation, ...channelWithoutPath } = channel;
    const avatarUrl = imageUrl(avatarLocation, avatarPath, {
      resize: mantineAvatarXl2x,
    });

    // Member email addresses are admin-only. Ordinary members (canUpload/
    // canDownload-only) can call this endpoint too, so strip co-members' emails
    // unless the caller is a channel/site admin (parity with getChannelMembers).
    const memberships = ctx.canAdmin
      ? channelWithoutPath.memberships
      : channelWithoutPath.memberships.map((m) => ({
          ...m,
          appUser: { ...m.appUser, emails: [] },
        }));

    return {
      ...channelWithoutPath,
      memberships,
      _count: {
        uploadRecords: uploadRecordCount,
        subscribers: subscriberCount,
        memberships: membershipCount,
        speakers: speakerCount,
        uploadLists: uploadListCount,
      },
      avatarUrl,
      userMembership: ctx.membership,
      totalViews,
    };
  }),

  // Diarized voices with no speaker: distinct (upload, effective label) pairs
  // across the channel's transcribed uploads. Kept out of getChannelDetails so
  // the dashboard doesn't wait for it. The lateral join reads each upload's
  // paragraphs through the (upload_record_id, order) index: a plain join
  // planned a scan of the whole transcript_paragraph table, taking 9 s or more
  // for a channel with thousands of uploads.
  getUnlabeledVoiceCount: channelAdminProcedure.query(async ({ input }) => {
    const voices = db
      .selectDistinct({
        label:
          sql<string>`coalesce(${SpeakerParagraphLabel.label}, ${TranscriptParagraph.speaker})`.as(
            'label',
          ),
      })
      .from(TranscriptParagraph)
      .leftJoin(
        SpeakerParagraphLabel,
        eq(SpeakerParagraphLabel.paragraphId, TranscriptParagraph.id),
      )
      .where(eq(TranscriptParagraph.uploadRecordId, UploadRecord.id))
      .as('voice');

    const [row] = await db
      .select({ count: count() })
      .from(UploadRecord)
      .crossJoinLateral(voices)
      .where(
        and(
          eq(UploadRecord.channelId, input.channelId),
          isNotNull(UploadRecord.transcribingFinishedAt),
          isNotNull(UploadRecord.transcodingFinishedAt),
          isNull(UploadRecord.deletedAt),
          isNotNull(voices.label),
          notExists(
            db
              .select({ one: sql`1` })
              .from(SpeakerAttribution)
              .where(
                and(
                  eq(SpeakerAttribution.uploadRecordId, UploadRecord.id),
                  eq(SpeakerAttribution.speakerLabel, voices.label),
                ),
              ),
          ),
        ),
      );

    return row?.count ?? 0;
  }),

  getChannelForEdit: channelAdminProcedure.query(async ({ ctx, input }) => {
    const isSiteAdmin = ctx.isSiteAdmin;

    const channel = await db.query.Channel.findFirst({
      columns: {
        id: true,
        name: true,
        slug: true,
        description: true,
        visibility: true,
        websiteUrl: true,
        facebookUrl: true,
        instagramUrl: true,
        xUrl: true,
        youtubeUrl: true,
        tiktokUrl: true,
        linkedinUrl: true,
        threadsUrl: true,
        applePodcastsUrl: true,
        spotifyUrl: true,
        rssUrl: true,
        avatarPath: true,
        avatarLocation: true,
        coverPath: true,
        coverLocation: true,
        defaultThumbnailPath: true,
        defaultThumbnailLocation: true,
        defaultUploadVisibility: true,
        defaultUploadLicense: true,
        defaultUploadCommentsEnabled: true,
        defaultUploadDownloadsEnabled: true,
        defaultLanguage: true,
      },
      with: {
        memberships: {
          columns: {
            appUserId: true,
            isAdmin: true,
          },
        },
      },
      where: (t, { eq }) => eq(t.id, input.channelId),
    });

    if (!channel) {
      moduleLogger.warn('Channel not found for editing');

      throw new TRPCError({ code: 'NOT_FOUND' });
    }

    // For non-site-admins, verify admin membership
    if (!isSiteAdmin) {
      const isAdmin = channel.memberships.some(
        (m) => m.appUserId === ctx.session.appUser.id && m.isAdmin,
      );
      if (!isAdmin) {
        throw new TRPCError({ code: 'NOT_FOUND' });
      }
    }

    const {
      avatarPath,
      avatarLocation,
      coverPath,
      coverLocation,
      defaultThumbnailPath,
      defaultThumbnailLocation,
      memberships: _,
      ...restChannel
    } = channel;

    const avatarUrl = imageUrl(avatarLocation, avatarPath, {
      resize: mantineAvatarLg2x,
    });

    const coverUrl = imageUrl(coverLocation, coverPath, {
      resize: coverImageFull,
    });

    const defaultThumbnailUrl = imageUrl(
      defaultThumbnailLocation,
      defaultThumbnailPath,
      {
        resize: thumbnailMedium,
      },
    );

    return { ...restChannel, avatarUrl, coverUrl, defaultThumbnailUrl };
  }),

  updateChannel: channelAdminProcedure
    .input(updateChannelSchema)
    .mutation(async ({ input }) => {
      const previous = await db.query.Channel.findFirst({
        columns: { name: true, visibility: true, defaultLanguage: true },
        where: (t, { eq }) => eq(t.id, input.channelId),
      });

      const [updatedChannel] = await db
        .update(Channel)
        .set({
          name: input.name,
          slug: input.slug,
          description: input.description,
          visibility: input.visibility,
          websiteUrl: input.websiteUrl || null,
          facebookUrl: input.facebookUrl || null,
          instagramUrl: input.instagramUrl || null,
          xUrl: input.xUrl || null,
          youtubeUrl: input.youtubeUrl || null,
          tiktokUrl: input.tiktokUrl || null,
          linkedinUrl: input.linkedinUrl || null,
          threadsUrl: input.threadsUrl || null,
          applePodcastsUrl: input.applePodcastsUrl || null,
          spotifyUrl: input.spotifyUrl || null,
          rssUrl: input.rssUrl || null,
          defaultUploadVisibility: input.defaultUploadVisibility ?? null,
          defaultUploadLicense: input.defaultUploadLicense ?? null,
          defaultUploadCommentsEnabled:
            input.defaultUploadCommentsEnabled ?? null,
          defaultUploadDownloadsEnabled:
            input.defaultUploadDownloadsEnabled ?? null,
          // Left alone when a client doesn't send it.
          ...(input.defaultLanguage !== undefined
            ? { defaultLanguage: input.defaultLanguage }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(Channel.id, input.channelId))
        .returning({
          id: Channel.id,
          name: Channel.name,
          slug: Channel.slug,
          description: Channel.description,
          visibility: Channel.visibility,
          websiteUrl: Channel.websiteUrl,
          defaultLanguage: Channel.defaultLanguage,
        });

      if (!updatedChannel) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
      }

      // Name and visibility are copied into lc_channels and every upload's
      // media doc; skip the sync when a save didn't touch them.
      if (
        previous?.name !== updatedChannel.name ||
        previous?.visibility !== updatedChannel.visibility
      ) {
        await syncChannelSearch(updatedChannel.id);
      }
      if (
        previous?.visibility === 'PRIVATE' &&
        updatedChannel.visibility !== 'PRIVATE'
      ) {
        await announceChannelUploads(updatedChannel.id);
      }

      // Search falls back to the default for uploads with no detected or
      // overridden language: a transcript-less upload (no audio track), or
      // one not transcribed yet, which isn't in search until it is.
      if (previous?.defaultLanguage !== updatedChannel.defaultLanguage) {
        const fallbackUploads = await db
          .select({ id: UploadRecord.id })
          .from(UploadRecord)
          .where(
            and(
              eq(UploadRecord.channelId, updatedChannel.id),
              isNull(UploadRecord.deletedAt),
              isNull(UploadRecord.languageOverride),
              isNull(UploadRecord.transcriptLanguage),
              isNotNull(UploadRecord.transcribingFinishedAt),
            ),
          );
        await reindexUploads(fallbackUploads.map((u) => u.id));
      }

      return { success: true, channel: updatedChannel };
    }),

  getChannelMembers: channelProcedure.query(async ({ ctx, input }) => {
    const channel = await db.query.Channel.findFirst({
      columns: {
        id: true,
        name: true,
        slug: true,
      },
      with: {
        memberships: {
          columns: {
            channelId: true,
            appUserId: true,
            isAdmin: true,
            canEdit: true,
            canUpload: true,
            createdAt: true,
          },
          with: {
            appUser: {
              columns: {
                id: true,
                username: true,
                fullName: true,
                avatarPath: true,
                avatarLocation: true,
              },
            },
          },
        },
      },
      where: (t, { eq }) => eq(t.id, input.channelId),
    });

    if (!channel) {
      moduleLogger.warn('Channel not found for members');

      throw new TRPCError({ code: 'NOT_FOUND' });
    }

    // Sort: admins first, then by createdAt
    const sortedMemberships = [...channel.memberships].sort((a, b) => {
      if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });

    const membershipsWithAvatarUrl = sortedMemberships.map((membership) => {
      const { avatarPath, avatarLocation, ...userWithoutPath } =
        membership.appUser;
      const avatarUrl = imageUrl(avatarLocation, avatarPath, {
        resize: mantineAvatarSm2x,
      });

      return {
        ...membership,
        appUser: {
          ...userWithoutPath,
          avatarUrl,
        },
      };
    });

    return {
      ...channel,
      memberships: membershipsWithAvatarUrl,
      userMembership: ctx.membership,
      canAdmin: ctx.canAdmin,
    };
  }),

  inviteToChannel: channelAdminProcedure
    .input(inviteChannelMemberSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          channelId: input.channelId,
          appUserId: ctx.session.appUserId,
          context: {
            isAdmin: input.isAdmin,
            canEdit: input.canEdit,
            canUpload: input.canUpload,
            canDownload: input.canDownload,
          },
        },
        'Inviting user to channel',
      );

      // Check if email already belongs to a member
      // Find user by email first, then check if they're a member
      const emailRecord = await db.query.AppUserEmail.findFirst({
        columns: { appUserId: true },
        where: (t, { eq }) => eq(t.email, input.email),
      });

      if (emailRecord) {
        const existingMember = await db.query.ChannelMembership.findFirst({
          columns: { channelId: true },
          where: (t, { and, eq }) =>
            and(
              eq(t.channelId, input.channelId),
              eq(t.appUserId, emailRecord.appUserId),
            ),
        });

        // If already a member, treat as no-op to prevent user enumeration
        if (existingMember) {
          moduleLogger.info(
            {
              channelId: input.channelId,
              appUserId: ctx.session.appUserId,
            },
            'User is already a member of this channel, skipping invitation',
          );
          return { success: true, message: 'Invitation sent successfully' };
        }
      }

      // Check for existing pending invitation
      const existingInvitation = await db.query.ChannelInvitation.findFirst({
        where: (t, { and, eq }) =>
          and(eq(t.channelId, input.channelId), eq(t.email, input.email)),
      });

      // If already invited and pending, treat as no-op to prevent user enumeration
      if (
        existingInvitation &&
        existingInvitation.status === 'PENDING' &&
        existingInvitation.expiresAt > new Date()
      ) {
        moduleLogger.info(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
          },
          'Pending invitation already exists for this email, skipping',
        );
        return { success: true, message: 'Invitation sent successfully' };
      }

      // Create or update invitation
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

      const [invitation] = await db
        .insert(ChannelInvitation)
        .values({
          channelId: input.channelId,
          email: input.email,
          isAdmin: input.isAdmin,
          canEdit: input.canEdit,
          canUpload: input.canUpload,
          canDownload: input.canDownload,
          invitedById: ctx.session.appUserId,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: [ChannelInvitation.channelId, ChannelInvitation.email],
          set: {
            status: 'PENDING',
            isAdmin: input.isAdmin,
            canEdit: input.canEdit,
            canUpload: input.canUpload,
            canDownload: input.canDownload,
            expiresAt,
            respondedAt: null,
            invitedById: ctx.session.appUserId,
          },
        })
        .returning();

      if (!invitation) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
      }

      // Send invitation email
      await sendInvitationEmail({
        invitationId: invitation.id,
        type: 'channel',
      });

      moduleLogger.info(
        {
          channelId: input.channelId,
          appUserId: ctx.session.appUserId,
          context: {
            invitationId: invitation.id,
          },
        },
        'Channel invitation created and email sent',
      );

      // Return identical success message for security (no user enumeration)
      return { success: true, message: 'Invitation sent successfully' };
    }),

  getChannelInvitations: channelAdminProcedure
    .input(channelQuerySchema)
    .query(async ({ input }) => {
      const invitations = await db.query.ChannelInvitation.findMany({
        columns: {
          id: true,
          email: true,
          isAdmin: true,
          canEdit: true,
          canUpload: true,
          canDownload: true,
          createdAt: true,
          expiresAt: true,
          token: true,
          status: true,
        },
        with: {
          invitedBy: {
            columns: {
              username: true,
              fullName: true,
            },
          },
        },
        where: (t, { and, eq, gt }) =>
          and(
            eq(t.channelId, input.channelId),
            eq(t.status, 'PENDING'),
            gt(t.expiresAt, new Date()),
          ),
        orderBy: (t, { desc }) => [desc(t.createdAt)],
      });

      return invitations.map(({ token, ...inv }) => ({
        ...inv,
        token: uuidTranslator.fromUUID(token),
      }));
    }),

  cancelChannelInvitation: channelAdminProcedure
    .input(cancelChannelInvitationSchema)
    .mutation(async ({ input }) => {
      // Use update with both id and channelId to ensure the invitation belongs to the channel
      const result = await db
        .update(ChannelInvitation)
        .set({ status: 'CANCELLED' })
        .where(
          and(
            eq(ChannelInvitation.id, input.invitationId),
            eq(ChannelInvitation.channelId, input.channelId),
          ),
        )
        .returning({ id: ChannelInvitation.id });

      if (result.length === 0) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Invitation not found',
        });
      }

      return { success: true };
    }),

  resendChannelInvitation: channelAdminProcedure
    .input(resendChannelInvitationSchema)
    .mutation(async ({ ctx, input }) => {
      // First fetch and validate the invitation
      const existingInvitation = await db.query.ChannelInvitation.findFirst({
        where: (t, { and, eq }) =>
          and(eq(t.id, input.invitationId), eq(t.channelId, input.channelId)),
      });

      if (!existingInvitation) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Invitation not found',
        });
      }

      if (existingInvitation.status !== 'PENDING') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Can only resend pending invitations',
        });
      }

      // Update the expiration
      const [invitation] = await db
        .update(ChannelInvitation)
        .set({
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        })
        .where(eq(ChannelInvitation.id, input.invitationId))
        .returning();

      if (!invitation) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
      }

      // Send invitation email
      await sendInvitationEmail({
        invitationId: invitation.id,
        type: 'channel',
      });

      moduleLogger.info(
        {
          channelId: input.channelId,
          appUserId: ctx.session.appUserId,
          context: {
            invitationId: invitation.id,
          },
        },
        'Channel invitation resent',
      );

      return { success: true };
    }),

  // --- Speaker library ---

  /**
   * Whether any transcript paragraph exists for the upload. Used by the upload
   * API's status payload (`transcriptReady`) so polls stay O(1) instead of
   * loading the full transcript + label overrides.
   */
  hasUploadTranscript: uploadEditProcedure
    .input(uploadQuerySchema)
    .query(async ({ input }) => {
      await assertUploadInChannel(input.channelId, input.uploadId);

      const [row] = await db
        .select({ id: TranscriptParagraph.id })
        .from(TranscriptParagraph)
        .where(eq(TranscriptParagraph.uploadRecordId, input.uploadId))
        .limit(1);

      return { hasTranscript: row !== undefined };
    }),

  // Transcript grouped (client-side) by effective speaker label, with the
  // current label→speaker attributions, for the labeling modal.
  getUploadTranscriptForLabeling: channelEditProcedure
    .input(uploadSpeakerQuerySchema)
    .query(async ({ input }) => {
      await assertUploadInChannel(input.channelId, input.uploadId);

      const paragraphs = await db
        .select({
          id: TranscriptParagraph.id,
          order: TranscriptParagraph.order,
          start: TranscriptParagraph.start,
          end: TranscriptParagraph.end,
          speaker: TranscriptParagraph.speaker,
          text: TranscriptParagraph.text,
        })
        .from(TranscriptParagraph)
        .where(eq(TranscriptParagraph.uploadRecordId, input.uploadId))
        .orderBy(asc(TranscriptParagraph.order));

      const overrides = await db
        .select({
          paragraphId: SpeakerParagraphLabel.paragraphId,
          label: SpeakerParagraphLabel.label,
        })
        .from(SpeakerParagraphLabel)
        .innerJoin(
          TranscriptParagraph,
          eq(SpeakerParagraphLabel.paragraphId, TranscriptParagraph.id),
        )
        .where(eq(TranscriptParagraph.uploadRecordId, input.uploadId));
      const overrideByParagraphId = new Map(
        overrides.map((o) => [o.paragraphId, o.label]),
      );

      // Current attributions (effective label → speaker), excluding
      // soft-deleted speakers so they read as unlabeled.
      const attributions = await db
        .select({
          label: SpeakerAttribution.speakerLabel,
          speakerId: SpeakerAttribution.speakerId,
          speakerName: Speaker.name,
        })
        .from(SpeakerAttribution)
        .innerJoin(Speaker, eq(SpeakerAttribution.speakerId, Speaker.id))
        .where(
          and(
            eq(SpeakerAttribution.uploadRecordId, input.uploadId),
            isNull(Speaker.deletedAt),
          ),
        );

      return {
        paragraphs: paragraphs.map((p) => ({
          id: p.id,
          order: p.order,
          start: p.start,
          end: p.end,
          speaker: p.speaker,
          effectiveLabel: overrideByParagraphId.get(p.id) ?? p.speaker,
          text: p.text,
        })),
        attributions,
      };
    }),

  // Reassign a single paragraph to a different/new effective label. Setting it
  // back to the diarization label clears the override.
  setParagraphLabel: channelEditProcedure
    .input(setParagraphLabelSchema)
    .mutation(async ({ ctx, input }) => {
      await assertUploadInChannel(input.channelId, input.uploadId);

      const paragraph = await db.query.TranscriptParagraph.findFirst({
        columns: { id: true, speaker: true },
        where: (t, { and, eq }) =>
          and(
            eq(t.id, input.paragraphId),
            eq(t.uploadRecordId, input.uploadId),
          ),
      });
      if (!paragraph) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Paragraph not found',
        });
      }

      if (input.label === paragraph.speaker) {
        // Reverting to the diarization label — drop any override.
        await db
          .delete(SpeakerParagraphLabel)
          .where(eq(SpeakerParagraphLabel.paragraphId, input.paragraphId));
      } else {
        await db
          .insert(SpeakerParagraphLabel)
          .values({
            paragraphId: input.paragraphId,
            label: input.label,
            createdById: ctx.session.appUserId,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [SpeakerParagraphLabel.paragraphId],
            set: { label: input.label, updatedAt: new Date() },
          });
      }

      await startIndexMediaDocument(input.uploadId);
      return { success: true };
    }),

  // Attribute an effective label (every paragraph carrying it) to a speaker.
  attributeSpeaker: channelEditProcedure
    .input(attributeSpeakerSchema)
    .mutation(async ({ ctx, input }) => {
      await assertUploadInChannel(input.channelId, input.uploadId);
      await assertSpeakerUsable(
        input.channelId,
        input.speakerId,
        input.uploadId,
      );

      await db
        .insert(SpeakerAttribution)
        .values({
          uploadRecordId: input.uploadId,
          speakerLabel: input.speakerLabel,
          speakerId: input.speakerId,
          createdById: ctx.session.appUserId,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [
            SpeakerAttribution.uploadRecordId,
            SpeakerAttribution.speakerLabel,
          ],
          set: { speakerId: input.speakerId, updatedAt: new Date() },
        });

      await startIndexMediaDocument(input.uploadId);
      return { success: true };
    }),

  unattributeSpeaker: channelEditProcedure
    .input(unattributeSpeakerSchema)
    .mutation(async ({ input }) => {
      await assertUploadInChannel(input.channelId, input.uploadId);
      await db
        .delete(SpeakerAttribution)
        .where(
          and(
            eq(SpeakerAttribution.uploadRecordId, input.uploadId),
            eq(SpeakerAttribution.speakerLabel, input.speakerLabel),
          ),
        );
      await startIndexMediaDocument(input.uploadId);
      return { success: true };
    }),

  // Commit a whole labeling session at once: paragraph-label overrides +
  // label→speaker attributions in a single transaction, then ONE reindex. The
  // modal stages every edit locally and calls this on Save so a session reindexes
  // once instead of per click. A null speakerId unassigns that label.
  saveSpeakerLabeling: channelEditProcedure
    .input(saveSpeakerLabelingSchema)
    .mutation(async ({ ctx, input }) => {
      await assertUploadInChannel(input.channelId, input.uploadId);

      // Validate every referenced paragraph belongs to the upload and capture
      // its diarization label (so reverting an override deletes the row).
      const paragraphs = await db
        .select({
          id: TranscriptParagraph.id,
          speaker: TranscriptParagraph.speaker,
        })
        .from(TranscriptParagraph)
        .where(eq(TranscriptParagraph.uploadRecordId, input.uploadId));
      const diarizationById = new Map(paragraphs.map((p) => [p.id, p.speaker]));
      for (const { paragraphId } of input.paragraphLabels) {
        if (!diarizationById.has(paragraphId)) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Paragraph not found',
          });
        }
      }

      // Authorize every assignment up front so a bad one fails the whole save.
      for (const a of input.attributions) {
        if (a.speakerId) {
          await assertSpeakerUsable(
            input.channelId,
            a.speakerId,
            input.uploadId,
          );
        }
      }

      const now = new Date();
      await db.transaction(async (tx) => {
        for (const { paragraphId, label } of input.paragraphLabels) {
          if (label === diarizationById.get(paragraphId)) {
            await tx
              .delete(SpeakerParagraphLabel)
              .where(eq(SpeakerParagraphLabel.paragraphId, paragraphId));
          } else {
            await tx
              .insert(SpeakerParagraphLabel)
              .values({
                paragraphId,
                label,
                createdById: ctx.session.appUserId,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: [SpeakerParagraphLabel.paragraphId],
                set: { label, updatedAt: now },
              });
          }
        }
        for (const { speakerLabel, speakerId } of input.attributions) {
          if (speakerId === null) {
            await tx
              .delete(SpeakerAttribution)
              .where(
                and(
                  eq(SpeakerAttribution.uploadRecordId, input.uploadId),
                  eq(SpeakerAttribution.speakerLabel, speakerLabel),
                ),
              );
          } else {
            await tx
              .insert(SpeakerAttribution)
              .values({
                uploadRecordId: input.uploadId,
                speakerLabel,
                speakerId,
                createdById: ctx.session.appUserId,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: [
                  SpeakerAttribution.uploadRecordId,
                  SpeakerAttribution.speakerLabel,
                ],
                set: { speakerId, updatedAt: now },
              });
          }
        }
      });

      await startIndexMediaDocument(input.uploadId);
      return { success: true };
    }),

  // Labeling data for this channel: (1) `queue` — unlabeled segments matching an
  // existing named speaker; (2) `clusters` — leftover unmatched segments grouped
  // by mutual voice similarity, to name a recurring unknown voice once.
  getSpeakerLabelingQueue: channelAdminProcedure
    .input(getSpeakerLabelingQueueSchema)
    .query(async ({ input }) => {
      return buildLabelingData({
        owningChannelIds: [input.channelId],
        minMatchPercent: input.minMatchPercent,
        limit: input.limit,
        offset: input.offset,
      });
    }),

  // Create a new speaker in this channel and attribute a cluster's members to it.
  createSpeakerFromCluster: channelEditProcedure
    .input(createSpeakerFromClusterSchema)
    .mutation(async ({ ctx, input }) => {
      return createSpeakerAndAssign({
        channelId: input.channelId,
        name: input.name,
        members: input.members,
        actingUserId: ctx.session.appUserId,
        authorizeChannel: (channelId) => channelId === input.channelId,
      });
    }),

  // Bulk-apply attributions from the queue. Every upload must belong to this
  // channel; each speaker must be owned-or-linked. Reindexes touched uploads.
  assignSpeakerLabels: channelEditProcedure
    .input(assignSpeakerLabelsSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await applySpeakerAssignments(input.assignments, {
        actingUserId: ctx.session.appUserId,
        authorizeChannel: (channelId) => channelId === input.channelId,
      });
      return result;
    }),

  // Ranked candidate identities for an unlabeled effective label, by voice
  // similarity (titanet kNN, then bucket-by-identity). Falls back to the
  // channel's most-used speakers when the embedding pool is cold.
  suggestSpeakerCandidates: channelEditProcedure
    .input(suggestSpeakerCandidatesSchema)
    .query(async ({ input }) => {
      await assertUploadInChannel(input.channelId, input.uploadId);

      // Average the 192-dim titanet vectors of the paragraphs carrying this
      // effective label (override ?? diarization speaker).
      const rows = await db
        .select({
          id: TranscriptParagraph.id,
          speaker: TranscriptParagraph.speaker,
          speakerEmbedding: TranscriptParagraph.speakerEmbedding,
          overrideLabel: SpeakerParagraphLabel.label,
        })
        .from(TranscriptParagraph)
        .leftJoin(
          SpeakerParagraphLabel,
          eq(SpeakerParagraphLabel.paragraphId, TranscriptParagraph.id),
        )
        .where(eq(TranscriptParagraph.uploadRecordId, input.uploadId));

      const vectors = rows
        .filter((r) => (r.overrideLabel ?? r.speaker) === input.speakerLabel)
        .map((r) => r.speakerEmbedding)
        .filter((v): v is number[] => Array.isArray(v) && v.length > 0);

      const channelIds = await authorizedSpeakerChannelIds(input.channelId);

      let candidates: Array<{
        speakerId: string;
        name: string;
        channelId: string;
        channelName: string;
        // Voice-match confidence (0–100) from the titanet kNN; null for the
        // cold-start fallback (no embedding comparison).
        matchPercent: number | null;
      }> = [];

      if (vectors.length > 0) {
        const dims = vectors[0]?.length ?? 0;
        const avg = new Array<number>(dims).fill(0);
        for (const v of vectors) {
          for (let i = 0; i < dims; i++) avg[i] += (v[i] ?? 0) / vectors.length;
        }

        const knn = await suggestSpeakersByEmbedding({
          speakerEmbedding: avg,
          channelIds,
        });

        if (knn.length > 0) {
          // Resolve fresh names + ownership from the DB; drop ids that no
          // longer resolve to a usable (non-deleted, authorized) speaker.
          const ids = knn.map((c) => c.speakerId);
          const speakers = await db
            .select({
              id: Speaker.id,
              name: Speaker.name,
              channelId: Speaker.channelId,
              channelName: Channel.name,
            })
            .from(Speaker)
            .innerJoin(Channel, eq(Speaker.channelId, Channel.id))
            .where(
              and(
                inArray(Speaker.id, ids),
                inArray(Speaker.channelId, channelIds),
                isNull(Speaker.deletedAt),
              ),
            );
          const byId = new Map(speakers.map((s) => [s.id, s]));
          candidates = knn
            .map((c) => {
              const s = byId.get(c.speakerId);
              if (!s) return null;
              // faiss cosinesimil knn returns score = (1 + cosine) / 2, so
              // cosine = 2*score - 1; surface it as a 0–100 match confidence.
              const cosine = 2 * c.topScore - 1;
              const matchPercent = Math.max(
                0,
                Math.min(100, Math.round(cosine * 100)),
              );
              return {
                speakerId: s.id,
                name: s.name,
                channelId: s.channelId,
                channelName: s.channelName,
                matchPercent,
              };
            })
            .filter((c): c is NonNullable<typeof c> => c != null);
        }
      }

      // Only high-confidence voice matches are returned (the kNN floor handles
      // this). When none qualify, there are simply no suggestions — the picker
      // still lists the channel's speakers under "This channel" to choose from.
      return { candidates };
    }),

  // Speakers owned by the channel, with attribution counts.
  getChannelSpeakers: channelProcedure.query(async ({ ctx, input }) => {
    const speakers = await db
      .select({
        id: Speaker.id,
        name: Speaker.name,
        slug: Speaker.slug,
        bio: Speaker.bio,
        createdAt: Speaker.createdAt,
        attributionCount: count(SpeakerAttribution.id),
      })
      .from(Speaker)
      .leftJoin(
        SpeakerAttribution,
        eq(SpeakerAttribution.speakerId, Speaker.id),
      )
      .where(
        and(eq(Speaker.channelId, input.channelId), isNull(Speaker.deletedAt)),
      )
      .groupBy(Speaker.id)
      .orderBy(asc(Speaker.name));

    return { speakers, canAdmin: ctx.canAdmin };
  }),

  createSpeaker: channelEditProcedure
    .input(createSpeakerSchema)
    .mutation(async ({ ctx, input }) => {
      const base = speakerSlugify(input.slug ?? input.name);
      const slug = await uniqueSpeakerSlug(input.channelId, base);

      const [speaker] = await db
        .insert(Speaker)
        .values({
          channelId: input.channelId,
          name: input.name,
          slug,
          bio: input.bio ?? null,
          createdById: ctx.session.appUserId,
          updatedAt: new Date(),
        })
        .returning({
          id: Speaker.id,
          name: Speaker.name,
          slug: Speaker.slug,
          bio: Speaker.bio,
        });

      if (!speaker) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
      }
      return { speaker };
    }),

  updateSpeaker: channelAdminProcedure
    .input(updateSpeakerSchema)
    .mutation(async ({ input }) => {
      const [speaker] = await db
        .update(Speaker)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.bio !== undefined ? { bio: input.bio } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(Speaker.id, input.speakerId),
            eq(Speaker.channelId, input.channelId),
            isNull(Speaker.deletedAt),
          ),
        )
        .returning({ id: Speaker.id });

      if (!speaker) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Speaker not found',
        });
      }

      // The name feeds the doc-level `speakers` rollup, so re-index every upload
      // attributed to this speaker.
      if (input.name !== undefined) {
        await reindexSpeakerUploads(input.speakerId);
      }
      return { success: true };
    }),

  deleteSpeaker: channelAdminProcedure
    .input(deleteSpeakerSchema)
    .mutation(async ({ input }) => {
      const [speaker] = await db
        .update(Speaker)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(Speaker.id, input.speakerId),
            eq(Speaker.channelId, input.channelId),
            isNull(Speaker.deletedAt),
          ),
        )
        .returning({ id: Speaker.id });

      if (!speaker) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Speaker not found',
        });
      }

      // Attributions are kept; re-index drops the now-deleted name from search.
      await reindexSpeakerUploads(input.speakerId);
      return { success: true };
    }),

  // Search speakers owned by OTHER channels (to request a cross-channel link).
  searchSpeakers: channelProcedure
    .input(searchSpeakersSchema)
    .query(async ({ input }) => {
      const results = await db
        .select({
          speakerId: Speaker.id,
          name: Speaker.name,
          channelId: Speaker.channelId,
          channelName: Channel.name,
          linkStatus: SpeakerLink.status,
        })
        .from(Speaker)
        .innerJoin(Channel, eq(Speaker.channelId, Channel.id))
        .leftJoin(
          SpeakerLink,
          and(
            eq(SpeakerLink.speakerId, Speaker.id),
            eq(SpeakerLink.requestingChannelId, input.channelId),
          ),
        )
        .where(
          and(
            ne(Speaker.channelId, input.channelId),
            isNull(Speaker.deletedAt),
            ilike(Speaker.name, `%${escapeLikePattern(input.query)}%`),
          ),
        )
        .orderBy(asc(Speaker.name))
        .limit(20);

      return { results };
    }),

  requestSpeakerLink: channelAdminProcedure
    .input(requestSpeakerLinkSchema)
    .mutation(async ({ ctx, input }) => {
      const speaker = await db.query.Speaker.findFirst({
        columns: { id: true, channelId: true },
        where: (t, { and, eq, isNull }) =>
          and(eq(t.id, input.speakerId), isNull(t.deletedAt)),
      });
      if (!speaker) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Speaker not found',
        });
      }
      if (speaker.channelId === input.channelId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'You already own this speaker',
        });
      }
      if (input.forUploadId) {
        await assertUploadInChannel(input.channelId, input.forUploadId);
      }

      await db
        .insert(SpeakerLink)
        .values({
          speakerId: input.speakerId,
          requestingChannelId: input.channelId,
          status: 'PENDING',
          requestedForUploadId: input.forUploadId ?? null,
          requestedById: ctx.session.appUserId,
        })
        .onConflictDoUpdate({
          target: [SpeakerLink.speakerId, SpeakerLink.requestingChannelId],
          set: {
            status: 'PENDING',
            requestedForUploadId: input.forUploadId ?? null,
            requestedById: ctx.session.appUserId,
            respondedById: null,
            respondedAt: null,
            grantedUploadId: null,
          },
        });

      return { success: true };
    }),

  // Pending requests from other channels to use THIS channel's speakers.
  getIncomingSpeakerLinkRequests: channelAdminProcedure
    .input(channelQuerySchema)
    .query(async ({ input }) => {
      const rows = await db
        .select({
          id: SpeakerLink.id,
          createdAt: SpeakerLink.createdAt,
          speakerId: Speaker.id,
          speakerName: Speaker.name,
          requestingChannelName: Channel.name,
          requestedForUploadId: SpeakerLink.requestedForUploadId,
        })
        .from(SpeakerLink)
        .innerJoin(Speaker, eq(SpeakerLink.speakerId, Speaker.id))
        .innerJoin(Channel, eq(SpeakerLink.requestingChannelId, Channel.id))
        .where(
          and(
            eq(Speaker.channelId, input.channelId),
            eq(SpeakerLink.status, 'PENDING'),
          ),
        )
        .orderBy(desc(SpeakerLink.createdAt));

      return rows.map((r) => ({
        ...r,
        requestedForUploadId: r.requestedForUploadId
          ? uuidTranslator.fromUUID(r.requestedForUploadId)
          : null,
      }));
    }),

  // This channel's outgoing link requests to other channels' speakers.
  getOutgoingSpeakerLinkRequests: channelProcedure.query(async ({ input }) => {
    const rows = await db
      .select({
        id: SpeakerLink.id,
        status: SpeakerLink.status,
        createdAt: SpeakerLink.createdAt,
        respondedAt: SpeakerLink.respondedAt,
        speakerName: Speaker.name,
        ownerChannelName: Channel.name,
        grantedUploadId: SpeakerLink.grantedUploadId,
      })
      .from(SpeakerLink)
      .innerJoin(Speaker, eq(SpeakerLink.speakerId, Speaker.id))
      .innerJoin(Channel, eq(Speaker.channelId, Channel.id))
      .where(eq(SpeakerLink.requestingChannelId, input.channelId))
      .orderBy(desc(SpeakerLink.createdAt));

    return rows.map((r) => ({
      ...r,
      grantedUploadId: r.grantedUploadId
        ? uuidTranslator.fromUUID(r.grantedUploadId)
        : null,
    }));
  }),

  approveSpeakerLink: channelAdminProcedure
    .input(approveSpeakerLinkSchema)
    .mutation(async ({ ctx, input }) => {
      const link = await loadOwnedSpeakerLink(
        input.channelId,
        input.linkId,
        isSiteAdmin(ctx),
      );

      if (input.scope === 'upload' && !link.requestedForUploadId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This request has no specific upload to grant',
        });
      }

      await db
        .update(SpeakerLink)
        .set({
          status: 'ACCEPTED',
          respondedById: ctx.session.appUserId,
          respondedAt: new Date(),
          grantedUploadId:
            input.scope === 'upload' ? link.requestedForUploadId : null,
        })
        .where(eq(SpeakerLink.id, link.id));

      return { success: true };
    }),

  declineSpeakerLink: channelAdminProcedure
    .input(speakerLinkActionSchema)
    .mutation(async ({ ctx, input }) => {
      const link = await loadOwnedSpeakerLink(
        input.channelId,
        input.linkId,
        isSiteAdmin(ctx),
      );
      await db
        .update(SpeakerLink)
        .set({
          status: 'DECLINED',
          respondedById: ctx.session.appUserId,
          respondedAt: new Date(),
        })
        .where(eq(SpeakerLink.id, link.id));
      return { success: true };
    }),

  // Requesting side cancels its own pending request.
  cancelSpeakerLinkRequest: channelAdminProcedure
    .input(speakerLinkActionSchema)
    .mutation(async ({ input }) => {
      const result = await db
        .update(SpeakerLink)
        .set({ status: 'CANCELLED' })
        .where(
          and(
            eq(SpeakerLink.id, input.linkId),
            eq(SpeakerLink.requestingChannelId, input.channelId),
          ),
        )
        .returning({ id: SpeakerLink.id });
      if (result.length === 0) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Request not found',
        });
      }
      return { success: true };
    }),

  // Untagged appearances of this channel's speakers on OTHER channels' uploads
  // (voice matches), each flagged if a tag request is already pending.
  getSpeakerAppearances: channelAdminProcedure
    .input(getSpeakerAppearancesSchema)
    .query(async ({ input }) => {
      const { appearances, total, hasMore } = await buildSpeakerAppearances({
        channelId: input.channelId,
        limit: input.limit,
        offset: input.offset,
      });
      const pending = await db
        .select({
          speakerId: SpeakerTagRequest.speakerId,
          uploadRecordId: SpeakerTagRequest.uploadRecordId,
          speakerLabel: SpeakerTagRequest.speakerLabel,
        })
        .from(SpeakerTagRequest)
        .innerJoin(Speaker, eq(Speaker.id, SpeakerTagRequest.speakerId))
        .where(
          and(
            eq(Speaker.channelId, input.channelId),
            eq(SpeakerTagRequest.status, 'PENDING'),
          ),
        );
      const pendingKeys = new Set(
        pending.map(
          (p) => `${p.speakerId}:${p.uploadRecordId}:${p.speakerLabel}`,
        ),
      );
      return {
        appearances: appearances.map((a) => ({
          ...a,
          requested: pendingKeys.has(
            `${a.speakerId}:${a.uploadId}:${a.speakerLabel}`,
          ),
        })),
        total,
        hasMore,
      };
    }),

  // Owner asks the content channel to tag its speaker on that upload.
  requestSpeakerTag: channelAdminProcedure
    .input(requestSpeakerTagSchema)
    .mutation(async ({ ctx, input }) => {
      const speaker = await db.query.Speaker.findFirst({
        columns: { id: true },
        where: (t, { and, eq, isNull }) =>
          and(
            eq(t.id, input.speakerId),
            eq(t.channelId, input.channelId),
            isNull(t.deletedAt),
          ),
      });
      if (!speaker) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Speaker not found',
        });
      }
      const upload = await db.query.UploadRecord.findFirst({
        columns: { id: true, channelId: true },
        where: (t, { eq }) => eq(t.id, input.uploadId),
      });
      if (!upload) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Upload not found' });
      }
      if (upload.channelId === input.channelId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'That upload is on your own channel',
        });
      }
      await db
        .insert(SpeakerTagRequest)
        .values({
          speakerId: input.speakerId,
          uploadRecordId: input.uploadId,
          speakerLabel: input.speakerLabel,
          requestedById: ctx.session.appUserId,
        })
        .onConflictDoUpdate({
          target: [
            SpeakerTagRequest.speakerId,
            SpeakerTagRequest.uploadRecordId,
            SpeakerTagRequest.speakerLabel,
          ],
          // Re-open a previously declined/cancelled request.
          set: {
            status: 'PENDING',
            requestedById: ctx.session.appUserId,
            respondedById: null,
            respondedAt: null,
          },
        });
      return { success: true };
    }),

  // The content channel's inbox: pending requests to tag a speaker on ITS
  // uploads. Owner channel = the speaker's channel.
  getIncomingTagRequests: channelAdminProcedure.query(async ({ input }) => {
    const rows = await db
      .select({
        id: SpeakerTagRequest.id,
        createdAt: SpeakerTagRequest.createdAt,
        speakerName: Speaker.name,
        ownerChannelName: Channel.name,
        uploadId: UploadRecord.id,
        uploadTitle: UploadRecord.title,
        speakerLabel: SpeakerTagRequest.speakerLabel,
      })
      .from(SpeakerTagRequest)
      .innerJoin(Speaker, eq(Speaker.id, SpeakerTagRequest.speakerId))
      .innerJoin(Channel, eq(Channel.id, Speaker.channelId))
      .innerJoin(
        UploadRecord,
        eq(UploadRecord.id, SpeakerTagRequest.uploadRecordId),
      )
      .where(
        and(
          eq(UploadRecord.channelId, input.channelId),
          eq(SpeakerTagRequest.status, 'PENDING'),
        ),
      )
      .orderBy(desc(SpeakerTagRequest.createdAt));
    return rows.map((r) => ({
      ...r,
      uploadId: uuidTranslator.fromUUID(r.uploadId),
    }));
  }),

  // Content channel (or a site admin) approves → tag the speaker on the upload.
  // Approval IS the cross-channel consent, so we attribute directly.
  approveTagRequest: channelAdminProcedure
    .input(tagRequestActionSchema)
    .mutation(async ({ ctx, input }) => {
      const [req] = await db
        .select({
          id: SpeakerTagRequest.id,
          speakerId: SpeakerTagRequest.speakerId,
          uploadRecordId: SpeakerTagRequest.uploadRecordId,
          speakerLabel: SpeakerTagRequest.speakerLabel,
          uploadChannelId: UploadRecord.channelId,
        })
        .from(SpeakerTagRequest)
        .innerJoin(
          UploadRecord,
          eq(UploadRecord.id, SpeakerTagRequest.uploadRecordId),
        )
        .where(eq(SpeakerTagRequest.id, input.requestId));
      if (!req) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Request not found',
        });
      }
      if (!isSiteAdmin(ctx) && req.uploadChannelId !== input.channelId) {
        throw new TRPCError({ code: 'FORBIDDEN' });
      }
      const now = new Date();
      await db.transaction(async (tx) => {
        await tx
          .update(SpeakerTagRequest)
          .set({
            status: 'ACCEPTED',
            respondedById: ctx.session.appUserId,
            respondedAt: now,
          })
          .where(eq(SpeakerTagRequest.id, req.id));
        await tx
          .insert(SpeakerAttribution)
          .values({
            uploadRecordId: req.uploadRecordId,
            speakerLabel: req.speakerLabel,
            speakerId: req.speakerId,
            createdById: ctx.session.appUserId,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [
              SpeakerAttribution.uploadRecordId,
              SpeakerAttribution.speakerLabel,
            ],
            set: { speakerId: req.speakerId, updatedAt: now },
          });
      });
      await startIndexMediaDocument(req.uploadRecordId);
      return { success: true };
    }),

  declineTagRequest: channelAdminProcedure
    .input(tagRequestActionSchema)
    .mutation(async ({ ctx, input }) => {
      const [req] = await db
        .select({
          id: SpeakerTagRequest.id,
          uploadChannelId: UploadRecord.channelId,
        })
        .from(SpeakerTagRequest)
        .innerJoin(
          UploadRecord,
          eq(UploadRecord.id, SpeakerTagRequest.uploadRecordId),
        )
        .where(eq(SpeakerTagRequest.id, input.requestId));
      if (!req) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Request not found',
        });
      }
      if (!isSiteAdmin(ctx) && req.uploadChannelId !== input.channelId) {
        throw new TRPCError({ code: 'FORBIDDEN' });
      }
      await db
        .update(SpeakerTagRequest)
        .set({
          status: 'DECLINED',
          respondedById: ctx.session.appUserId,
          respondedAt: new Date(),
        })
        .where(eq(SpeakerTagRequest.id, req.id));
      return { success: true };
    }),

  removeChannelMember: channelAdminProcedure
    .input(removeMemberSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          channelId: input.channelId,
          context: {
            memberToRemove: input.appUserId,
            removedBy: ctx.session.appUserId,
          },
        },
        'Removing channel member',
      );

      try {
        let wasAdmin = false;
        await db.transaction(async (tx) => {
          await tx.execute(sql`
            select ${Channel.id}
            from ${Channel}
            where ${Channel.id} = ${input.channelId}
            for update
          `);

          // Don't allow removing the last admin
          const [adminCountResult] = await tx
            .select({ count: count() })
            .from(ChannelMembership)
            .where(
              and(
                eq(ChannelMembership.channelId, input.channelId),
                eq(ChannelMembership.isAdmin, true),
              ),
            );

          const adminCount = adminCountResult?.count;

          const membershipToDelete = await tx.query.ChannelMembership.findFirst(
            {
              columns: { isAdmin: true, appUserId: true },
              where: (t, { and, eq }) =>
                and(
                  eq(t.channelId, input.channelId),
                  eq(t.appUserId, input.appUserId),
                ),
            },
          );

          if (!membershipToDelete) {
            moduleLogger.warn(
              {
                channelId: input.channelId,
                context: {
                  memberToRemove: input.appUserId,
                  removedBy: ctx.session.appUserId,
                },
              },
              'Membership not found',
            );
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Membership not found',
            });
          }

          wasAdmin = membershipToDelete.isAdmin;

          if (membershipToDelete.isAdmin && adminCount <= 1) {
            moduleLogger.warn(
              {
                channelId: input.channelId,
                context: {
                  memberToRemove: input.appUserId,
                  removedBy: ctx.session.appUserId,
                },
              },
              'Cannot remove last admin from channel',
            );
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Cannot remove the last admin from the channel',
            });
          }

          await tx
            .delete(ChannelMembership)
            .where(
              and(
                eq(ChannelMembership.channelId, input.channelId),
                eq(ChannelMembership.appUserId, input.appUserId),
              ),
            );
        });

        moduleLogger.info(
          {
            channelId: input.channelId,
            context: {
              memberRemoved: input.appUserId,
              removedBy: ctx.session.appUserId,
              wasAdmin,
            },
          },
          'Channel member removed successfully',
        );

        return { success: true };
      } catch (error) {
        if (error instanceof TRPCError) throw error;

        moduleLogger.error(
          {
            channelId: input.channelId,
            context: {
              memberToRemove: input.appUserId,
              removedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to remove channel member',
        );
        throw error;
      }
    }),

  getChannelUploads: channelProcedure
    .input(channelUploadsQuerySchema)
    .query(async ({ ctx, input }) => {
      const channel = await db.query.Channel.findFirst({
        columns: {
          id: true,
          name: true,
          slug: true,
          defaultUploadVisibility: true,
          defaultUploadLicense: true,
          defaultUploadCommentsEnabled: true,
          defaultUploadDownloadsEnabled: true,
        },
        with: {
          memberships: {
            columns: {
              isAdmin: true,
              canEdit: true,
              canUpload: true,
              canDownload: true,
            },
            with: {
              appUser: {
                columns: {
                  id: true,
                  role: true,
                },
              },
            },
          },
        },
        where: (t, { eq }) => eq(t.id, input.channelId),
      });

      if (!channel) {
        moduleLogger.warn('Channel not found for uploads');

        throw new TRPCError({ code: 'NOT_FOUND' });
      }

      const offset = (input.page - 1) * input.limit;
      const escapedSearch = input.search
        ? escapeLikePattern(input.search)
        : undefined;

      const viewCountSq = db
        .select({
          uploadRecordId: UploadView.uploadRecordId,
          cnt: count().as('view_cnt'),
        })
        .from(UploadView)
        .where(isPlay)
        .groupBy(UploadView.uploadRecordId)
        .as('view_counts');

      const commentCountSq = db
        .select({
          uploadRecordId: UploadUserComment.uploadRecordId,
          cnt: count().as('comment_cnt'),
        })
        .from(UploadUserComment)
        .where(isNull(UploadUserComment.hiddenAt))
        .groupBy(UploadUserComment.uploadRecordId)
        .as('comment_counts');

      const uploadsWhere = and(
        eq(UploadRecord.channelId, input.channelId),
        // Deleted uploads are tombstoned until their delete workflow removes
        // them; the dashboard counts already leave them out.
        isNull(UploadRecord.deletedAt),
        ...(input.search
          ? [ilike(UploadRecord.title, `%${escapedSearch}%`)]
          : []),
        or(
          eq(UploadRecord.visibility, 'PUBLIC'),
          eq(UploadRecord.visibility, 'UNLISTED'),
          eq(UploadRecord.visibility, 'PRIVATE'),
        ),
      );

      const uploadSortColumn =
        input.sort === 'title'
          ? UploadRecord.title
          : input.sort === 'visibility'
            ? sql<string>`${UploadRecord.visibility}::text`
            : input.sort === 'views'
              ? sql<number>`coalesce(${viewCountSq.cnt}, 0)`
              : UploadRecord.createdAt;
      const uploadSortDirection = input.direction === 'asc' ? asc : desc;

      const [uploads, totalCountResult] = await Promise.all([
        db
          .select({
            id: UploadRecord.id,
            title: UploadRecord.title,
            description: UploadRecord.description,
            visibility: UploadRecord.visibility,
            scheduledPublishAt: UploadRecord.scheduledPublishAt,
            createdAt: UploadRecord.createdAt,
            lengthSeconds: UploadRecord.lengthSeconds,
            finalizedUploadKey: UploadRecord.finalizedUploadKey,
            appUserId: UploadRecord.appUserId,
            defaultThumbnailPath: UploadRecord.defaultThumbnailPath,
            overrideThumbnailPath: UploadRecord.overrideThumbnailPath,
            storageLocation: UploadRecord.storageLocation,
            channelDefaultThumbnailPath: Channel.defaultThumbnailPath,
            channelDefaultThumbnailLocation: Channel.defaultThumbnailLocation,
            isFeatured: isNotNull(FeaturedUpload.uploadRecordId).mapWith(
              Boolean,
            ),
            viewCount: sql<number>`coalesce(${viewCountSq.cnt}, 0)::int`,
            commentCount: sql<number>`coalesce(${commentCountSq.cnt}, 0)::int`,
          })
          .from(UploadRecord)
          .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
          .leftJoin(
            FeaturedUpload,
            eq(UploadRecord.id, FeaturedUpload.uploadRecordId),
          )
          .leftJoin(
            viewCountSq,
            eq(UploadRecord.id, viewCountSq.uploadRecordId),
          )
          .leftJoin(
            commentCountSq,
            eq(UploadRecord.id, commentCountSq.uploadRecordId),
          )
          .where(uploadsWhere)
          .orderBy(uploadSortDirection(uploadSortColumn), desc(UploadRecord.id))
          .offset(offset)
          .limit(input.limit),
        db
          .select({ count: count() })
          .from(UploadRecord)
          .where(
            and(
              eq(UploadRecord.channelId, input.channelId),
              isNull(UploadRecord.deletedAt),
              ...(input.search
                ? [ilike(UploadRecord.title, `%${escapedSearch}%`)]
                : []),
            ),
          )
          .then((r) => r[0]?.count),
      ]);

      const totalCount = Number(totalCountResult ?? 0);
      const totalPages = Math.ceil(totalCount / input.limit);

      const uploadsWithThumbnails = uploads.map((upload) => {
        const thumbnailUrl = resolveThumbnailUrl({
          storageLocation: upload.storageLocation,
          overrideThumbnailPath: upload.overrideThumbnailPath,
          defaultThumbnailPath: upload.defaultThumbnailPath,
          channelDefaultThumbnailPath: upload.channelDefaultThumbnailPath,
          channelDefaultThumbnailLocation:
            upload.channelDefaultThumbnailLocation,
          size: 'table',
        });

        return {
          id: upload.id,
          title: upload.title,
          description: upload.description,
          visibility: upload.visibility,
          scheduledPublishAt: upload.scheduledPublishAt,
          createdAt: upload.createdAt,
          lengthSeconds: upload.lengthSeconds,
          finalizedUploadKey: upload.finalizedUploadKey,
          thumbnailUrl,
          isFeatured: upload.isFeatured,
          // Whether the caller may open this upload's edit page.
          canEdit: canEditUpload(ctx, upload),
          _count: {
            uploadViews: upload.viewCount,
            userComments: upload.commentCount,
          },
        };
      });

      return {
        channel: {
          ...channel,
          userMembership: ctx.membership,
        },
        uploads: uploadsWithThumbnails,
        pagination: {
          page: input.page,
          limit: input.limit,
          totalCount,
          totalPages,
        },
      };
    }),

  createUploadRecord: channelUploadProcedure
    .input(createUploadSchema)
    .mutation(async ({ ctx, input }) => {
      // Limit here too, not only when the file starts, so a member who hits
      // the limit isn't left with an empty record for every refused file.
      if (!ctx.canEdit) {
        await enforceMediaUploadLimit(ctx.session.appUserId);
      }

      const channel = await db.query.Channel.findFirst({
        columns: {
          defaultUploadVisibility: true,
          defaultUploadLicense: true,
          defaultUploadCommentsEnabled: true,
          defaultUploadDownloadsEnabled: true,
        },
        where: (t, { eq }) => eq(t.id, input.channelId),
      });

      if (!channel) {
        throw new TRPCError({ code: 'NOT_FOUND' });
      }

      const [record] = await db
        .insert(UploadRecord)
        .values({
          license: channel.defaultUploadLicense ?? UploadLicense.enumValues[0],
          visibility: channel.defaultUploadVisibility ?? 'PRIVATE',
          userCommentsEnabled: channel.defaultUploadCommentsEnabled ?? true,
          downloadsEnabled: channel.defaultUploadDownloadsEnabled ?? true,
          originalFileName: input.originalFileName,
          // Pre-fill the title from the file name so the new upload's edit page
          // opens with a sensible default the user can accept or tweak.
          title: input.originalFileName
            ? titleFromFileName(input.originalFileName) || null
            : null,
          awaitingDetails: true,
          channelId: input.channelId,
          appUserId: ctx.session.appUser.id,
          uploadFinalized: false,
          variants: [],
          updatedAt: new Date(),
          score: 0,
          transcodingProgress: 0,
          storageLocation: await initialRecordLocation(),
        })
        .returning({ id: UploadRecord.id });

      if (!record) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create upload record',
        });
      }
      return record.id;
    }),

  deleteUploadRecord: channelAdminProcedure
    .input(deleteUploadSchema)
    .mutation(async ({ input }) => {
      // Verify the upload belongs to this channel
      const upload = await db.query.UploadRecord.findFirst({
        columns: {
          id: true,
          channelId: true,
        },
        where: (t, { and, eq }) =>
          and(eq(t.id, input.uploadId), eq(t.channelId, input.channelId)),
      });

      if (!upload) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Upload not found',
        });
      }

      // Start the delete workflow
      await deleteUpload(input.uploadId);

      // Tombstone now rather than when the workflow gets to it, so lists and
      // counts fetched right after this (the dashboard refreshes them) already
      // leave the upload out. Same write as the workflow's markUploadDeleted,
      // which keeps the first deletedAt; done after the start so a failed start
      // doesn't hide an upload that is never deleted.
      // The delete has started either way, so a failed write here is logged,
      // not reported: the workflow writes the same tombstone.
      try {
        await db
          .update(UploadRecord)
          .set({
            visibility: 'PRIVATE',
            deletedAt: sql`coalesce(${UploadRecord.deletedAt}, now())`,
            updatedAt: new Date(),
          })
          .where(eq(UploadRecord.id, input.uploadId));
      } catch (error) {
        moduleLogger.error(
          {
            uploadId: input.uploadId,
            context: {
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to tombstone upload after starting its delete',
        );
      }

      return { success: true, uploadId: input.uploadId };
    }),

  bulkSetVisibility: channelEditProcedure
    .input(bulkSetVisibilitySchema)
    .mutation(async ({ input }) => {
      if (input.uploadIds.length === 0) {
        return {
          success: true,
          updatedCount: 0,
          visibility: input.visibility,
        };
      }

      // Verify all uploads belong to this channel
      const uploads = await db.query.UploadRecord.findMany({
        columns: {
          id: true,
          channelId: true,
        },
        where: (t, { and, inArray, eq }) =>
          and(inArray(t.id, input.uploadIds), eq(t.channelId, input.channelId)),
      });

      if (uploads.length !== input.uploadIds.length) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Some uploads not found or do not belong to this channel',
        });
      }

      // Update visibility for all uploads
      await db
        .update(UploadRecord)
        .set({
          visibility: input.visibility,
          // An explicit visibility change replaces any pending schedule; the
          // stale timer finds the schedule gone when it wakes and exits.
          scheduledPublishAt: null,
          scheduledVisibility: null,
          // Publishing from the list, where the titles show, accepts them.
          ...(input.visibility === 'PUBLIC' ? { awaitingDetails: false } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            inArray(UploadRecord.id, input.uploadIds),
            eq(UploadRecord.channelId, input.channelId),
          ),
        );

      await wakeAnnouncers(input.uploadIds);
      await reindexUploads(input.uploadIds);

      return {
        success: true,
        updatedCount: input.uploadIds.length,
        visibility: input.visibility,
      };
    }),

  getUploadRecord: uploadEditProcedure
    .input(uploadQuerySchema)
    .query(async ({ ctx, input }) => {
      const upload = await db.query.UploadRecord.findFirst({
        columns: {
          id: true,
          title: true,
          description: true,
          license: true,
          visibility: true,
          publishedAt: true,
          scheduledPublishAt: true,
          scheduledVisibility: true,
          userCommentsEnabled: true,
          downloadsEnabled: true,
          awaitingDetails: true,
          announcement: true,
          defaultThumbnailPath: true,
          overrideThumbnailPath: true,
          autoThumbnailPath: true,
          customThumbnailPath: true,
          useChannelDefaultThumbnail: true,
          thumbnailChosenAt: true,
          storageLocation: true,
          thumbnailCount: true,
          uploadFinalized: true,
          finalizedUploadKey: true,
          transcodingFinishedAt: true,
          transcribingFinishedAt: true,
          transcodingProgress: true,
          transcribingProgress: true,
          transcriptLanguage: true,
          languageOverride: true,
          variants: true,
          probe: true,
          // Site-admin debug bundle (gated below; see `debug`).
          createdAt: true,
          updatedAt: true,
          uploadSizeBytes: true,
          lengthSeconds: true,
          originalFileName: true,
          transcodingStartedAt: true,
          transcribingStartedAt: true,
          transcodePipelineVersion: true,
          transcriptPipelineVersion: true,
          transcodeEncoder: true,
        },
        with: {
          featuredUpload: {
            columns: {
              uploadRecordId: true,
            },
          },
          channel: {
            columns: {
              id: true,
              name: true,
              defaultThumbnailPath: true,
              defaultThumbnailLocation: true,
              defaultLanguage: true,
            },
            with: {
              memberships: {
                columns: {
                  isAdmin: true,
                  canEdit: true,
                  canDownload: true,
                  appUserId: true,
                },
                with: {
                  appUser: {
                    columns: {
                      id: true,
                      role: true,
                    },
                  },
                },
              },
            },
          },
          uploadListEntries: {
            columns: {},
            with: {
              uploadList: {
                columns: {
                  id: true,
                  title: true,
                  type: true,
                  channelId: true,
                },
              },
            },
          },
        },
        where: (t, { and, eq }) =>
          and(eq(t.id, input.uploadId), eq(t.channelId, input.channelId)),
      });

      if (!upload) {
        moduleLogger.warn('Upload not found');

        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Upload not found or access denied',
        });
      }

      const userMembership = upload.channel.memberships.find(
        (m) => m.appUser.id === ctx.session.appUser.id,
      );

      const {
        defaultThumbnailPath,
        overrideThumbnailPath,
        autoThumbnailPath,
        customThumbnailPath,
        storageLocation,
        thumbnailCount,
        featuredUpload,
        variants,
        probe,
        uploadListEntries,
        // Pulled out so they only reach the client inside the site-admin
        // `debug` bundle below, never the default payload.
        createdAt,
        updatedAt,
        uploadSizeBytes,
        lengthSeconds,
        originalFileName,
        transcodingStartedAt,
        transcribingStartedAt,
        transcodePipelineVersion,
        transcriptPipelineVersion,
        transcodeEncoder,
        awaitingDetails,
        announcement,
        ...uploadRest
      } = upload;
      const thumbnailPath = overrideThumbnailPath ?? defaultThumbnailPath;

      const {
        defaultThumbnailPath: channelDefaultThumbnailPath,
        defaultThumbnailLocation: channelDefaultThumbnailLocation,
        ...channelRest
      } = upload.channel;
      const channelDefaultThumbnailUrl = imageUrl(
        channelDefaultThumbnailLocation,
        channelDefaultThumbnailPath,
      );
      // With no thumbnail of its own the upload shows the channel default
      // everywhere (see resolveThumbnailUrl), so preview it the same way here.
      const hasOwnThumbnail = thumbnailPath !== null;
      const thumbnailUrl = hasOwnThumbnail
        ? imageUrl(storageLocation, thumbnailPath)
        : channelDefaultThumbnailUrl;
      const overrideThumbnailUrl = imageUrl(
        storageLocation,
        overrideThumbnailPath,
      );
      // The video's automatic frame, whether or not it's the one shown. Rows
      // transcoded before `autoThumbnailPath` existed still hold it in
      // `defaultThumbnailPath`.
      const videoThumbnailUrl = imageUrl(
        storageLocation,
        autoThumbnailPath ?? defaultThumbnailPath,
      );

      // The editor's last uploaded image, whether or not it's the one shown.
      // Rows from before `customThumbnailPath` only have it as the override.
      const uploadedThumbnailPath =
        customThumbnailPath ??
        (overrideThumbnailPath && !isVideoFrame(overrideThumbnailPath)
          ? overrideThumbnailPath
          : null);
      const uploadedThumbnailUrl = imageUrl(
        storageLocation,
        uploadedThumbnailPath,
      );
      // What the upload shows. A picked frame that is the automatic frame
      // counts as 'video'. 'pending' = nothing of its own yet while it may
      // still get an automatic frame (transcoding unfinished) and the editor
      // hasn't chosen the channel default; once transcoding is done without
      // one (audio-only, or no frame extracted) it shows the channel default.
      const videoThumbnailPath = autoThumbnailPath ?? defaultThumbnailPath;
      const thumbnailSource:
        | 'uploaded'
        | 'frame'
        | 'video'
        | 'channelDefault'
        | 'pending' = overrideThumbnailPath
        ? !isVideoFrame(overrideThumbnailPath)
          ? 'uploaded'
          : overrideThumbnailPath === videoThumbnailPath
            ? 'video'
            : 'frame'
        : defaultThumbnailPath
          ? 'video'
          : uploadRest.useChannelDefaultThumbnail ||
              uploadRest.transcodingFinishedAt
            ? 'channelDefault'
            : 'pending';

      // Generate media source URLs based on available variants
      const hasVideo = variants.some((v) => v.startsWith('VIDEO'));
      const hasAudio = variants.includes('AUDIO');

      const mediaSource = hasVideo
        ? transcodedFileUrl(
            storageLocation,
            `${upload.id}/master.m3u8`,
            uploadRest.transcodingFinishedAt,
          )
        : null;

      const audioSource = hasAudio
        ? transcodedFileUrl(
            storageLocation,
            `${upload.id}/AUDIO.m3u8`,
            uploadRest.transcodingFinishedAt,
          )
        : null;

      const generatedThumbnailCount =
        hasVideo && thumbnailCount !== null
          ? Math.min(Math.max(thumbnailCount ?? 0, 0), MAX_GENERATED_THUMBNAILS)
          : 0;
      const generatedThumbnailsReady = hasVideo && thumbnailCount !== null;
      const generatedThumbnails = Array.from(
        { length: generatedThumbnailCount },
        (_, offset) => {
          const index = offset + 1;
          const path = generatedThumbnailPath(upload.id, index);

          return {
            index,
            url: getPublicImageUrl(getPublicMediaUrl(storageLocation, path), {
              resize: { width: 320 },
            }),
            isSelected: path === thumbnailPath,
          };
        },
      );

      // For site admins, check if there's an active workflow for failed uploads
      let hasActiveWorkflow = false;
      if (
        ctx.isSiteAdmin &&
        upload.uploadFinalized &&
        upload.finalizedUploadKey &&
        (!upload.transcodingFinishedAt || !upload.transcribingFinishedAt)
      ) {
        try {
          const temporalClient = await client;
          const workflowId = makeProcessMediaWorkflowId(
            upload.finalizedUploadKey,
          );
          const handle = temporalClient.workflow.getHandle(workflowId);
          const description = await handle.describe();
          hasActiveWorkflow = description.status.name === 'RUNNING';
        } catch {
          // Workflow doesn't exist
        }
      }

      // Filter uploadListEntries to the single series belonging to this channel
      const seriesEntry = uploadListEntries.find(
        (e) =>
          e.uploadList.type === 'SERIES' &&
          e.uploadList.channelId === input.channelId,
      );

      // Jev's pick of an ongoing series, while the upload isn't in one and
      // nobody has dismissed it.
      const seriesSuggestion = seriesEntry
        ? null
        : await db
            .select({ id: UploadList.id, title: UploadList.title })
            .from(UploadSeriesSuggestion)
            .innerJoin(
              UploadList,
              eq(UploadList.id, UploadSeriesSuggestion.uploadListId),
            )
            .where(
              and(
                eq(UploadSeriesSuggestion.uploadRecordId, input.uploadId),
                isNull(UploadSeriesSuggestion.dismissedAt),
                eq(UploadList.channelId, input.channelId),
                eq(UploadList.type, 'SERIES'),
              ),
            )
            .then((r) => r[0] ?? null);

      // Internal processing metadata, surfaced only to site admins via the
      // upload page's debug modal.
      const debug = ctx.isSiteAdmin
        ? {
            createdAt,
            updatedAt,
            originalFileName,
            uploadSizeBytes:
              uploadSizeBytes != null ? Number(uploadSizeBytes) : null,
            lengthSeconds,
            transcodePipelineVersion,
            transcriptPipelineVersion,
            transcodeEncoder,
            variants,
            finalizedUploadKey: upload.finalizedUploadKey,
            transcodingStartedAt,
            transcodingFinishedAt: upload.transcodingFinishedAt,
            transcribingStartedAt,
            transcribingFinishedAt: upload.transcribingFinishedAt,
          }
        : null;

      return {
        upload: {
          ...uploadRest,
          // Followers will be told about it once someone saves its details.
          awaitingDetails: awaitingDetails && announcement === 'PENDING',
          thumbnailUrl,
          overrideThumbnailUrl,
          channelDefaultThumbnailUrl,
          videoThumbnailUrl,
          uploadedThumbnailUrl,
          thumbnailSource,
          generatedThumbnailsReady,
          generatedThumbnails,
          isFeatured: featuredUpload !== null,
          mediaSource,
          audioSource,
          series: seriesEntry
            ? {
                id: seriesEntry.uploadList.id,
                title: seriesEntry.uploadList.title,
                type: seriesEntry.uploadList.type,
              }
            : null,
          seriesSuggestion,
          hasActiveWorkflow,
          // A video with no audio track finishes without a transcript, so
          // there are no speakers to label. True when the probe can't tell.
          hasAudio: storedProbeHasAudio(probe) !== false,
          debug,
        },
        channel: {
          ...channelRest,
          userMembership,
        },
      };
    }),

  setGeneratedThumbnail: uploadEditProcedure
    .input(
      uploadQuerySchema.extend({
        thumbnailIndex: z.number().int().min(1).max(MAX_GENERATED_THUMBNAILS),
      }),
    )
    .mutation(async ({ input }) => {
      const upload = await db.query.UploadRecord.findFirst({
        columns: {
          id: true,
          thumbnailCount: true,
          variants: true,
          storageLocation: true,
        },
        where: (t, { and, eq }) =>
          and(eq(t.id, input.uploadId), eq(t.channelId, input.channelId)),
      });

      if (!upload) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Upload not found or access denied',
        });
      }

      const hasVideo = upload.variants.some((variant) =>
        variant.startsWith('VIDEO'),
      );
      if (
        !hasVideo ||
        !upload.thumbnailCount ||
        input.thumbnailIndex > upload.thumbnailCount
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'That generated thumbnail is not available',
        });
      }

      const path = generatedThumbnailPath(upload.id, input.thumbnailIndex);
      await db
        .update(UploadRecord)
        .set({
          // Keep an uploaded image being replaced so the editor can switch
          // back to it.
          customThumbnailPath: keptCustomThumbnailPath,
          customThumbnailBlurhash: keptCustomThumbnailBlurhash,
          overrideThumbnailPath: path,
          // A blurhash from a previous uploaded thumbnail would no longer
          // describe this generated frame.
          overrideThumbnailBlurhash: null,
          useChannelDefaultThumbnail: false,
          thumbnailChosenAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(UploadRecord.id, upload.id));

      return {
        thumbnailUrl: imageUrl(upload.storageLocation, path),
      };
    }),

  // Switch the upload's thumbnail to one the editor can always come back to:
  //
  // - `video`: the video's automatic frame.
  // - `channelDefault`: nothing of the upload's own, so it falls back to the
  //   channel's default. `useChannelDefaultThumbnail` keeps a later reprocess
  //   from reinstalling an automatic default (see the background
  //   updateUploadRecord activity).
  // - `uploaded`: the editor's last uploaded image.
  //
  // Before switching, the automatic frame is preserved in `autoThumbnailPath`
  // (older rows only have it in `defaultThumbnailPath`) and an uploaded
  // override in `customThumbnailPath` (older rows only have it as the
  // override), so every choice stays reversible. Generated frames stay in
  // storage and remain selectable. Stamps `thumbnailChosenAt` so a custom
  // image still processing from earlier doesn't overwrite this choice.
  setThumbnailSource: uploadEditProcedure
    .input(
      uploadQuerySchema.extend({
        source: z.enum(['video', 'channelDefault', 'uploaded']),
      }),
    )
    .mutation(async ({ input }) => {
      const { source } = input;
      // All SET expressions read the row as it was before this UPDATE.
      const autoPath = sql`coalesce(${UploadRecord.autoThumbnailPath}, ${UploadRecord.defaultThumbnailPath})`;
      const autoBlurhash = sql`case when ${UploadRecord.autoThumbnailPath} is null then ${UploadRecord.defaultThumbnailBlurhash} else ${UploadRecord.autoThumbnailBlurhash} end`;
      const customPath = keptCustomThumbnailPath;
      const customBlurhash = keptCustomThumbnailBlurhash;

      const [updated] = await db
        .update(UploadRecord)
        .set({
          autoThumbnailPath: autoPath,
          autoThumbnailBlurhash: autoBlurhash,
          customThumbnailPath: customPath,
          customThumbnailBlurhash: customBlurhash,
          overrideThumbnailPath: source === 'uploaded' ? customPath : null,
          overrideThumbnailBlurhash:
            source === 'uploaded' ? customBlurhash : null,
          // An override wins over the default, so 'uploaded' leaves it alone.
          ...(source === 'video'
            ? {
                defaultThumbnailPath: autoPath,
                defaultThumbnailBlurhash: autoBlurhash,
              }
            : source === 'channelDefault'
              ? { defaultThumbnailPath: null, defaultThumbnailBlurhash: null }
              : {}),
          useChannelDefaultThumbnail: source === 'channelDefault',
          thumbnailChosenAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(UploadRecord.id, input.uploadId),
            eq(UploadRecord.channelId, input.channelId),
            // Can't switch to a thumbnail the upload doesn't have.
            source === 'video'
              ? sql`${autoPath} is not null`
              : source === 'uploaded'
                ? sql`${customPath} is not null`
                : undefined,
          ),
        )
        .returning({ id: UploadRecord.id });

      if (!updated) {
        // For 'video'/'uploaded' the row may exist without that thumbnail.
        const exists =
          source !== 'channelDefault' &&
          (await db.query.UploadRecord.findFirst({
            columns: { id: true },
            where: (t, { and, eq }) =>
              and(eq(t.id, input.uploadId), eq(t.channelId, input.channelId)),
          }));
        throw exists
          ? new TRPCError({
              code: 'BAD_REQUEST',
              message:
                source === 'video'
                  ? 'This upload has no video thumbnail yet'
                  : 'This upload has no uploaded thumbnail',
            })
          : new TRPCError({
              code: 'NOT_FOUND',
              message: 'Upload not found or access denied',
            });
      }
    }),

  updateUploadRecord: uploadEditProcedure
    .input(updateUploadSchema)
    .mutation(async ({ input }) => {
      const upload = await db.query.UploadRecord.findFirst({
        columns: { id: true, scheduledPublishAt: true },
        where: (t, { and, eq }) =>
          and(eq(t.id, input.uploadId), eq(t.channelId, input.channelId)),
      });

      if (!upload) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Upload not found or access denied',
        });
      }

      await keepUploadFromSweeper(input.uploadId);
      return persistUploadMetadata({
        uploadId: input.uploadId,
        channelId: input.channelId,
        previousScheduledPublishAt: upload.scheduledPublishAt,
        fields: input,
      });
    }),

  /**
   * Set the language the upload is spoken in, for when Whisper detected the
   * wrong one, or clear it (null). A transcribed upload whose transcript is
   * in another language is transcribed again, forced to the new one; that
   * run reindexes it at the end. Otherwise only its search doc changes.
   * Refused while the upload is processing, since a run already transcribing
   * wouldn't pick it up. Clearing keeps the current transcript and its
   * language; the next transcription (a new file, a reprocess) detects it.
   */
  setUploadLanguage: uploadEditProcedure
    .input(setUploadLanguageSchema)
    .mutation(async ({ ctx, input }) => {
      const upload = await db.query.UploadRecord.findFirst({
        columns: {
          id: true,
          uploadFinalized: true,
          uploadFinalizedAt: true,
          finalizedUploadKey: true,
          transcribingFinishedAt: true,
          transcriptLanguage: true,
          languageOverride: true,
          probe: true,
        },
        where: (t, { and, eq, isNull }) =>
          and(
            eq(t.id, input.uploadId),
            eq(t.channelId, input.channelId),
            isNull(t.deletedAt),
          ),
      });

      if (!upload) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Upload not found or access denied',
        });
      }

      const workflowId = upload.finalizedUploadKey
        ? makeProcessMediaWorkflowId(upload.finalizedUploadKey)
        : null;
      let processing: boolean;
      try {
        processing = await isUploadProcessing(upload.id, workflowId);
      } catch (err) {
        moduleLogger.error(
          {
            uploadId: upload.id,
            err: err instanceof Error ? err : new Error(String(err)),
          },
          'Could not check whether the upload is processing',
        );
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Could not change the language. Please try again.',
        });
      }
      if (processing) {
        throw new TRPCError({
          code: 'CONFLICT',
          message:
            'This upload is still processing. Change its language once processing finishes.',
        });
      }

      const retranscribe =
        input.language !== null &&
        input.language !== upload.transcriptLanguage?.toLowerCase() &&
        upload.uploadFinalized &&
        workflowId !== null &&
        upload.transcribingFinishedAt !== null &&
        // The transcript is of the current file. A replacement finalized
        // since hasn't started processing yet: its own run reads the saved
        // language, and starting one here would take its workflow id.
        (upload.uploadFinalizedAt === null ||
          upload.transcribingFinishedAt > upload.uploadFinalizedAt) &&
        storedProbeHasAudio(upload.probe) !== false;

      if (retranscribe) {
        // Each one runs the GPU transcriber over the whole recording.
        const limit = await consumeTokenBucketWithFallback({
          key: `upload-retranscribe:${ctx.session.appUserId}`,
          cost: 1,
          ...RETRANSCRIBE_BUCKET,
        });
        if (!limit.allowed) {
          throw new TRPCError({
            code: 'TOO_MANY_REQUESTS',
            message: `Too many language changes. Try again in ${Math.ceil(limit.retryAfterSeconds)} seconds.`,
          });
        }
      }

      await db
        .update(UploadRecord)
        .set({ languageOverride: input.language })
        .where(eq(UploadRecord.id, upload.id));

      if (!retranscribe || !workflowId) {
        await reindexUploads([upload.id]);
        return { retranscribing: false };
      }

      const links = uploadDashboardLinks(input.channelId, upload.id);
      try {
        await startBackground('processMediaWorkflow', {
          taskQueue: BACKGROUND_QUEUE,
          workflowId,
          ...staticMeta({ summary: 'Transcribe in a new language', links }),
          args: [upload.id, 'transcribe', true, links],
          priority: { priorityKey: PRIORITY_USER },
          retry: { maximumAttempts: 2 },
          // Like every upload's processing run, so searches by upload (and
          // isUploadProcessing) find it.
          typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: upload.id }],
        });
      } catch (err) {
        moduleLogger.error(
          {
            uploadId: upload.id,
            err: err instanceof Error ? err : new Error(String(err)),
          },
          'Failed to start transcription in the new language',
        );
        // Another start won the race (an admin retry, say). It may have read
        // this language already, so keep it rather than leave the saved
        // value disagreeing with the transcript being made.
        if (
          err instanceof Error &&
          err.name === 'WorkflowExecutionAlreadyStartedError'
        ) {
          throw new TRPCError({
            code: 'CONFLICT',
            message:
              'This upload is already processing. Check its language once processing finishes.',
          });
        }
        // Nothing started: put the old language back, so the editor can try
        // again (the same choice would otherwise look saved and change
        // nothing). Only if it's still this request's, so a concurrent change
        // isn't undone.
        await db
          .update(UploadRecord)
          .set({ languageOverride: upload.languageOverride })
          .where(
            and(
              eq(UploadRecord.id, upload.id),
              input.language === null
                ? isNull(UploadRecord.languageOverride)
                : eq(UploadRecord.languageOverride, input.language),
            ),
          );
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message:
            'Transcribing in that language failed to start. Please try again.',
        });
      }
      return { retranscribing: true };
    }),

  /**
   * Partial update for the upload API. Locks the upload row, merges metadata,
   * validates the series target, then writes metadata and the series move in
   * the same transaction — so a rejected request changes nothing, and two
   * concurrent PATCHes that touch different fields cannot undo each other.
   */
  patchUploadRecord: uploadEditProcedure
    .input(patchUploadRecordSchema)
    .mutation(async ({ ctx, input }) => {
      const {
        channelId,
        uploadId,
        seriesId: nextSeriesId,
        ...metadataPatch
      } = input;
      const metadataChanged = Object.values(metadataPatch).some(
        (value) => value !== undefined,
      );
      const seriesTouched = nextSeriesId !== undefined;

      const persisted = await db.transaction(async (tx) => {
        const [upload] = await tx
          .select({
            id: UploadRecord.id,
            title: UploadRecord.title,
            description: UploadRecord.description,
            license: UploadRecord.license,
            visibility: UploadRecord.visibility,
            publishedAt: UploadRecord.publishedAt,
            scheduledPublishAt: UploadRecord.scheduledPublishAt,
            scheduledVisibility: UploadRecord.scheduledVisibility,
            userCommentsEnabled: UploadRecord.userCommentsEnabled,
            downloadsEnabled: UploadRecord.downloadsEnabled,
          })
          .from(UploadRecord)
          .where(
            and(
              eq(UploadRecord.id, uploadId),
              eq(UploadRecord.channelId, channelId),
            ),
          )
          .for('update');

        if (!upload) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Upload not found or access denied',
          });
        }

        let metadataFields: UploadMetadataFields | null = null;
        if (metadataChanged) {
          const form = mergeUploadRecordPatch(upload, metadataPatch);
          const parsed = uploadFormSchema.safeParse(form);
          if (!parsed.success) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: parsed.error.issues[0]?.message ?? 'Invalid upload',
              cause: parsed.error,
            });
          }
          metadataFields = parsed.data;
        }

        let currentSeriesId: string | null = null;
        let seriesChanged = false;
        if (seriesTouched) {
          const [currentSeries] = await tx
            .select({ listId: UploadList.id })
            .from(UploadListEntry)
            .innerJoin(
              UploadList,
              eq(UploadList.id, UploadListEntry.uploadListId),
            )
            .where(
              and(
                eq(UploadListEntry.uploadRecordId, uploadId),
                eq(UploadList.channelId, channelId),
                eq(UploadList.type, 'SERIES'),
              ),
            )
            .limit(1)
            // Only the entry: the upload row lock above already serializes
            // moves of this upload. Locking the current series row as well
            // would let two uploads swapping between the same two series
            // lock those rows in opposite orders and deadlock.
            .for('update', { of: UploadListEntry });

          currentSeriesId = currentSeries?.listId ?? null;
          seriesChanged = nextSeriesId !== currentSeriesId;

          if (seriesChanged && nextSeriesId) {
            const [series] = await tx
              .select({
                id: UploadList.id,
                type: UploadList.type,
                channelId: UploadList.channelId,
              })
              .from(UploadList)
              .where(eq(UploadList.id, nextSeriesId))
              .for('update');

            if (
              !series ||
              series.channelId !== channelId ||
              series.type !== 'SERIES'
            ) {
              throw new TRPCError({
                code: 'NOT_FOUND',
                message:
                  'Series not found in this channel. List the channel series to get valid ids.',
              });
            }
          }
        }

        // Writes happen only after every check above succeeds, so a rejected
        // series target (or invalid form) rolls back with no partial state.
        let metadataResult: Awaited<
          ReturnType<typeof persistUploadMetadata>
        > | null = null;
        if (metadataFields) {
          metadataResult = await persistUploadMetadata({
            uploadId,
            channelId,
            previousScheduledPublishAt: upload.scheduledPublishAt,
            fields: metadataFields,
            executor: tx,
            syncAfterCommit: false,
          });
        }

        if (seriesChanged) {
          if (currentSeriesId) {
            await tx
              .delete(UploadListEntry)
              .where(
                and(
                  eq(UploadListEntry.uploadListId, currentSeriesId),
                  eq(UploadListEntry.uploadRecordId, uploadId),
                ),
              );
          }
          if (nextSeriesId) {
            await tx.insert(UploadListEntry).values({
              uploadListId: nextSeriesId,
              uploadRecordId: uploadId,
            });
          }
          await closeSeriesSuggestion(tx, {
            uploadId,
            appUserId: ctx.session.appUserId,
          });
        }

        return metadataResult;
      });

      if (persisted) {
        await finalizeUploadMetadataSideEffects({
          uploadId: persisted.upload.id,
          channelId,
          scheduleChanged: persisted.scheduleChanged,
          scheduledPublishAt: persisted.schedule.scheduledPublishAt,
          metadataEditedAt: persisted.metadataEditedAt,
        });
        return { success: true, upload: persisted.upload };
      }

      return { success: true };
    }),

  createMultipartUpload: channelProcedure
    .input(
      multipartUploadSchema.and(
        z.object({
          postProcess: z.enum([
            'media',
            'thumbnail',
            'channelAvatar',
            'channelDefaultThumbnail',
            'channelCover',
          ]),
        }),
      ),
    )
    .mutation(
      async ({
        ctx,
        input: { channelId, targetId, uploadMimeType, bytes, postProcess },
      }) => {
        // Bind the workflow target to the authorized channel. The client sends
        // `targetId` separately from the authorized `channelId`, so without this
        // a channel admin could point an upload at another channel's id/upload
        // record and overwrite its assets or finalize attacker media against it.
        let resolvedTargetId: string;
        if (postProcess === 'media' || postProcess === 'thumbnail') {
          // The target must be an upload record owned by this channel.
          const upload = await findMultipartUploadRecord(channelId, targetId);
          // Media replaces the record's file, which only an editor may do to
          // an existing upload; an uploader may only fill in their own new
          // record. A thumbnail edits the record (like updateUploadRecord).
          assertMultipartPermission(
            ctx,
            postProcess === 'media'
              ? canUploadMediaTo(ctx, upload)
              : canEditUpload(ctx, upload),
            postProcess,
          );
          // Each media upload reserves storage for the size the client
          // declares, so bound how often a member who isn't an editor can
          // start one (editors are trusted with the channel's content).
          if (postProcess === 'media' && !ctx.canEdit) {
            await enforceMediaUploadLimit(ctx.session.appUserId);
          }
          if (postProcess === 'media') {
            await keepUploadFromSweeper(upload.id);
          }

          resolvedTargetId = upload.id;
        } else {
          // channelAvatar / channelDefaultThumbnail / channelCover always act on
          // the authorized channel itself; ignore any client-supplied targetId.
          assertMultipartPermission(ctx, ctx.canAdmin, postProcess);
          resolvedTargetId = channelId;
        }
        // Each image starts a paid screen. Only the editors of an approved
        // channel are trusted with that: anyone can create a channel and be
        // its admin, and an uploader can set their own uploads' thumbnails.
        if (
          postProcess !== 'media' &&
          !(ctx.canEdit && (await isChannelApproved(channelId)))
        ) {
          await enforceImageUploadLimit(ctx.session.appUserId);
        }

        const location =
          postProcess === 'media'
            ? await placeMediaUpload(resolvedTargetId, bytes)
            : postProcess === 'thumbnail'
              ? await recordLocation(resolvedTargetId)
              : await placeImageUpload(bytes);

        return startMultipartUpload({
          targetId: resolvedTargetId,
          ...(postProcess === 'thumbnail'
            ? { objectKeyBase: thumbnailObjectKeyBase(resolvedTargetId) }
            : {}),
          location,
          uploadMimeType,
          bytes,
          postProcess,
        });
      },
    ),

  finalizeMultipartUpload: channelProcedure
    .input(finalizeMultipartUploadSchema)
    .mutation(
      async ({
        ctx,
        input: { channelId, s3UploadId, s3UploadKey, s3PartETags },
      }) => {
        // Multipart keys are `<targetId>/<uuid>` (see startMultipartUpload),
        // so the prefix ties the key to this channel and to the record it
        // uploads into, and the caller needs the same permission they needed
        // to start it. A thumbnail and media share a record's prefix, so the
        // check is the more permissive of the two (a thumbnail's).
        const targetId = multipartKeyTargetId(s3UploadKey);
        if (targetId === channelId.toLowerCase()) {
          assertMultipartPermission(ctx, ctx.canAdmin, 'channel image');
        } else {
          const upload = await findMultipartUploadRecord(channelId, targetId);
          assertMultipartPermission(ctx, canEditUpload(ctx, upload), 'upload');
        }
        const userId = ctx.session?.appUserId;
        invariant(userId, 'No user found');
        const { requestedAt } = await completeMultipartMediaUpload(
          s3UploadId,
          s3UploadKey,
          s3PartETags,
          userId,
        );

        return { requestedAt };
      },
    ),

  getOriginalDownloadUrl: channelProcedure
    .input(
      z.object({
        uploadId: z.uuid(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Fetch upload, scoped to the channel to prevent cross-channel access
      const upload = await db.query.UploadRecord.findFirst({
        columns: {
          id: true,
          finalizedUploadKey: true,
          originalFileName: true,
          title: true,
          channelId: true,
          storageLocation: true,
        },
        where: (t, { and, eq }) =>
          and(eq(t.id, input.uploadId), eq(t.channelId, input.channelId)),
      });

      if (!upload) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Upload not found',
        });
      }

      if (!upload.finalizedUploadKey) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Upload not finalized yet',
        });
      }

      // Check permission
      if (!ctx.canDownload) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You do not have permission to download original files',
        });
      }

      // Generate filename
      const filename =
        upload.originalFileName ||
        `${sanitizeFilename(upload.title || 'media')}.bin`;

      // Generate signed URL using the record's ingest bucket
      const url = await getLocation(
        upload.storageLocation,
      ).ingest.getSignedGetObject(upload.finalizedUploadKey, {
        responseContentDisposition: `attachment; filename="${sanitizeFilename(filename)}"`,
        expiresIn: 3600, // 1 hour
      });

      return { url };
    }),

  // Playlist procedures
  getChannelPlaylists: channelProcedure.query(async ({ ctx, input }) => {
    moduleLogger.info(
      {
        channelId: input.channelId,
        appUserId: ctx.session.appUserId,
      },
      'Fetching channel playlists',
    );

    const uploadCountSq = db
      .select({
        uploadListId: UploadListEntry.uploadListId,
        cnt: count().as('playlist_upload_cnt'),
      })
      .from(UploadListEntry)
      // Leave out uploads that are deleted but not yet removed.
      .innerJoin(
        UploadRecord,
        and(
          eq(UploadRecord.id, UploadListEntry.uploadRecordId),
          isNull(UploadRecord.deletedAt),
        ),
      )
      .groupBy(UploadListEntry.uploadListId)
      .as('playlist_upload_counts');

    const playlists = await db
      .select({
        id: UploadList.id,
        title: UploadList.title,
        type: UploadList.type,
        visibility: UploadList.visibility,
        createdAt: UploadList.createdAt,
        updatedAt: UploadList.updatedAt,
        uploadCount: sql<number>`coalesce(${uploadCountSq.cnt}, 0)::int`,
      })
      .from(UploadList)
      .leftJoin(uploadCountSq, eq(UploadList.id, uploadCountSq.uploadListId))
      .where(eq(UploadList.channelId, input.channelId))
      .orderBy(desc(UploadList.createdAt));

    return playlists.map((playlist) => ({
      id: playlist.id,
      title: playlist.title,
      type: playlist.type,
      visibility: playlist.visibility,
      createdAt: playlist.createdAt,
      updatedAt: playlist.updatedAt,
      _count: { uploads: playlist.uploadCount },
    }));
  }),

  searchChannelSeries: channelProcedure
    .input(
      z.object({
        channelId: z.string(),
        query: z.string().min(1),
      }),
    )
    .query(async ({ input }) => {
      const uploadCountSq = db
        .select({
          uploadListId: UploadListEntry.uploadListId,
          cnt: count().as('series_upload_cnt'),
        })
        .from(UploadListEntry)
        .groupBy(UploadListEntry.uploadListId)
        .as('series_upload_counts');

      const series = await db
        .select({
          id: UploadList.id,
          title: UploadList.title,
          uploadCount: sql<number>`coalesce(${uploadCountSq.cnt}, 0)::int`,
        })
        .from(UploadList)
        .leftJoin(uploadCountSq, eq(UploadList.id, uploadCountSq.uploadListId))
        .where(
          and(
            eq(UploadList.channelId, input.channelId),
            eq(UploadList.type, 'SERIES'),
            ilike(UploadList.title, `%${escapeLikePattern(input.query)}%`),
          ),
        )
        .orderBy(desc(UploadList.createdAt))
        .limit(10);

      return series.map((s) => ({
        id: s.id,
        title: s.title,
        _count: { uploads: s.uploadCount },
      }));
    }),

  getPlaylistDetails: channelProcedure
    .input(playlistQuerySchema)
    .query(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          channelId: input.channelId,
          appUserId: ctx.session.appUserId,
          context: {
            playlistId: input.playlistId,
          },
        },
        'Fetching playlist details',
      );

      const playlist = await db.query.UploadList.findFirst({
        columns: {
          id: true,
          title: true,
          type: true,
          visibility: true,
          createdAt: true,
          updatedAt: true,
        },
        with: {
          // Routability fields, so the dashboard only offers View when the
          // public playlist/series page would resolve.
          channel: {
            columns: {
              visibility: true,
              approvedAt: true,
              deletedAt: true,
            },
          },
          uploads: {
            columns: {
              rank: true,
            },
            with: {
              upload: {
                columns: {
                  id: true,
                  title: true,
                  description: true,
                  visibility: true,
                  createdAt: true,
                  lengthSeconds: true,
                  defaultThumbnailPath: true,
                  overrideThumbnailPath: true,
                  storageLocation: true,
                  deletedAt: true,
                },
              },
            },
            orderBy: (t, { asc }) => [asc(t.rank), asc(t.createdAt)],
          },
        },
        where: (t, { and, eq }) =>
          and(eq(t.id, input.playlistId), eq(t.channelId, input.channelId)),
      });

      if (!playlist) {
        moduleLogger.warn(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
            context: {
              playlistId: input.playlistId,
            },
          },
          'Playlist not found',
        );
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Playlist not found',
        });
      }

      // Leave out uploads that are deleted but not yet removed.
      return {
        ...playlist,
        uploads: playlist.uploads
          .filter((entry) => !entry.upload.deletedAt)
          .map(
            ({ upload: { deletedAt: _deletedAt, ...upload }, ...entry }) => ({
              ...entry,
              upload,
            }),
          ),
      };
    }),

  createPlaylist: channelEditProcedure
    .input(createPlaylistSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          channelId: input.channelId,
          context: {
            playlistTitle: input.title,
            playlistType: input.type,
            createdBy: ctx.session.appUserId,
          },
        },
        'Creating playlist',
      );

      try {
        const [playlist] = await db
          .insert(UploadList)
          .values({
            title: input.title,
            type: input.type,
            visibility: input.visibility,
            authorId: ctx.session.appUser.id,
            channelId: input.channelId,
            updatedAt: new Date(),
          })
          .returning({
            id: UploadList.id,
            title: UploadList.title,
            type: UploadList.type,
            visibility: UploadList.visibility,
            createdAt: UploadList.createdAt,
          });

        moduleLogger.info(
          {
            channelId: input.channelId,
            context: {
              playlistId: playlist?.id,
              playlistTitle: input.title,
              createdBy: ctx.session.appUserId,
            },
          },
          'Playlist created successfully',
        );

        if (!playlist) {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
        }
        return { success: true, playlist };
      } catch (error) {
        if (error instanceof TRPCError) {
          throw error;
        }
        moduleLogger.error(
          {
            channelId: input.channelId,
            context: {
              playlistTitle: input.title,
              createdBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to create playlist',
        );
        throw error;
      }
    }),

  updatePlaylist: channelEditProcedure
    .input(updatePlaylistSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          context: {
            playlistId: input.playlistId,
            playlistTitle: input.title,
            playlistType: input.type,
            updatedBy: ctx.session.appUserId,
          },
        },
        'Updating playlist',
      );

      try {
        const [updatedPlaylist] = await db
          .update(UploadList)
          .set({
            title: input.title,
            type: input.type,
            ...(input.visibility ? { visibility: input.visibility } : {}),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(UploadList.id, input.playlistId),
              eq(UploadList.channelId, input.channelId),
            ),
          )
          .returning({
            id: UploadList.id,
            title: UploadList.title,
            type: UploadList.type,
            visibility: UploadList.visibility,
            updatedAt: UploadList.updatedAt,
          });

        moduleLogger.info(
          {
            context: {
              playlistId: input.playlistId,
              playlistTitle: input.title,
              updatedBy: ctx.session.appUserId,
            },
          },
          'Playlist updated successfully',
        );

        if (!updatedPlaylist) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Playlist not found or not owned by channel',
          });
        }
        if (updatedPlaylist.type === 'SERIES') {
          // Its uploads just joined a series: that answers their series
          // suggestions, as closeSeriesSuggestion does for one upload.
          await db
            .update(UploadSeriesSuggestion)
            .set({
              dismissedAt: new Date(),
              dismissedById: ctx.session.appUserId,
              updatedAt: new Date(),
            })
            .where(
              and(
                isNull(UploadSeriesSuggestion.dismissedAt),
                inArray(
                  UploadSeriesSuggestion.uploadRecordId,
                  db
                    .select({ id: UploadListEntry.uploadRecordId })
                    .from(UploadListEntry)
                    .where(
                      eq(UploadListEntry.uploadListId, updatedPlaylist.id),
                    ),
                ),
              ),
            );
        }
        return { success: true, playlist: updatedPlaylist };
      } catch (error) {
        if (error instanceof TRPCError) {
          throw error;
        }
        moduleLogger.error(
          {
            context: {
              playlistId: input.playlistId,
              playlistTitle: input.title,
              updatedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to update playlist',
        );
        throw error;
      }
    }),

  deletePlaylist: channelEditProcedure
    .input(deletePlaylistSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          context: {
            playlistId: input.playlistId,
            deletedBy: ctx.session.appUserId,
          },
        },
        'Deleting playlist',
      );

      try {
        const playlist = await db.query.UploadList.findFirst({
          columns: { id: true },
          where: (t, { and, eq }) =>
            and(eq(t.id, input.playlistId), eq(t.channelId, input.channelId)),
        });

        if (!playlist) {
          moduleLogger.warn(
            {
              context: {
                playlistId: input.playlistId,
                deletedBy: ctx.session.appUserId,
              },
            },
            'Playlist not found',
          );
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Playlist not found',
          });
        }

        await db
          .delete(UploadList)
          .where(
            and(
              eq(UploadList.id, input.playlistId),
              eq(UploadList.channelId, input.channelId),
            ),
          );

        moduleLogger.info(
          {
            context: {
              playlistId: input.playlistId,
              deletedBy: ctx.session.appUserId,
            },
          },
          'Playlist deleted successfully',
        );

        return { success: true };
      } catch (error) {
        moduleLogger.error(
          {
            context: {
              playlistId: input.playlistId,
              deletedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to delete playlist',
        );
        throw error;
      }
    }),

  // Lightweight list for the playlist page's "add upload" picker.
  getPlaylistUploadCandidates: channelEditProcedure
    .input(playlistUploadCandidatesSchema)
    .query(async ({ input }) => {
      const candidates = await findPlaylistUploadCandidates(input);
      if (!candidates) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Playlist not found',
        });
      }
      return candidates;
    }),

  dismissSeriesSuggestion: uploadEditProcedure
    .input(uploadQuerySchema)
    .mutation(async ({ ctx, input }) => {
      await db
        .update(UploadSeriesSuggestion)
        .set({
          dismissedAt: new Date(),
          dismissedById: ctx.session.appUserId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(UploadSeriesSuggestion.uploadRecordId, input.uploadId),
            isNull(UploadSeriesSuggestion.dismissedAt),
            // The procedure checked the user against this channel.
            inArray(
              UploadSeriesSuggestion.uploadRecordId,
              db
                .select({ id: UploadRecord.id })
                .from(UploadRecord)
                .where(
                  and(
                    eq(UploadRecord.id, input.uploadId),
                    eq(UploadRecord.channelId, input.channelId),
                  ),
                ),
            ),
          ),
        );
    }),

  addToPlaylist: uploadEditProcedure
    .input(addToPlaylistSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          uploadId: input.uploadId,
          context: {
            playlistId: input.playlistId,
            addedBy: ctx.session.appUserId,
          },
        },
        'Adding upload to playlist',
      );

      try {
        // Get the playlist to verify it exists and get its channelId
        const playlist = await db.query.UploadList.findFirst({
          columns: { id: true, channelId: true, type: true },
          where: (t, { eq }) => eq(t.id, input.playlistId),
        });

        const playlistChannelId = playlist?.channelId;
        if (!playlistChannelId) {
          moduleLogger.warn(
            {
              uploadId: input.uploadId,
              context: {
                playlistId: input.playlistId,
                addedBy: ctx.session.appUserId,
              },
            },
            'Playlist not found for add to playlist',
          );
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Playlist not found',
          });
        }

        // SECURITY: Verify the playlist belongs to the channel the user has permission for
        if (playlistChannelId !== input.channelId) {
          moduleLogger.warn(
            'Playlist does not belong to the requested channel',
          );
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Playlist does not belong to this channel',
          });
        }

        // Verify the upload belongs to the same channel and isn't deleted
        const upload = await db.query.UploadRecord.findFirst({
          columns: { id: true },
          where: (t, { and, eq, isNull }) =>
            and(
              eq(t.id, input.uploadId),
              eq(t.channelId, playlistChannelId),
              isNull(t.deletedAt),
            ),
        });

        if (!upload) {
          moduleLogger.warn(
            {
              uploadId: input.uploadId,
              channelId: playlistChannelId,
              context: {
                playlistId: input.playlistId,
                addedBy: ctx.session.appUserId,
              },
            },
            'Upload not found or channel mismatch',
          );
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Upload not found or does not belong to this channel',
          });
        }

        // If adding to a series, enforce one-series-per-upload. Look among
        // series only: an upload can also be in any number of playlists.
        if (playlist.type === 'SERIES') {
          const existingSeries = await findUploadSeries(
            input.uploadId,
            input.playlistId,
          );

          if (existingSeries) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: `Upload already belongs to the series "${existingSeries.title}"`,
            });
          }
        }

        // Check if upload is already in playlist
        const existingEntry = await db.query.UploadListEntry.findFirst({
          where: (t, { and, eq }) =>
            and(
              eq(t.uploadListId, input.playlistId),
              eq(t.uploadRecordId, input.uploadId),
            ),
        });

        if (existingEntry) {
          moduleLogger.warn(
            {
              uploadId: input.uploadId,
              context: {
                playlistId: input.playlistId,
                addedBy: ctx.session.appUserId,
              },
            },
            'Upload already in playlist',
          );
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Upload is already in this playlist',
          });
        }

        await db.insert(UploadListEntry).values({
          uploadListId: input.playlistId,
          uploadRecordId: input.uploadId,
        });
        if (playlist.type === 'SERIES') {
          await closeSeriesSuggestion(db, {
            uploadId: input.uploadId,
            appUserId: ctx.session.appUserId,
          });
        }

        moduleLogger.info(
          {
            uploadId: input.uploadId,
            context: {
              playlistId: input.playlistId,
              addedBy: ctx.session.appUserId,
            },
          },
          'Upload added to playlist successfully',
        );

        return { success: true };
      } catch (error) {
        if (error instanceof TRPCError) throw error;

        moduleLogger.error(
          {
            uploadId: input.uploadId,
            context: {
              playlistId: input.playlistId,
              addedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to add upload to playlist',
        );
        throw error;
      }
    }),

  removeFromPlaylist: uploadEditProcedure
    .input(removeFromPlaylistSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          uploadId: input.uploadId,
          context: {
            playlistId: input.playlistId,
            removedBy: ctx.session.appUserId,
          },
        },
        'Removing upload from playlist',
      );

      try {
        // SECURITY: Verify the playlist belongs to the channel the user has permission for
        const playlist = await db.query.UploadList.findFirst({
          columns: { channelId: true, type: true },
          where: (t, { eq }) => eq(t.id, input.playlistId),
        });

        if (!playlist) {
          moduleLogger.warn(
            {
              uploadId: input.uploadId,
              context: {
                playlistId: input.playlistId,
                removedBy: ctx.session.appUserId,
              },
            },
            'Playlist not found for remove from playlist',
          );
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Playlist not found',
          });
        }

        if (playlist.channelId !== input.channelId) {
          moduleLogger.warn(
            'Playlist does not belong to the requested channel',
          );
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Playlist does not belong to this channel',
          });
        }

        const deletedEntries = await db
          .delete(UploadListEntry)
          .where(
            and(
              eq(UploadListEntry.uploadListId, input.playlistId),
              eq(UploadListEntry.uploadRecordId, input.uploadId),
            ),
          )
          .returning({ uploadListId: UploadListEntry.uploadListId });

        if (deletedEntries.length === 0) {
          moduleLogger.warn(
            {
              uploadId: input.uploadId,
              context: {
                playlistId: input.playlistId,
                removedBy: ctx.session.appUserId,
              },
            },
            'Upload not found in playlist for removal',
          );
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Upload not found in playlist',
          });
        }

        if (playlist.type === 'SERIES') {
          await closeSeriesSuggestion(db, {
            uploadId: input.uploadId,
            appUserId: ctx.session.appUserId,
          });
        }

        moduleLogger.info(
          {
            uploadId: input.uploadId,
            context: {
              playlistId: input.playlistId,
              removedBy: ctx.session.appUserId,
            },
          },
          'Upload removed from playlist successfully',
        );

        return { success: true };
      } catch (error) {
        if (error instanceof TRPCError) throw error;

        moduleLogger.error(
          {
            uploadId: input.uploadId,
            context: {
              playlistId: input.playlistId,
              removedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to remove upload from playlist',
        );
        throw error;
      }
    }),

  reorderPlaylist: channelEditProcedure
    .input(reorderPlaylistSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          context: {
            playlistId: input.playlistId,
            uploadCount: input.uploadIds.length,
            reorderedBy: ctx.session.appUserId,
          },
        },
        'Reordering playlist',
      );

      try {
        const playlist = await db.query.UploadList.findFirst({
          columns: { id: true, channelId: true },
          where: (t, { eq }) => eq(t.id, input.playlistId),
        });

        if (!playlist || playlist.channelId !== input.channelId) {
          throw new TRPCError({ code: 'FORBIDDEN' });
        }

        await db.transaction(async (tx) => {
          for (let index = 0; index < input.uploadIds.length; index++) {
            const uploadId = input.uploadIds[index];
            if (!uploadId) continue;
            await tx
              .update(UploadListEntry)
              .set({ rank: index })
              .where(
                and(
                  eq(UploadListEntry.uploadListId, input.playlistId),
                  eq(UploadListEntry.uploadRecordId, uploadId),
                ),
              );
          }
        });

        moduleLogger.info(
          {
            context: {
              playlistId: input.playlistId,
              uploadCount: input.uploadIds.length,
              reorderedBy: ctx.session.appUserId,
            },
          },
          'Playlist reordered successfully',
        );

        return { success: true };
      } catch (error) {
        moduleLogger.error(
          {
            context: {
              playlistId: input.playlistId,
              uploadCount: input.uploadIds.length,
              reorderedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to reorder playlist',
        );
        throw error;
      }
    }),

  approveChannel: authProcedure
    .input(channelQuerySchema)
    .use(async ({ ctx, next }) => {
      // Only site admins can approve channels
      if (ctx.session.appUser.role !== 'ADMIN') {
        moduleLogger.warn(
          {
            appUserId: ctx.session.appUserId,
            context: {
              role: ctx.session.appUser.role,
            },
          },
          'Non-admin user attempted to approve channel',
        );
        throw new TRPCError({ code: 'FORBIDDEN' });
      }
      return next();
    })
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          channelId: input.channelId,
          appUserId: ctx.session.appUserId,
        },
        'Approving channel',
      );

      try {
        await db
          .update(Channel)
          .set({
            approvedAt: new Date(),
            approvedById: ctx.session.appUserId,
            updatedAt: new Date(),
          })
          .where(eq(Channel.id, input.channelId));

        moduleLogger.info(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
          },
          'Channel approved successfully',
        );

        // channelApprovedAt is copied onto every upload's media doc and the
        // media access filter reads it.
        await syncChannelSearch(input.channelId);
        await announceChannelUploads(input.channelId);

        return { success: true };
      } catch (error) {
        moduleLogger.error(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
            context: {
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to approve channel',
        );

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to approve channel',
        });
      }
    }),

  unapproveChannel: authProcedure
    .input(channelQuerySchema)
    .use(async ({ ctx, next }) => {
      // Only site admins can unapprove channels
      if (ctx.session.appUser.role !== 'ADMIN') {
        moduleLogger.warn(
          {
            appUserId: ctx.session.appUserId,
            context: {
              role: ctx.session.appUser.role,
            },
          },
          'Non-admin user attempted to unapprove channel',
        );
        throw new TRPCError({ code: 'FORBIDDEN' });
      }
      return next();
    })
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          channelId: input.channelId,
          appUserId: ctx.session.appUserId,
        },
        'Unapproving channel',
      );

      try {
        await db
          .update(Channel)
          .set({
            approvedAt: null,
            approvedById: null,
            updatedAt: new Date(),
          })
          .where(eq(Channel.id, input.channelId));

        moduleLogger.info(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
          },
          'Channel unapproved successfully',
        );

        // channelApprovedAt is copied onto every upload's media doc and the
        // media access filter reads it.
        await syncChannelSearch(input.channelId);

        return { success: true };
      } catch (error) {
        moduleLogger.error(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
            context: {
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to unapprove channel',
        );

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to unapprove channel',
        });
      }
    }),

  importMedia: channelUploadProcedure
    .input(importMediaSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        const { channelId, url, ...workflowData } = input;

        // Get channel and user info for the workflow
        const [channelRecord, userRecord] = await Promise.all([
          db.query.Channel.findFirst({
            columns: { slug: true },
            where: (t, { eq }) => eq(t.id, channelId),
          }),
          db.query.AppUser.findFirst({
            columns: { username: true },
            where: (t, { eq }) => eq(t.id, ctx.session.appUserId),
          }),
        ]);

        if (!channelRecord || !userRecord) {
          throw new TRPCError({ code: 'NOT_FOUND' });
        }

        // Start the import workflow
        await importMedia({
          url,
          username: userRecord.username,
          channelSlug: channelRecord.slug,
          taskQueue: BACKGROUND_QUEUE,
          ...workflowData,
        });

        moduleLogger.info(
          {
            appUserId: ctx.session.appUserId,
          },
          'Import workflow started',
        );

        return { success: true };
      } catch (error) {
        moduleLogger.error(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
            context: {
              url: input.url,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to start import workflow',
        );

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to start import',
        });
      }
    }),

  bulkImportMedia: siteAdminChannelProcedure
    .input(
      z.object({
        channelId: z.string().uuid(),
        filename: z.string().trim().min(1).max(255),
        csv: z.string().min(1).max(MAX_BULK_MEDIA_IMPORT_BYTES),
        series: importSeriesSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      let items: ReturnType<typeof parseBulkMediaImportCsv>;
      try {
        items = parseBulkMediaImportCsv(input.csv);
      } catch (error) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            error instanceof Error ? error.message : 'The CSV is invalid.',
        });
      }

      const series = await resolveSeriesForImport(
        input.channelId,
        ctx.session.appUserId,
        input.series,
      );

      try {
        const { workflowCount } = await triggerBulkMediaImport(
          input.channelId,
          ctx.session.appUserId,
          input.filename,
          items,
          series,
        );

        moduleLogger.info(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
            context: {
              itemCount: items.length,
              workflowCount,
              seriesId: series?.id,
            },
          },
          'Bulk import workflows started',
        );

        return {
          success: true,
          itemCount: items.length,
          workflowCount,
          seriesId: series?.id ?? null,
        };
      } catch (error) {
        if (series) await discardCreatedImportSeries(series);
        moduleLogger.error(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
            context: {
              itemCount: items.length,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to start bulk import workflows',
        );
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to start the bulk import.',
        });
      }
    }),

  importFeed: siteAdminChannelProcedure
    .input(importFeedSchema)
    .mutation(async ({ ctx, input }) => {
      const series = await resolveSeriesForImport(
        input.channelId,
        ctx.session.appUserId,
        input.series,
      );

      try {
        const { feedImportId } = await triggerFeedImport(
          input.channelId,
          ctx.session.appUserId,
          input.url,
          { license: input.license, series },
        );

        moduleLogger.info(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
            context: { feedImportId, url: input.url, seriesId: series?.id },
          },
          'Feed import workflow started',
        );

        return { success: true, feedImportId, seriesId: series?.id ?? null };
      } catch (error) {
        if (series) await discardCreatedImportSeries(series);
        moduleLogger.error(
          {
            channelId: input.channelId,
            appUserId: ctx.session.appUserId,
            context: {
              url: input.url,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to start feed import workflow',
        );
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to start the feed import.',
        });
      }
    }),
});
