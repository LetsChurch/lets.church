/**
 * Inputs and outputs of the public API (api/router.ts). These schemas are the
 * contract: the procedures validate against them at runtime and the OpenAPI
 * document (`/api/v1/openapi.json`) is generated from them, so the published
 * spec can't drift from the server. Change them like a public interface:
 * additive changes only within v1.
 *
 * Conventions:
 * - Inputs are `strict`, so a misspelled field is rejected instead of being
 *   silently ignored (which would otherwise publish an upload with a setting
 *   the client thought it had changed).
 * - Dates are ISO 8601 strings in both directions. The bridge serves plain
 *   JSON (no superjson), so outputs are formatted before returning.
 * - Ids accept a UUID or its short form and come back as UUIDs.
 * - `.meta({ id })` names a schema in the document's components, which is
 *   the type name generated clients use.
 */
import {
  UploadLicense,
  UploadListVisibility,
  UploadVisibility,
} from '@letschurch/db/types';
import { z } from 'zod';

import { IncomingIdSchema } from '@/schemas/common';
import {
  MIRROR_DESCRIPTION_MAX,
  MIRROR_DUPLICATE_CANDIDATES_MAX,
  MIRROR_MAX_BYTES,
  MIRROR_THUMBNAIL_MAX_BYTES,
  MIRROR_TITLE_MAX,
} from '@/schemas/dashboard/mirror';

import { IdempotencyKeySchema } from './idempotency';

// ---------------------------------------------------------------------------
// Shared pieces

const IdSchema = IncomingIdSchema.meta({
  description: 'A UUID, or its short form as shown in lets.church URLs.',
});

const ChannelPathSchema = { channelId: IdSchema };
const UploadPathSchema = { channelId: IdSchema, uploadId: IdSchema };

const DateTimeInputSchema = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .meta({ description: 'ISO 8601 date-time with an offset or Z.' });

const DateTimeOutputSchema = z.iso.datetime({ offset: true });

const VisibilitySchema = z
  .enum(UploadVisibility)
  .meta({ id: 'UploadVisibility' });
const LicenseSchema = z.enum(UploadLicense).meta({ id: 'UploadLicense' });
const SeriesVisibilitySchema = z
  .enum(UploadListVisibility)
  .meta({ id: 'SeriesVisibility' });

const titleSchema = z.string().trim().min(1).max(MIRROR_TITLE_MAX);
const descriptionSchema = z.string().max(MIRROR_DESCRIPTION_MAX);

/** The `{id, key}` pair that names one multipart upload. */
const MultipartHandleSchema = z
  .object({
    id: z.string().min(1).max(1024),
    key: z.string().min(1).max(1024),
  })
  .strict()
  .meta({
    id: 'MultipartHandle',
    description:
      'Names one multipart upload. Send it back unchanged to complete or abort.',
  });

export const MultipartSchema = z
  .object({
    id: z.string(),
    key: z.string(),
    partSize: z.number().int().meta({
      description:
        'Bytes per part. Split the file into parts of this size; the last part may be smaller.',
    }),
    partUrls: z.array(z.url()).meta({
      description:
        'One presigned URL per part, in order. PUT each part to its URL and keep the ETag response header. URLs expire after 12 hours.',
    }),
  })
  .meta({ id: 'Multipart' });

const ETagsSchema = z
  .array(
    z
      .string()
      .max(256)
      // Storage returns the header value wrapped in quotes; accept either.
      .transform((eTag) => eTag.replaceAll('"', ''))
      .pipe(z.string().min(1)),
  )
  .min(1)
  .max(10_000)
  .meta({
    description:
      'The ETag of each part, in part order, as returned by its PUT. Quotes are optional.',
  });

// ---------------------------------------------------------------------------
// Account

export const MeOutputSchema = z
  .object({
    username: z.string().nullable(),
    channels: z.array(
      z
        .object({ id: z.uuid(), name: z.string(), slug: z.string() })
        .meta({ id: 'Channel' }),
    ),
  })
  .meta({ id: 'Me' });

// ---------------------------------------------------------------------------
// Series and speakers

