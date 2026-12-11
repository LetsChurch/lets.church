/**
 * The public API (docs/api.md). Every procedure here is served over plain
 * HTTP at `/api/v1` by trpc-to-openapi (api/handler.server.ts), at the method
 * and path in its `openapi` meta, and described in the generated OpenAPI
 * document from its input and output schemas (api/schemas.ts).
 *
 * These are dedicated procedures, separate from the dashboard's, so a
 * dashboard refactor can never break a published contract. They hold no
 * business logic of their own: each calls the dashboard procedures through a
 * caller bound to the credential owner's context, so permissions, limits and
 * side effects (workflows, search indexing, scheduling) are the existing
 * ones. `apiProcedure` adds the scope and channel checks.
 *
 * This router is not part of `appRouter`, so none of it is reachable through
 * `/trpc` with a cookie session.
 */
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { idTranslator } from '@/schemas/common';
import { uploadFormSchema } from '@/schemas/dashboard/channel';
import type { Context } from '@/trpc/context';
import type { appRouter } from '@/trpc/router';
import { router } from '@/trpc/trpc';
import logger from '@/util/logger';
import { isMediaObjectKey, isThumbnailObjectKey } from '@/util/multipart-keys';

import { withIdempotency } from './idempotency';
import { apiProcedure, credentialAllowsChannel } from './procedure';
import {
  AbortMultipartInputSchema,
  ChannelInputSchema,
  CompleteMultipartInputSchema,
  CreatedThumbnailSchema,
  CreatedUploadSchema,
  CreateSeriesInputSchema,
  CreateSpeakerInputSchema,
  CreateThumbnailInputSchema,
  CreateUploadInputSchema,
  DuplicateMatchesSchema,
  FindDuplicatesInputSchema,
  ListSeriesInputSchema,
  MeOutputSchema,
  PrimarySpeakerOutputSchema,
  SeriesSchema,
  SetPrimarySpeakerInputSchema,
  SetSpeakerLabelsInputSchema,
  SpeakerLabelsOutputSchema,
  SpeakerSchema,
  UpdateUploadInputSchema,
  UploadInputSchema,
  UploadOutputSchema,
  UploadRefSchema,
} from './schemas';
import { summarizeSpeakerLabels } from './speaker-labels';

const moduleLogger = logger.child({ module: 'api/router' });

type Caller = ReturnType<typeof appRouter.createCaller>;
type UploadRecordResult = Awaited<
  ReturnType<Caller['dashboard']['channels']['getUploadRecord']>
>;
type UploadIds = { channelId: string; uploadId: string };

const UPLOAD = '/channels/{channelId}/uploads/{uploadId}';

/**
 * The dashboard procedures, as the credential's owner. Loaded on first use so
 * the contract (this router's schemas and meta) can be imported to generate
 * the OpenAPI document without the database, S3 and Temporal clients.
 */
async function caller(ctx: Context): Promise<Caller> {
  const { appRouter } = await import('@/trpc/router');
  return appRouter.createCaller(ctx);
}

function webUrl(ctx: Context) {
  return (process.env.WEB_URL ?? new URL(ctx.req.url).origin).replace(
    /\/+$/,
    '',
  );
}

function watchUrl(ctx: Context, uploadId: string) {
  return `${webUrl(ctx)}/media/${idTranslator.fromUUID(uploadId)}`;
}

function iso(date: Date): string;
function iso(date: Date | null): string | null;
function iso(date: Date | null) {
  return date ? date.toISOString() : null;
}

function notFound(message = 'Not found.') {
  return new TRPCError({ code: 'NOT_FOUND', message });
}

/** Re-presign every part URL of an open multipart upload. */
async function presignParts(
  uploadId: string,
  s3UploadId: string,
  s3UploadKey: string,
  sizeBytes: number,
) {
  const { recordLocation } = await import('@/util/storage');
  const location = await recordLocation(uploadId);
  return location.ingest.createPresignedPartUploadUrls(
    s3UploadId,
    s3UploadKey,
    sizeBytes,
  );
}

