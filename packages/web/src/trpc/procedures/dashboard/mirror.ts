/**
 * Procedures for mirroring media from another platform into a channel. The
 * client is the YouTube Studio browser extension (packages/browser-extension):
 * it downloads the owner's original file from Studio and uploads it here.
 *
 * Unlike the dashboard flow (create record → presign as channel admin → edit
 * metadata as editor), these let any member who can upload create a record
 * *with* its metadata, upload, finalize, and cancel — but only for records they
 * created and that aren't finalized yet.
 */
import {
  ChannelMembership,
  db,
  UploadLicense,
  UploadRecord,
  UploadState,
} from '@letschurch/db';
import { getLocation } from '@letschurch/s3/locations';
import { TRPCError } from '@trpc/server';
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';

import {
  abortMirrorUploadSchema,
  createMirrorThumbnailUploadSchema,
  createMirrorUploadSchema,
  finalizeMirrorUploadSchema,
  findMirrorDuplicatesSchema,
} from '@/schemas/dashboard/mirror';
import {
  cancelMultipartMediaUpload,
  completeMultipartMediaUpload,
  deleteUpload,
  multipartUploadDoneReceived,
} from '@/temporal';
import logger from '@/util/logger';
import {
  isMediaObjectKey,
  isThumbnailObjectKey,
  startMultipartUpload,
  thumbnailObjectKeyBase,
} from '@/util/media-multipart';
import {
  matchMirrorCandidates,
  mirrorCandidateDateWindow,
  normalizeMirrorFileName,
} from '@/util/mirror-duplicates';
import { consumeTokenBucketWithFallback } from '@/util/rate-limit';
import {
  initialRecordLocation,
  placeMediaUpload,
  recordLocation,
} from '@/util/storage';

import { authProcedure, router } from '../../trpc';
import { channelUploadProcedure } from './channels';

const moduleLogger = logger.child({
  module: 'trpc/procedures/dashboard/mirror',
});

// Twice the multipart workflow's one-day wait, so a record is only swept once
// its upload can no longer be finalized.
const MIRROR_ABANDON_AFTER_MS = 2 * 24 * 60 * 60 * 1000;

// Bulk mirroring is client-paced (one video at a time), so these only need to
// stop a runaway client: a burst of 60, refilling one per minute.
const CREATE_BUCKET = { capacity: 60, refillTokensPerSecond: 1 / 60 };

async function enforceCreateLimit(
  kind: 'upload' | 'thumbnail',
  appUserId: string,
) {
  const limit = await consumeTokenBucketWithFallback({
    key: `mirror-${kind}:${appUserId}`,
    cost: 1,
    ...CREATE_BUCKET,
  });
  if (!limit.allowed) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: `Too many uploads. Try again in ${Math.ceil(limit.retryAfterSeconds)} seconds.`,
    });
  }
}

/**
 * Load an in-flight mirror upload the caller may add to, finish, or cancel: in
 * the authorized channel, created by this user, and not finalized or deleted.
 */
async function findOwnPendingUpload({
  channelId,
  uploadId,
  appUserId,
}: {
  channelId: string;
  uploadId: string;
  appUserId: string;
}) {
  const upload = await db.query.UploadRecord.findFirst({
    columns: { id: true, storageLocation: true, createdAt: true },
    where: (t, { and, eq, isNull }) =>
      and(
        eq(t.id, uploadId),
        eq(t.channelId, channelId),
        eq(t.appUserId, appUserId),
        eq(t.uploadFinalized, false),
        isNull(t.deletedAt),
      ),
  });

  if (!upload) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Upload not found' });
  }

  return upload;
}

/**
 * Like `findOwnPendingUpload`, and also require that `s3UploadKey` is one of
 * this record's multipart uploads (the media file or its thumbnail).
 */
async function findPendingMirrorUpload({
  s3UploadKey,
  ...where
}: {
  channelId: string;
  uploadId: string;
  appUserId: string;
  s3UploadKey: string;
}) {
  const upload = await findOwnPendingUpload(where);

  // Multipart keys are `<uploadRecordId>/…` (media: `<id>/<uuid>`; thumbnail:
  // `<id>/thumbnail/<uuid>` — the ingest client appends a random suffix to the
  // object-key base `startMultipartUpload` passes), so requiring the prefix
  // stops a caller finalizing or aborting another record's upload.
  if (!s3UploadKey.startsWith(`${upload.id}/`)) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Upload not found',
    });
  }

  return upload;
}