export const SeriesSchema = z
  .object({
    id: z.uuid(),
    title: z.string(),
    visibility: SeriesVisibilitySchema,
    uploadCount: z.number().int(),
  })
  .meta({ id: 'Series' });

export const ListSeriesInputSchema = z
  .object({
    ...ChannelPathSchema,
    q: z.string().trim().max(200).optional().meta({
      description: 'Only series whose title contains this text.',
    }),
  })
  .strict();

export const CreateSeriesInputSchema = z
  .object({
    ...ChannelPathSchema,
    title: z.string().trim().min(1).max(255),
    visibility: SeriesVisibilitySchema.optional(),
    idempotencyKey: IdempotencyKeySchema.optional(),
  })
  .strict();

export const SpeakerSchema = z
  .object({ id: z.uuid(), name: z.string(), slug: z.string() })
  .meta({ id: 'Speaker' });

export const ChannelInputSchema = z.object(ChannelPathSchema).strict();

export const CreateSpeakerInputSchema = z
  .object({
    ...ChannelPathSchema,
    name: z.string().trim().min(1).max(200),
    idempotencyKey: IdempotencyKeySchema.optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Uploads

export const UploadInputSchema = z.object(UploadPathSchema).strict();

export const FindDuplicatesInputSchema = z
  .object({
    ...ChannelPathSchema,
    candidates: z
      .array(
        z
          .object({
            key: z.string().min(1).max(64).meta({
              description:
                'Your identifier for this candidate (for example, the source platform’s video id). Matches come back under it.',
            }),
            title: z.string().max(MIRROR_TITLE_MAX),
            publishedAt: DateTimeInputSchema,
            lengthSeconds: z.number().nonnegative().max(1_000_000).optional(),
            fileName: z.string().max(255).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(MIRROR_DUPLICATE_CANDIDATES_MAX),
  })
  .strict();

export const DuplicateMatchSchema = z
  .object({
    key: z.string(),
    uploadId: z.uuid(),
    title: z.string().nullable(),
    confidence: z.enum(['exact', 'likely']).meta({
      description:
        '`exact`: same title and publish date, and the same length or file name. `likely`: close enough to check by hand.',
    }),
  })
  .meta({ id: 'DuplicateMatch' });

export const DuplicateMatchesSchema = z
  .object({ matches: z.array(DuplicateMatchSchema) })
  .meta({ id: 'DuplicateMatches' });

export const CreateUploadInputSchema = z
  .object({
    ...ChannelPathSchema,
    title: titleSchema,
    description: descriptionSchema.optional(),
    fileName: z.string().max(255).optional(),
    mimeType: z
      .string()
      .max(100)
      .regex(/^(video|audio)\/[\w.+-]+$/, 'Only video or audio files'),
    sizeBytes: z.number().int().positive().max(MIRROR_MAX_BYTES),
    publishedAt: DateTimeInputSchema.optional(),
    visibility: VisibilitySchema.optional(),
    license: LicenseSchema.optional(),
    commentsEnabled: z.boolean().optional(),
    downloadsEnabled: z.boolean().optional(),
    scheduledPublishAt: DateTimeInputSchema.nullable().optional().meta({
      description:
        'Publish at this time instead of now. Until then the upload is private; at this time it takes `visibility` (Public or Unlisted; Public if omitted).',
    }),
    seriesId: IdSchema.nullable().optional(),
    idempotencyKey: IdempotencyKeySchema.optional(),
  })
  .strict();

export const CreatedUploadSchema = z
  .object({
    upload: z.object({
      id: z.uuid(),
      channelId: z.uuid(),
      watchUrl: z.url(),
    }),
    multipart: MultipartSchema,
  })
  .meta({ id: 'CreatedUpload' });

export const UpdateUploadInputSchema = z
  .object({
    ...UploadPathSchema,
    title: titleSchema.optional(),
    description: descriptionSchema.optional(),
    publishedAt: DateTimeInputSchema.optional(),
    visibility: VisibilitySchema.optional(),
    license: LicenseSchema.optional(),
    commentsEnabled: z.boolean().optional(),
    downloadsEnabled: z.boolean().optional(),
    scheduledPublishAt: DateTimeInputSchema.nullable().optional(),
    seriesId: IdSchema.nullable().optional().meta({
      description: 'Move the upload into this series; null removes it.',
    }),
  })
  .strict()
  .refine(
    ({ channelId: _c, uploadId: _u, ...fields }) =>
      Object.values(fields).some((value) => value !== undefined),
    { message: 'Provide at least one field to change' },
  );

const ProgressSchema = z.object({
  progress: z.number().nullable(),
  finishedAt: DateTimeOutputSchema.nullable(),
});

export const UploadSchema = z
  .object({
    id: z.uuid(),
    channelId: z.uuid(),
    title: z.string().nullable(),
    description: z.string().nullable(),
    license: LicenseSchema,
    visibility: VisibilitySchema.meta({
      description:
        'What the upload is visible as once live. While a schedule is set it is held private until `scheduledPublishAt`.',
    }),
    publishedAt: DateTimeOutputSchema,
    scheduledPublishAt: DateTimeOutputSchema.nullable(),
    commentsEnabled: z.boolean(),
    downloadsEnabled: z.boolean(),
    series: z.object({ id: z.uuid(), title: z.string() }).nullable(),
    thumbnailUrl: z.string().nullable(),
    watchUrl: z.url(),
    status: z.enum(['uploading', 'processing', 'ready']).meta({
      description:
        '`uploading` until the file is completed, `processing` while it is transcoded and transcribed, then `ready`.',
    }),
    transcriptReady: z.boolean().meta({
      description:
        'True once transcript paragraphs exist, so speaker labels can be read and attributed. Paragraphs can land a few minutes after `status` becomes `ready`. Media with no audio track, such as a silent screen recording, never gets a transcript.',
    }),
    transcoding: ProgressSchema,
    transcription: ProgressSchema,
  })
  .meta({ id: 'Upload' });

export const UploadOutputSchema = z.object({ upload: UploadSchema });

export const CreateThumbnailInputSchema = z
  .object({
    ...UploadPathSchema,
    mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
    sizeBytes: z.number().int().positive().max(MIRROR_THUMBNAIL_MAX_BYTES),
    idempotencyKey: IdempotencyKeySchema.optional(),
  })
  .strict();

export const CreatedThumbnailSchema = z
  .object({ multipart: MultipartSchema })
  .meta({ id: 'CreatedThumbnail' });

export const CompleteMultipartInputSchema = z
  .object({
    ...UploadPathSchema,
    multipart: MultipartHandleSchema,
    partETags: ETagsSchema,
  })
  .strict();

export const AbortMultipartInputSchema = z
  .object({ ...UploadPathSchema, multipart: MultipartHandleSchema })
  .strict();

export const UploadRefSchema = z
  .object({ upload: z.object({ id: z.uuid() }) })
  .meta({ id: 'UploadRef' });

// ---------------------------------------------------------------------------
// Speaker labels

export const SpeakerLabelSchema = z
  .object({
    label: z.string(),
    speakingSeconds: z.number(),
    paragraphCount: z.number().int(),
    speaker: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  })
  .meta({
    id: 'SpeakerLabel',
    description:
      'One diarized voice in the transcript, longest-speaking first.',
  });

export const SpeakerLabelsOutputSchema = z
  .object({
    transcriptReady: z.boolean(),
    labels: z.array(SpeakerLabelSchema),
  })
  .meta({ id: 'SpeakerLabels' });

export const SetSpeakerLabelsInputSchema = z
  .object({
    ...UploadPathSchema,
    // The label bounds match `saveSpeakerLabelingSchema`. A transcript has a
    // handful of labels; 100 leaves room without accepting an unbounded list.
    labels: z
      .array(
        z
          .object({
            label: z.string().trim().min(1).max(120),
            speakerId: IdSchema.nullable().meta({
              description:
                "The channel speaker; null clears the label's speaker.",
            }),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();

export const SetPrimarySpeakerInputSchema = z
  .object({ ...UploadPathSchema, speakerId: IdSchema })
  .strict();

export const PrimarySpeakerOutputSchema = z
  .object({
    primaryLabel: z.string(),
    transcriptReady: z.boolean(),
    labels: z.array(SpeakerLabelSchema),
  })
  .meta({ id: 'PrimarySpeaker' });