function toUpload(
  ctx: Context,
  { upload }: UploadRecordResult,
  channelId: string,
  transcriptReady: boolean,
) {
  const transcoded = upload.transcodingFinishedAt !== null;
  const transcribed = upload.transcribingFinishedAt !== null;

  return {
    id: upload.id,
    channelId,
    title: upload.title,
    description: upload.description,
    license: upload.license,
    // While a schedule is set the upload is held private; report what it goes
    // live as, so a GET can be sent back in a PATCH unchanged.
    visibility: upload.scheduledVisibility ?? upload.visibility,
    publishedAt: iso(upload.publishedAt),
    scheduledPublishAt: iso(upload.scheduledPublishAt),
    commentsEnabled: upload.userCommentsEnabled,
    downloadsEnabled: upload.downloadsEnabled,
    series: upload.series
      ? { id: upload.series.id, title: upload.series.title }
      : null,
    thumbnailUrl: upload.thumbnailUrl,
    watchUrl: watchUrl(ctx, upload.id),
    status: !upload.uploadFinalized
      ? ('uploading' as const)
      : transcoded && transcribed
        ? ('ready' as const)
        : ('processing' as const),
    transcriptReady,
    transcoding: {
      progress: upload.transcodingProgress,
      finishedAt: iso(upload.transcodingFinishedAt),
    },
    transcription: {
      progress: upload.transcribingProgress,
      finishedAt: iso(upload.transcribingFinishedAt),
    },
  };
}

async function readUpload(ctx: Context, ids: UploadIds) {
  const api = await caller(ctx);
  // A status poll only needs whether any paragraph exists, not the transcript.
  const [record, { hasTranscript }] = await Promise.all([
    api.dashboard.channels.getUploadRecord(ids),
    api.dashboard.channels.hasUploadTranscript(ids),
  ]);
  return { upload: toUpload(ctx, record, ids.channelId, hasTranscript) };
}

async function assertSeriesInChannel(
  ctx: Context,
  channelId: string,
  seriesId: string,
) {
  const lists = await (
    await caller(ctx)
  ).dashboard.channels.getChannelPlaylists({
    channelId,
  });
  if (!lists.some((list) => list.id === seriesId && list.type === 'SERIES')) {
    throw notFound(
      'Series not found in this channel. List the channel series to get valid ids.',
    );
  }
}

async function readSpeakerLabels(ctx: Context, ids: UploadIds) {
  const { paragraphs, attributions } = await (
    await caller(ctx)
  ).dashboard.channels.getUploadTranscriptForLabeling(ids);
  return {
    transcriptReady: paragraphs.length > 0,
    labels: summarizeSpeakerLabels(paragraphs, attributions),
  };
}

function assertLabelsReady(state: {
  transcriptReady: boolean;
  labels: ReadonlyArray<unknown>;
}) {
  if (!state.transcriptReady) {
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'The transcript is not ready yet. Poll the upload until transcriptReady is true, then try again. Media with no audio track never gets a transcript.',
    });
  }
  if (state.labels.length === 0) {
    throw new TRPCError({
      code: 'UNPROCESSABLE_CONTENT',
      message: 'The transcript has no speaker labels to attribute.',
    });
  }
}

function assertHandleKind(
  uploadId: string,
  key: string,
  kind: 'media' | 'thumbnail',
) {
  const ok =
    kind === 'media'
      ? isMediaObjectKey(uploadId, key)
      : isThumbnailObjectKey(uploadId, key);
  if (!ok) throw notFound('No such multipart upload for this upload.');
}

/**
 * The error responses an operation documents. Every operation can fail
 * authentication, scope or rate limits; `extra` adds what's specific to it.
 */
function errors(
  extra: {
    input?: boolean;
    conflict?: boolean;
    unprocessable?: boolean;
    scheduling?: boolean;
  } = {},
): Record<number, string> {
  const responses: Record<number, string> = {
    401: 'Missing, invalid, revoked or expired credential.',
    403: 'The credential lacks the scope, or its owner lacks the channel permission.',
    429: 'Too many requests; wait for the seconds in Retry-After.',
    500: 'Something went wrong on our side.',
  };
  if (extra.input) {
    responses[400] = 'The request failed validation; see `issues`.';
    responses[404] =
      'Not found, or outside the channels this credential may use.';
  }
  if (extra.conflict) {
    responses[409] =
      'Conflicts with the current state (for example, a request with the same idempotencyKey is still running).';
  }
  if (extra.unprocessable) {
    responses[422] =
      'Well-formed but can’t be applied (for example, an idempotencyKey reused for a different request).';
  }
  if (extra.scheduling) {
    responses[503] =
      'Scheduling the publish failed; the message says whether anything was saved. Try again.';
  }
  return responses;
}