/**
 * Whether the multipart upload this handle names already completed: a
 * finalize retried after its first response was lost (the client can't tell
 * whether that one landed). Evidence is what the completed workflow wrote,
 * not its status, since a timed-out workflow also ends normally: for media,
 * the caller's record finalized with this key; for a thumbnail, the stored
 * object recorded against the caller's record. That row is written a moment
 * after the completion is accepted, so until it exists a thumbnail on the
 * caller's own finalized record also counts as completed when its workflow
 * says it started completing. A media retry needs no such check: until the workflow
 * finalizes the record, the retry passes the pending checks and signals again,
 * which is harmless.
 */
async function multipartAlreadyCompleted(
  {
    channelId,
    uploadId,
    appUserId,
    s3UploadId,
    s3UploadKey,
  }: {
    channelId: string;
    uploadId: string;
    appUserId: string;
    s3UploadId: string;
    s3UploadKey: string;
  },
  kind: 'media' | 'thumbnail',
): Promise<boolean> {
  const owned = and(
    eq(UploadRecord.id, uploadId),
    eq(UploadRecord.channelId, channelId),
    eq(UploadRecord.appUserId, appUserId),
    isNull(UploadRecord.deletedAt),
  );
  if (kind === 'media') {
    const [row] = await db
      .select({ id: UploadRecord.id })
      .from(UploadRecord)
      .where(
        and(
          owned,
          eq(UploadRecord.uploadFinalized, true),
          eq(UploadRecord.finalizedUploadKey, s3UploadKey),
        ),
      )
      .limit(1);
    return Boolean(row);
  }
  const [row] = await db
    .select({ id: UploadState.id })
    .from(UploadState)
    .innerJoin(UploadRecord, eq(UploadRecord.id, UploadState.uploadRecordId))
    .where(and(owned, eq(UploadState.s3Key, s3UploadKey)))
    .limit(1);
  if (row) {
    return true;
  }
  // Only a finalized record needs asking: a pending one passes the normal
  // checks, and signalling its workflow again is harmless. Asking needs a
  // worker, so it stays off the common path.
  const [record] = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(and(owned, eq(UploadRecord.uploadFinalized, true)))
    .limit(1);
  return (
    record !== undefined &&
    (await multipartUploadDoneReceived(s3UploadId, s3UploadKey, record.id))
  );
}

/**
 * Tell the handle's workflow its parts are uploaded. No workflow for the
 * handle (a made-up id, or one that already gave up waiting after a day) is
 * the caller's error, not ours.
 */
async function signalMirrorMultipartDone(
  s3UploadId: string,
  s3UploadKey: string,
  partETags: Array<string>,
  appUserId: string,
) {
  try {
    await completeMultipartMediaUpload(
      s3UploadId,
      s3UploadKey,
      partETags,
      appUserId,
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'WorkflowNotFoundError') {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Upload not found' });
    }
    throw err;
  }
}

/**
 * After {@link findPendingMirrorUpload}, require the handle to be media or
 * thumbnail — shared complete/abort routes used to accept either key under the
 * record prefix and could finalize or cancel the wrong MPU.
 */
function assertMirrorMultipartKind(
  uploadId: string,
  s3UploadKey: string,
  kind: 'media' | 'thumbnail',
) {
  const ok =
    kind === 'thumbnail'
      ? isThumbnailObjectKey(uploadId, s3UploadKey)
      : isMediaObjectKey(uploadId, s3UploadKey);
  if (!ok) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Upload not found',
    });
  }
}

/**
 * An abort retried after the first one went through: the caller's own
 * never-finalized upload, named by its media handle, is already being deleted
 * (tombstoned; the delete workflow removes the row when it finishes). Once
 * the row is gone a retry gets NOT_FOUND, which then means it's gone.
 */
async function isOwnUploadBeingDeleted({
  channelId,
  uploadId,
  appUserId,
  s3UploadKey,
}: {
  channelId: string;
  uploadId: string;
  appUserId: string;
  s3UploadKey: string;
}) {
  if (!isMediaObjectKey(uploadId, s3UploadKey)) {
    return false;
  }
  const row = await db.query.UploadRecord.findFirst({
    columns: { id: true },
    where: (t) =>
      and(
        eq(t.id, uploadId),
        eq(t.channelId, channelId),
        eq(t.appUserId, appUserId),
        eq(t.uploadFinalized, false),
        isNotNull(t.deletedAt),
      ),
  });
  return row !== undefined;
}

// The multipart workflow waits a day for completion before aborting the S3
// upload (`handleMultipartMediaUpload`), plus a day of margin.
const WORKFLOW_GONE_AFTER_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Stop a multipart upload's waiting workflow and discard its S3 parts.
 * Requires the handle to name a multipart upload of this record: unknown or
 * mismatched handles throw `NOT_FOUND`, so abort callers do not delete the
 * record. A workflow that already ended (timed out, or a previous abort got
 * this far) counts as cancelled, so a late or retried abort still cleans up.
 * One that already received its completion is left alone and the cancel is
 * refused with `CONFLICT`: stopping it partway would strand the stored file.
 *
 * A record older than {@link WORKFLOW_GONE_AFTER_MS} is the exception: its
 * workflow has given up waiting and aborted its S3 upload by then, whatever
 * the handle, and may since have aged out of Temporal entirely. Without this,
 * such a record (one from before `abandonAfter` and the sweeper) could never
 * be aborted.
 */
async function cancelMirrorMultipart(
  upload: { id: string; storageLocation: string; createdAt: Date },
  s3UploadId: string,
  s3UploadKey: string,
) {
  const cancelled = await cancelMultipartMediaUpload(
    s3UploadId,
    s3UploadKey,
    upload.id,
  );
  const workflowLongGone =
    cancelled === 'missing' &&
    Date.now() - upload.createdAt.getTime() > WORKFLOW_GONE_AFTER_MS;
  if (cancelled === 'completing') {
    // The client already completed this upload (a cancel sent after a
    // completion whose response was lost): leave it to finish.
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'This upload was already completed, so it can no longer be cancelled.',
    });
  }
  if (
    cancelled === 'not_found' ||
    (cancelled === 'missing' && !workflowLongGone)
  ) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Upload not found',
    });
  }

  try {
    await getLocation(upload.storageLocation).ingest.abortMultipartUpload(
      s3UploadId,
      s3UploadKey,
    );
  } catch (err) {
    // Already aborted/completed upstream; nothing left to discard. The
    // workflow was the source of truth for the handle, so we still proceed.
    moduleLogger.warn(
      {
        err: err instanceof Error ? err : new Error(String(err)),
        uploadId: upload.id,
      },
      'Failed to abort mirror multipart upload',
    );
  }
}