const tags = {
  account: ['Account'],
  series: ['Series'],
  speakers: ['Speakers'],
  uploads: ['Uploads'],
};

export const apiRouter = router({
  me: apiProcedure
    .meta({
      scope: 'account:read',
      openapi: {
        method: 'GET',
        path: '/me',
        tags: tags.account,
        summary: 'The key owner and the channels they can upload to',
        errorResponses: errors(),
      },
    })
    .input(z.void())
    .output(MeOutputSchema)
    .query(async ({ ctx }) => {
      const context = await (await caller(ctx)).dashboard.mirror.getContext();
      return {
        username: context.username,
        channels: context.channels
          .filter((channel) => credentialAllowsChannel(ctx.apiAuth, channel.id))
          .map(({ id, name, slug }) => ({ id, name, slug })),
      };
    }),

  listSeries: apiProcedure
    .meta({
      scope: 'series:read',
      openapi: {
        method: 'GET',
        path: '/channels/{channelId}/series',
        tags: tags.series,
        summary: 'List a channel’s series',
        errorResponses: errors({ input: true }),
      },
    })
    .input(ListSeriesInputSchema)
    .output(z.object({ series: z.array(SeriesSchema) }))
    .query(async ({ ctx, input }) => {
      const search = input.q?.toLowerCase() ?? '';
      const lists = await (
        await caller(ctx)
      ).dashboard.channels.getChannelPlaylists({
        channelId: input.channelId,
      });
      return {
        series: lists
          .filter((list) => list.type === 'SERIES')
          .filter(
            (list) => !search || list.title.toLowerCase().includes(search),
          )
          .map((list) => ({
            id: list.id,
            title: list.title,
            visibility: list.visibility,
            uploadCount: list._count.uploads,
          })),
      };
    }),

  createSeries: apiProcedure
    .meta({
      scope: 'series:write',
      openapi: {
        method: 'POST',
        path: '/channels/{channelId}/series',
        tags: tags.series,
        summary: 'Create a series',
        errorResponses: errors({
          input: true,
          conflict: true,
          unprocessable: true,
        }),
      },
    })
    .input(CreateSeriesInputSchema)
    .output(z.object({ series: SeriesSchema }))
    .mutation(({ ctx, input: { idempotencyKey, ...input }, path }) =>
      withIdempotency(
        {
          appUserId: ctx.session.appUserId,
          procedure: path,
          idempotencyKey,
          request: input,
        },
        async () => {
          const { playlist } = await (
            await caller(ctx)
          ).dashboard.channels.createPlaylist({
            channelId: input.channelId,
            title: input.title,
            type: 'SERIES',
            visibility: input.visibility ?? 'PUBLIC',
          });
          return {
            id: playlist.id,
            title: playlist.title,
            visibility: playlist.visibility,
          };
        },
        (series) => ({ series: { ...series, uploadCount: 0 } }),
      ),
    ),

  listSpeakers: apiProcedure
    .meta({
      scope: 'speakers:read',
      openapi: {
        method: 'GET',
        path: '/channels/{channelId}/speakers',
        tags: tags.speakers,
        summary: 'List a channel’s speakers',
        errorResponses: errors({ input: true }),
      },
    })
    .input(ChannelInputSchema)
    .output(z.object({ speakers: z.array(SpeakerSchema) }))
    .query(async ({ ctx, input }) => {
      const { speakers } = await (
        await caller(ctx)
      ).dashboard.channels.getChannelSpeakers({
        channelId: input.channelId,
      });
      return {
        speakers: speakers.map(({ id, name, slug }) => ({ id, name, slug })),
      };
    }),

  createSpeaker: apiProcedure
    .meta({
      scope: 'speakers:write',
      openapi: {
        method: 'POST',
        path: '/channels/{channelId}/speakers',
        tags: tags.speakers,
        summary: 'Create a speaker',
        errorResponses: errors({
          input: true,
          conflict: true,
          unprocessable: true,
        }),
      },
    })
    .input(CreateSpeakerInputSchema)
    .output(z.object({ speaker: SpeakerSchema }))
    .mutation(({ ctx, input: { idempotencyKey, ...input }, path }) =>
      withIdempotency(
        {
          appUserId: ctx.session.appUserId,
          procedure: path,
          idempotencyKey,
          request: input,
        },
        async () => {
          const { speaker } = await (
            await caller(ctx)
          ).dashboard.channels.createSpeaker({
            channelId: input.channelId,
            name: input.name,
          });
          return { id: speaker.id, name: speaker.name, slug: speaker.slug };
        },
        (speaker) => ({ speaker }),
      ),
    ),

  findDuplicates: apiProcedure
    .meta({
      scope: 'uploads:read',
      openapi: {
        method: 'POST',
        path: '/channels/{channelId}/uploads/find-duplicates',
        tags: tags.uploads,
        summary: 'Find uploads that may already be these files',
        description:
          'Checks up to 100 candidates (for example, videos about to be imported from another platform) against the channel’s uploads by title, publish date, length and file name. Candidates with no match are left out. Changes nothing; it is a POST only because the candidate list is too long for a URL.',
        errorResponses: errors({ input: true }),
      },
    })
    .input(FindDuplicatesInputSchema)
    .output(DuplicateMatchesSchema)
    .mutation(async ({ ctx, input: { channelId, candidates } }) => {
      const found = await (
        await caller(ctx)
      ).dashboard.mirror.findDuplicates({
        channelId,
        candidates: candidates.map((candidate) => ({
          key: candidate.key,
          title: candidate.title,
          publishedAt: candidate.publishedAt,
          lengthSeconds: candidate.lengthSeconds ?? null,
          originalFileName: candidate.fileName ?? null,
        })),
      });
      return {
        // Own keys only: a client's key may be `constructor` or the like.
        matches: candidates.flatMap(({ key }) =>
          Object.hasOwn(found, key) && found[key]
            ? [{ key, ...found[key] }]
            : [],
        ),
      };
    }),

  createUpload: apiProcedure
    .meta({
      scope: 'uploads:write',
      openapi: {
        method: 'POST',
        path: '/channels/{channelId}/uploads',
        tags: tags.uploads,
        summary: 'Create an upload and start its multipart file upload',
        description:
          'Creates the upload with its metadata and returns presigned URLs for each part of the file. PUT the parts, then call complete. An upload that is never completed is deleted after two days.',
        errorResponses: errors({
          input: true,
          conflict: true,
          unprocessable: true,
          scheduling: true,
        }),
      },
    })
    .input(CreateUploadInputSchema)
    .output(CreatedUploadSchema)
    .mutation(({ ctx, input: { idempotencyKey, ...input }, path }) => {
      const { channelId } = input;
      // Set on the first run so it isn't presigned twice; a replay presigns
      // again because the first URLs may have expired.
      let freshUrls: string[] | null = null;

      return withIdempotency(
        {
          appUserId: ctx.session.appUserId,
          procedure: path,
          idempotencyKey,
          request: input,
        },
        async () => {
          const api = await caller(ctx);
          const scheduledPublishAt = input.scheduledPublishAt ?? null;
          const seriesId = input.seriesId ?? null;
          const publishedAt = input.publishedAt ?? new Date();

          // Fail on a bad schedule or series before anything is created. The
          // record's real license and comment/download settings come from the
          // channel defaults, so stand-ins fill the form for this check.
          const form = uploadFormSchema.safeParse({
            title: input.title,
            description: input.description ?? '',
            license: input.license ?? 'STANDARD',
            publishedAt,
            // With a schedule, this is the visibility it goes live with, and
            // PRIVATE isn't allowed there; Public is the default either way.
            visibility: input.visibility ?? 'PUBLIC',
            scheduledPublishAt,
            userCommentsEnabled: input.commentsEnabled ?? true,
            downloadsEnabled: input.downloadsEnabled ?? true,
            seriesId,
          });
          if (!form.success) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: form.error.issues[0]?.message ?? 'Invalid upload.',
              cause: form.error,
            });
          }
          if (seriesId) {
            await assertSeriesInChannel(ctx, channelId, seriesId);
          }

          const created = await api.dashboard.mirror.createUpload({
            channelId,
            title: input.title,
            description: input.description ?? '',
            publishedAt,
            originalFileName: input.fileName,
            uploadMimeType: input.mimeType,
            bytes: input.sizeBytes,
            // A scheduled upload starts private; the schedule below carries
            // the visibility it goes live with.
            visibility: scheduledPublishAt ? 'PRIVATE' : input.visibility,
          });
          const ids = { channelId, uploadId: created.uploadId };

          // The remaining fields are ones only an editor may set, so they go
          // through the editor procedures. If any step fails, discard the
          // upload: the client asked for one configured as specified, not a
          // partly configured one.
          const needsEdit =
            input.license !== undefined ||
            input.commentsEnabled !== undefined ||
            input.downloadsEnabled !== undefined ||
            scheduledPublishAt !== null ||
            seriesId !== null;

          if (needsEdit) {
            try {
              await api.dashboard.channels.patchUploadRecord({
                ...ids,
                ...(input.license !== undefined
                  ? { license: input.license }
                  : {}),
                ...(scheduledPublishAt !== null
                  ? {
                      scheduledPublishAt,
                      visibility: input.visibility ?? 'PUBLIC',
                    }
                  : {}),
                ...(input.commentsEnabled !== undefined
                  ? { userCommentsEnabled: input.commentsEnabled }
                  : {}),
                ...(input.downloadsEnabled !== undefined
                  ? { downloadsEnabled: input.downloadsEnabled }
                  : {}),
                ...(seriesId !== null ? { seriesId } : {}),
              });
            } catch (error) {
              await api.dashboard.mirror
                .abortUpload({
                  ...ids,
                  s3UploadId: created.s3UploadId,
                  s3UploadKey: created.s3UploadKey,
                })
                .catch((cleanupError: unknown) => {
                  moduleLogger.error(
                    {
                      err:
                        cleanupError instanceof Error
                          ? cleanupError
                          : new Error(String(cleanupError)),
                      uploadId: created.uploadId,
                    },
                    'Failed to discard a partly configured API upload',
                  );
                });
              // The edit's "saved your changes" doesn't hold here: the
              // upload was just discarded.
              if (
                error instanceof TRPCError &&
                error.code === 'SERVICE_UNAVAILABLE'
              ) {
                throw new TRPCError({
                  code: 'SERVICE_UNAVAILABLE',
                  message:
                    'Scheduling is unavailable, so the upload was not created. Please try again.',
                  cause: error,
                });
              }
              throw error;
            }
          }

          freshUrls = created.urls;
          return {
            uploadId: created.uploadId,
            s3UploadId: created.s3UploadId,
            s3UploadKey: created.s3UploadKey,
            partSize: created.partSize,
            sizeBytes: input.sizeBytes,
          };
        },
        async (stored) => ({
          upload: {
            id: stored.uploadId,
            channelId,
            watchUrl: watchUrl(ctx, stored.uploadId),
          },
          multipart: {
            id: stored.s3UploadId,
            key: stored.s3UploadKey,
            partSize: stored.partSize,
            partUrls:
              freshUrls ??
              (await presignParts(
                stored.uploadId,
                stored.s3UploadId,
                stored.s3UploadKey,
                stored.sizeBytes,
              )),
          },
        }),
      );
    }),

  getUpload: apiProcedure
    .meta({
      scope: 'uploads:read',
      openapi: {
        method: 'GET',
        path: UPLOAD,
        tags: tags.uploads,
        summary: 'Get an upload and its processing status',
        errorResponses: errors({ input: true }),
      },
    })
    .input(UploadInputSchema)
    .output(UploadOutputSchema)
    .query(({ ctx, input }) => readUpload(ctx, input)),

  updateUpload: apiProcedure
    .meta({
      scope: 'uploads:write',
      openapi: {
        method: 'PATCH',
        path: UPLOAD,
        tags: tags.uploads,
        summary: 'Change an upload’s metadata or series',
        description:
          'Only the fields you send change. The metadata and the series move are applied together: if either is rejected, nothing changes.',
        errorResponses: errors({ input: true, scheduling: true }),
      },
    })
    .input(UpdateUploadInputSchema)
    .output(UploadOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { channelId, uploadId } = input;
      await (
        await caller(ctx)
      ).dashboard.channels.patchUploadRecord({
        channelId,
        uploadId,
        title: input.title,
        description: input.description,
        license: input.license,
        publishedAt: input.publishedAt,
        visibility: input.visibility,
        scheduledPublishAt: input.scheduledPublishAt,
        userCommentsEnabled: input.commentsEnabled,
        downloadsEnabled: input.downloadsEnabled,
        seriesId: input.seriesId,
      });
      return readUpload(ctx, { channelId, uploadId });
    }),

  createThumbnail: apiProcedure
    .meta({
      scope: 'uploads:write',
      openapi: {
        method: 'POST',
        path: `${UPLOAD}/thumbnail`,
        tags: tags.uploads,
        summary: 'Start uploading a custom thumbnail',
        description:
          'Only before the upload is completed. PUT the parts, then call thumbnail/complete.',
        errorResponses: errors({
          input: true,
          conflict: true,
          unprocessable: true,
        }),
      },
    })
    .input(CreateThumbnailInputSchema)
    .output(CreatedThumbnailSchema)
    .mutation(({ ctx, input: { idempotencyKey, ...input }, path }) => {
      let freshUrls: string[] | null = null;
      return withIdempotency(
        {
          appUserId: ctx.session.appUserId,
          procedure: path,
          idempotencyKey,
          request: input,
        },
        async () => {
          const multipart = await (
            await caller(ctx)
          ).dashboard.mirror.createThumbnailUpload({
            channelId: input.channelId,
            uploadId: input.uploadId,
            uploadMimeType: input.mimeType,
            bytes: input.sizeBytes,
          });
          freshUrls = multipart.urls;
          return {
            s3UploadId: multipart.s3UploadId,
            s3UploadKey: multipart.s3UploadKey,
            partSize: multipart.partSize,
          };
        },
        async (stored) => ({
          multipart: {
            id: stored.s3UploadId,
            key: stored.s3UploadKey,
            partSize: stored.partSize,
            partUrls:
              freshUrls ??
              (await presignParts(
                input.uploadId,
                stored.s3UploadId,
                stored.s3UploadKey,
                input.sizeBytes,
              )),
          },
        }),
      );
    }),

  completeThumbnail: apiProcedure
    .meta({
      scope: 'uploads:write',
      openapi: {
        method: 'POST',
        path: `${UPLOAD}/thumbnail/complete`,
        tags: tags.uploads,
        summary: 'Finish the thumbnail upload',
        description:
          'Safe to retry: completing a handle that already completed returns the same result without completing it again.',
        errorResponses: errors({ input: true }),
      },
    })
    .input(CompleteMultipartInputSchema)
    .output(UploadRefSchema)
    .mutation(async ({ ctx, input }) => {
      assertHandleKind(input.uploadId, input.multipart.key, 'thumbnail');
      await (
        await caller(ctx)
      ).dashboard.mirror.finalizeThumbnailUpload({
        channelId: input.channelId,
        uploadId: input.uploadId,
        s3UploadId: input.multipart.id,
        s3UploadKey: input.multipart.key,
        s3PartETags: input.partETags,
      });
      return { upload: { id: input.uploadId } };
    }),

  abortThumbnail: apiProcedure
    .meta({
      scope: 'uploads:write',
      openapi: {
        method: 'POST',
        path: `${UPLOAD}/thumbnail/abort`,
        tags: tags.uploads,
        summary: 'Cancel the thumbnail upload',
        description:
          'The upload itself is kept and gets generated thumbnails instead. Returns 409 if the thumbnail upload was already completed.',
        errorResponses: errors({ input: true, conflict: true }),
      },
    })
    .input(AbortMultipartInputSchema)
    .output(UploadRefSchema)
    .mutation(async ({ ctx, input }) => {
      assertHandleKind(input.uploadId, input.multipart.key, 'thumbnail');
      await (
        await caller(ctx)
      ).dashboard.mirror.abortThumbnailUpload({
        channelId: input.channelId,
        uploadId: input.uploadId,
        s3UploadId: input.multipart.id,
        s3UploadKey: input.multipart.key,
      });
      return { upload: { id: input.uploadId } };
    }),

  completeUpload: apiProcedure
    .meta({
      scope: 'uploads:write',
      openapi: {
        method: 'POST',
        path: `${UPLOAD}/complete`,
        tags: tags.uploads,
        summary: 'Finish the file upload and start processing',
        description:
          'Safe to retry: completing a handle that already completed returns the same result without completing it again.',
        errorResponses: errors({ input: true }),
      },
    })
    .input(CompleteMultipartInputSchema)
    .output(UploadRefSchema)
    .mutation(async ({ ctx, input }) => {
      assertHandleKind(input.uploadId, input.multipart.key, 'media');
      await (
        await caller(ctx)
      ).dashboard.mirror.finalizeUpload({
        channelId: input.channelId,
        uploadId: input.uploadId,
        s3UploadId: input.multipart.id,
        s3UploadKey: input.multipart.key,
        s3PartETags: input.partETags,
      });
      return { upload: { id: input.uploadId } };
    }),

  abortUpload: apiProcedure
    .meta({
      scope: 'uploads:write',
      openapi: {
        method: 'POST',
        path: `${UPLOAD}/abort`,
        tags: tags.uploads,
        summary: 'Cancel the file upload and delete the upload',
        description:
          'Safe to retry: while the delete is still running, a retry succeeds again. Once the upload is gone, a retry returns 404. Returns 409 if the file upload was already completed.',
        errorResponses: errors({ input: true, conflict: true }),
      },
    })
    .input(AbortMultipartInputSchema)
    .output(UploadRefSchema)
    .mutation(async ({ ctx, input }) => {
      assertHandleKind(input.uploadId, input.multipart.key, 'media');
      await (
        await caller(ctx)
      ).dashboard.mirror.abortUpload({
        channelId: input.channelId,
        uploadId: input.uploadId,
        s3UploadId: input.multipart.id,
        s3UploadKey: input.multipart.key,
      });
      return { upload: { id: input.uploadId } };
    }),

  getSpeakerLabels: apiProcedure
    .meta({
      scope: 'uploads:read',
      openapi: {
        method: 'GET',
        path: `${UPLOAD}/speaker-labels`,
        tags: tags.uploads,
        summary: 'List the transcript’s speaker labels',
        errorResponses: errors({ input: true }),
      },
    })
    .input(UploadInputSchema)
    .output(SpeakerLabelsOutputSchema)
    .query(({ ctx, input }) => readSpeakerLabels(ctx, input)),

  setSpeakerLabels: apiProcedure
    .meta({
      scope: 'uploads:write',
      openapi: {
        method: 'PUT',
        path: `${UPLOAD}/speaker-labels`,
        tags: tags.uploads,
        summary: 'Attribute speaker labels to channel speakers',
        errorResponses: errors({
          input: true,
          conflict: true,
          unprocessable: true,
        }),
      },
    })
    .input(SetSpeakerLabelsInputSchema)
    .output(SpeakerLabelsOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const ids = { channelId: input.channelId, uploadId: input.uploadId };
      const state = await readSpeakerLabels(ctx, ids);
      assertLabelsReady(state);
      const known = new Set(state.labels.map((entry) => entry.label));
      const unknown = input.labels.find((entry) => !known.has(entry.label));
      if (unknown) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `"${unknown.label}" is not a speaker label in this transcript.`,
        });
      }

      await (
        await caller(ctx)
      ).dashboard.channels.saveSpeakerLabeling({
        ...ids,
        paragraphLabels: [],
        attributions: input.labels.map((entry) => ({
          speakerLabel: entry.label,
          speakerId: entry.speakerId,
        })),
      });

      return readSpeakerLabels(ctx, ids);
    }),

  setPrimarySpeaker: apiProcedure
    .meta({
      scope: 'uploads:write',
      openapi: {
        method: 'PUT',
        path: `${UPLOAD}/primary-speaker`,
        tags: tags.uploads,
        summary: 'Attribute the longest-speaking label to a speaker',
        errorResponses: errors({
          input: true,
          conflict: true,
          unprocessable: true,
        }),
      },
    })
    .input(SetPrimarySpeakerInputSchema)
    .output(PrimarySpeakerOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const ids = { channelId: input.channelId, uploadId: input.uploadId };
      const state = await readSpeakerLabels(ctx, ids);
      assertLabelsReady(state);
      // `labels` is sorted longest-speaking first.
      const primary = state.labels[0];
      if (!primary) {
        throw new TRPCError({
          code: 'UNPROCESSABLE_CONTENT',
          message: 'The transcript has no speaker labels to attribute.',
        });
      }

      await (
        await caller(ctx)
      ).dashboard.channels.saveSpeakerLabeling({
        ...ids,
        paragraphLabels: [],
        attributions: [
          { speakerLabel: primary.label, speakerId: input.speakerId },
        ],
      });

      return {
        primaryLabel: primary.label,
        ...(await readSpeakerLabels(ctx, ids)),
      };
    }),
});

export type ApiRouter = typeof apiRouter;