export const mirrorRouter = router({
  /** Who is signed in, and which channels they can mirror into. */
  getContext: authProcedure.query(async ({ ctx }) => {
    const channels = await db.query.ChannelMembership.findMany({
      columns: { channelId: true },
      where: (t, { and, eq, or }) =>
        and(
          eq(t.appUserId, ctx.session.appUserId),
          or(eq(t.canUpload, true), eq(t.isAdmin, true)),
        ),
      with: {
        channel: {
          columns: { id: true, name: true, slug: true },
        },
      },
      orderBy: [asc(ChannelMembership.channelId)],
    });

    const user = await db.query.AppUser.findFirst({
      columns: { username: true },
      where: (t, { eq }) => eq(t.id, ctx.session.appUserId),
    });

    return {
      username: user?.username ?? null,
      channels: channels
        .map((m) => m.channel)
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }),

  findDuplicates: channelUploadProcedure
    .input(findMirrorDuplicatesSchema)
    .query(async ({ input: { channelId, candidates } }) => {
      const window = mirrorCandidateDateWindow(candidates);
      const titles = candidates.map((c) => c.title.toLowerCase());
      const fileNames = candidates.flatMap((c) =>
        c.originalFileName ? [normalizeMirrorFileName(c.originalFileName)] : [],
      );

      const existing = await db
        .select({
          id: UploadRecord.id,
          title: UploadRecord.title,
          publishedAt: UploadRecord.publishedAt,
          lengthSeconds: UploadRecord.lengthSeconds,
          originalFileName: UploadRecord.originalFileName,
        })
        .from(UploadRecord)
        .where(
          and(
            eq(UploadRecord.channelId, channelId),
            isNull(UploadRecord.deletedAt),
            or(
              window
                ? and(
                    gte(UploadRecord.publishedAt, window.from),
                    lte(UploadRecord.publishedAt, window.to),
                  )
                : undefined,
              inArray(sql`lower(${UploadRecord.title})`, titles),
              fileNames.length > 0
                ? inArray(
                    sql`lower(${UploadRecord.originalFileName})`,
                    fileNames,
                  )
                : undefined,
            ),
          ),
        )
        .orderBy(asc(UploadRecord.createdAt), asc(UploadRecord.id));

      return matchMirrorCandidates(candidates, existing);
    }),

  createUpload: channelUploadProcedure
    .input(createMirrorUploadSchema)
    .mutation(async ({ ctx, input }) => {
      const appUserId = ctx.session.appUserId;
      await enforceCreateLimit('upload', appUserId);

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
          title: input.title,
          description: input.description,
          publishedAt: input.publishedAt,
          originalFileName: input.originalFileName || null,
          license: channel.defaultUploadLicense ?? UploadLicense.enumValues[0],
          visibility:
            input.visibility ?? channel.defaultUploadVisibility ?? 'PRIVATE',
          userCommentsEnabled: channel.defaultUploadCommentsEnabled ?? true,
          downloadsEnabled: channel.defaultUploadDownloadsEnabled ?? true,
          channelId: input.channelId,
          appUserId,
          uploadFinalized: false,
          // The multipart workflow gives up after a day; a record still
          // pending well after that was abandoned (see the stale-upload
          // sweeper).
          abandonAfter: new Date(Date.now() + MIRROR_ABANDON_AFTER_MS),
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

      moduleLogger.info(
        { uploadId: record.id, channelId: input.channelId, appUserId },
        'Created mirror upload',
      );

      try {
        const multipart = await startMultipartUpload({
          targetId: record.id,
          location: await placeMediaUpload(record.id, input.bytes),
          uploadMimeType: input.uploadMimeType,
          bytes: input.bytes,
          postProcess: 'media',
        });

        return { uploadId: record.id, ...multipart };
      } catch (err) {
        // Storage full, S3 or Temporal unavailable, …: don't leave an empty
        // record (and its storage reservation) behind. The client never got
        // the id, so it can't clean up itself.
        await deleteUpload(record.id).catch((cleanupErr: unknown) => {
          moduleLogger.error(
            {
              err:
                cleanupErr instanceof Error
                  ? cleanupErr
                  : new Error(String(cleanupErr)),
              uploadId: record.id,
            },
            'Failed to clean up mirror upload after setup error',
          );
        });
        throw err;
      }
    }),

  /**
   * Finish one of this record's MPUs. New clients finish thumbnails with
   * {@link finalizeThumbnailUpload}, but extension builds already installed
   * finish both their media and their thumbnail here, so this accepts either
   * kind under the record's prefix. That's safe: the handle's own workflow
   * decides how the file is processed (`postProcess`), not the route. The
   * public API checks the kind itself before calling.
   */
  finalizeUpload: channelUploadProcedure
    .input(finalizeMirrorUploadSchema)
    .mutation(async ({ ctx, input }) => {
      const handle = {
        channelId: input.channelId,
        uploadId: input.uploadId,
        appUserId: ctx.session.appUserId,
        s3UploadId: input.s3UploadId,
        s3UploadKey: input.s3UploadKey,
      };
      if (await multipartAlreadyCompleted(handle, 'media')) {
        return { uploadId: input.uploadId };
      }

      await findPendingMirrorUpload({
        channelId: input.channelId,
        uploadId: input.uploadId,
        appUserId: ctx.session.appUserId,
        s3UploadKey: input.s3UploadKey,
      });

      await signalMirrorMultipartDone(
        input.s3UploadId,
        input.s3UploadKey,
        input.s3PartETags,
        ctx.session.appUserId,
      );

      return { uploadId: input.uploadId };
    }),

  /**
   * Finish a thumbnail MPU into the record's override thumbnail. Rejects
   * media handles so `/thumbnail/complete` cannot start media processing.
   */
  finalizeThumbnailUpload: channelUploadProcedure
    .input(finalizeMirrorUploadSchema)
    .mutation(async ({ ctx, input }) => {
      const handle = {
        channelId: input.channelId,
        uploadId: input.uploadId,
        appUserId: ctx.session.appUserId,
        s3UploadId: input.s3UploadId,
        s3UploadKey: input.s3UploadKey,
      };
      if (
        isThumbnailObjectKey(input.uploadId, input.s3UploadKey) &&
        (await multipartAlreadyCompleted(handle, 'thumbnail'))
      ) {
        return { uploadId: input.uploadId };
      }

      const upload = await findPendingMirrorUpload({
        channelId: input.channelId,
        uploadId: input.uploadId,
        appUserId: ctx.session.appUserId,
        s3UploadKey: input.s3UploadKey,
      });
      assertMirrorMultipartKind(upload.id, input.s3UploadKey, 'thumbnail');

      await signalMirrorMultipartDone(
        input.s3UploadId,
        input.s3UploadKey,
        input.s3PartETags,
        ctx.session.appUserId,
      );

      return { uploadId: input.uploadId };
    }),

  /**
   * Cancel an in-flight mirror: stop the waiting workflow, abort the S3
   * multipart upload, and delete the never-finalized record. Requires this
   * record's media MPU handle — a mismatched `{id,key}` returns `NOT_FOUND`
   * and leaves the record. Thumbnail aborts use {@link abortThumbnailUpload}.
   */
  abortUpload: channelUploadProcedure
    .input(abortMirrorUploadSchema)
    .mutation(async ({ ctx, input }) => {
      const where = {
        channelId: input.channelId,
        uploadId: input.uploadId,
        appUserId: ctx.session.appUserId,
        s3UploadKey: input.s3UploadKey,
      };
      if (await isOwnUploadBeingDeleted(where)) {
        return { uploadId: input.uploadId };
      }
      const upload = await findPendingMirrorUpload(where);
      assertMirrorMultipartKind(upload.id, input.s3UploadKey, 'media');

      // Validates the handle against its Temporal workflow before any
      // destructive delete — see cancelMirrorMultipart.
      await cancelMirrorMultipart(upload, input.s3UploadId, input.s3UploadKey);

      // The standard delete workflow also releases the record's storage
      // reservation and cleans up any objects. Each start gets its own id, so
      // a retry racing the first abort can start a second one; every step of
      // a delete is idempotent, so that only repeats the work.
      await deleteUpload(upload.id);

      return { uploadId: upload.id };
    }),

  /**
   * Open a one-off multipart upload for the video's thumbnail (e.g. YouTube's
   * own), processed like a dashboard thumbnail upload into the record's
   * override thumbnail. Only for the caller's own, still-pending mirror, so
   * the client uploads it before finalizing the media. Finalize it with
   * {@link finalizeThumbnailUpload}. Keys use `<uploadId>/thumbnail/<uuid>`
   * so they can't be confused with the media MPU at `<uploadId>/<uuid>`.
   */
  createThumbnailUpload: channelUploadProcedure
    .input(createMirrorThumbnailUploadSchema)
    .mutation(async ({ ctx, input }) => {
      await enforceCreateLimit('thumbnail', ctx.session.appUserId);
      const upload = await findOwnPendingUpload({
        channelId: input.channelId,
        uploadId: input.uploadId,
        appUserId: ctx.session.appUserId,
      });

      return startMultipartUpload({
        targetId: upload.id,
        objectKeyBase: thumbnailObjectKeyBase(upload.id),
        location: await recordLocation(upload.id),
        uploadMimeType: input.uploadMimeType,
        bytes: input.bytes,
        postProcess: 'thumbnail',
      });
    }),

  /**
   * Give up on a thumbnail upload without touching the mirror itself: the
   * video still uploads and gets generated thumbnails instead. Rejects media
   * (or any non-thumbnail) handles so this can't cancel the media MPU.
   */
  abortThumbnailUpload: channelUploadProcedure
    .input(abortMirrorUploadSchema)
    .mutation(async ({ ctx, input }) => {
      const upload = await findPendingMirrorUpload({
        channelId: input.channelId,
        uploadId: input.uploadId,
        appUserId: ctx.session.appUserId,
        s3UploadKey: input.s3UploadKey,
      });
      assertMirrorMultipartKind(upload.id, input.s3UploadKey, 'thumbnail');

      await cancelMirrorMultipart(upload, input.s3UploadId, input.s3UploadKey);

      return { uploadId: upload.id };
    }),
});
