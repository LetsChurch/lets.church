import {
  ChannelVisibility,
  UploadLicense,
  UploadListType,
  UploadListVisibility,
  UploadVisibility,
} from '@letschurch/db/types';
import sanitizeFilename from 'sanitize-filename';
import { z } from 'zod';

import { spokenLanguageSchema } from '../../util/spoken-languages';
import { IncomingIdSchema } from '../common';
import {
  nameSchema,
  optionalUrlSchema,
  reviewerNotesSchema,
  socialLinksSchema,
} from './approval';

// Common field schemas
export const channelIdSchema = IncomingIdSchema;
export const uploadIdSchema = IncomingIdSchema;
export const userIdSchema = IncomingIdSchema;
export const playlistIdSchema = IncomingIdSchema;

export const paginationSchema = z.object({
  page: z.number().min(1).default(1),
  limit: z.number().min(1).max(100).default(20),
});

// Channel schemas
export const channelFormSchema = z.object({
  name: z.string().min(1, 'Channel name is required'),
  slug: z
    .string()
    .trim()
    .min(1, 'Channel slug is required')
    .regex(
      /^[a-zA-Z0-9_-]+$/,
      'Slug can only contain letters, numbers, underscores, and hyphens',
    ),
  description: z.string(),
  visibility: z.nativeEnum(ChannelVisibility),
  websiteUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  facebookUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  instagramUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  xUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  youtubeUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  tiktokUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  linkedinUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  threadsUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  applePodcastsUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  spotifyUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  rssUrl: z
    .url({ protocol: /^https?$/, message: 'Invalid URL' })
    .optional()
    .or(z.literal('')),
  defaultUploadVisibility: z.nativeEnum(UploadVisibility).nullable().optional(),
  defaultUploadLicense: z.nativeEnum(UploadLicense).nullable().optional(),
  defaultUploadCommentsEnabled: z.boolean().nullable().optional(),
  defaultUploadDownloadsEnabled: z.boolean().nullable().optional(),
  // Search's fallback for uploads with no detected or overridden language.
  defaultLanguage: spokenLanguageSchema.nullable().optional(),
});

// On create, a blank slug is allowed: the create procedure auto-generates one
// from the name (mirrors churches). Editing keeps the slug required so an
// existing channel's web address can't be blanked out.
export const createChannelSchema = channelFormSchema.extend({
  // Stricter than editing, which has to keep saving what's already there.
  name: nameSchema('Channel name is required'),
  websiteUrl: optionalUrlSchema,
  ...socialLinksSchema.shape,
  slug: z
    .string()
    .trim()
    .regex(
      /^[a-zA-Z0-9_-]+$/,
      'Slug can only contain letters, numbers, underscores, and hyphens',
    )
    .optional()
    .or(z.literal('')),
  reviewerNotes: reviewerNotesSchema,
});

export const updateChannelSchema = channelFormSchema.extend({
  channelId: channelIdSchema,
});

// How far ahead an upload may be scheduled to publish.
export const MAX_SCHEDULE_AHEAD_DAYS = 365;

// Upload schemas
const uploadFormFields = z.object({
  title: z.string().min(1, 'Title is required'),
  description: z.string(),
  license: z.nativeEnum(UploadLicense),
  publishedAt: z.date(),
  visibility: z.nativeEnum(UploadVisibility),
  // Scheduled publishing. When set, `visibility` is the visibility the upload
  // goes live with at this time; until then it is stored as PRIVATE. Null
  // publishes per `visibility` immediately.
  scheduledPublishAt: z.date().nullable(),
  userCommentsEnabled: z.boolean(),
  downloadsEnabled: z.boolean(),
  seriesId: z.string().nullable(),
});

function checkSchedule(
  value: Pick<
    z.infer<typeof uploadFormFields>,
    'visibility' | 'scheduledPublishAt'
  >,
  ctx: z.RefinementCtx,
) {
  const at = value.scheduledPublishAt;
  if (!at) return;
  if (value.visibility === 'PRIVATE') {
    ctx.addIssue({
      code: 'custom',
      path: ['visibility'],
      message: 'A scheduled upload goes live as Public or Unlisted',
    });
  }
  const now = Date.now();
  if (at.getTime() <= now) {
    ctx.addIssue({
      code: 'custom',
      path: ['scheduledPublishAt'],
      message: 'Choose a time in the future',
    });
  } else if (at.getTime() > now + MAX_SCHEDULE_AHEAD_DAYS * 86_400_000) {
    ctx.addIssue({
      code: 'custom',
      path: ['scheduledPublishAt'],
      message: `Schedule at most ${MAX_SCHEDULE_AHEAD_DAYS} days ahead`,
    });
  }
}

export const uploadFormSchema = uploadFormFields.superRefine(checkSchedule);

export const updateUploadSchema = uploadFormFields
  .extend({
    channelId: channelIdSchema,
    uploadId: uploadIdSchema,
  })
  .superRefine(checkSchedule);

/** An upload's spoken language; null to let Whisper detect it. */
export const setUploadLanguageSchema = z.object({
  channelId: channelIdSchema,
  uploadId: uploadIdSchema,
  language: spokenLanguageSchema.nullable(),
});

/**
 * Partial update for the upload API's PATCH. Metadata fields and `seriesId`
 * are applied in one locked transaction so a rejected series target cannot
 * leave earlier metadata or a removed series behind.
 */
export const patchUploadRecordSchema = z
  .object({
    channelId: channelIdSchema,
    uploadId: uploadIdSchema,
    title: z.string().min(1, 'Title is required').optional(),
    description: z.string().optional(),
    license: z.nativeEnum(UploadLicense).optional(),
    publishedAt: z.date().optional(),
    visibility: z.nativeEnum(UploadVisibility).optional(),
    scheduledPublishAt: z.date().nullable().optional(),
    userCommentsEnabled: z.boolean().optional(),
    downloadsEnabled: z.boolean().optional(),
    // null clears the series; omit to leave it alone.
    seriesId: IncomingIdSchema.nullable().optional(),
  })
  .refine(
    (value) =>
      Object.entries(value).some(
        ([key, field]) =>
          key !== 'channelId' && key !== 'uploadId' && field !== undefined,
      ),
    { message: 'Provide at least one field to change' },
  );

export type PatchUploadRecordInput = z.infer<typeof patchUploadRecordSchema>;

type UploadRecordPatchFields = {
  title: string | null;
  description: string | null;
  license: z.infer<typeof uploadFormFields>['license'];
  publishedAt: Date;
  visibility: z.infer<typeof uploadFormFields>['visibility'];
  scheduledPublishAt: Date | null;
  scheduledVisibility: z.infer<typeof uploadFormFields>['visibility'] | null;
  userCommentsEnabled: boolean;
  downloadsEnabled: boolean;
};

/**
 * Merge a partial PATCH onto the current row. Omitted fields keep their stored
 * value; clearing a schedule without a new `publishedAt` dates the upload now
 * when the stored date was still in the future.
 */
export function mergeUploadRecordPatch(
  upload: UploadRecordPatchFields,
  patch: Omit<PatchUploadRecordInput, 'channelId' | 'uploadId' | 'seriesId'>,
  now = new Date(),
) {
  const scheduledPublishAt =
    patch.scheduledPublishAt !== undefined
      ? patch.scheduledPublishAt
      : upload.scheduledPublishAt;
  let publishedAt = patch.publishedAt ?? upload.publishedAt;
  if (
    upload.scheduledPublishAt &&
    !scheduledPublishAt &&
    patch.publishedAt === undefined &&
    publishedAt.getTime() > now.getTime()
  ) {
    publishedAt = now;
  }

  return {
    title: patch.title ?? upload.title ?? '',
    description: patch.description ?? upload.description ?? '',
    license: patch.license ?? upload.license,
    publishedAt,
    visibility:
      patch.visibility ?? upload.scheduledVisibility ?? upload.visibility,
    scheduledPublishAt,
    userCommentsEnabled:
      patch.userCommentsEnabled ?? upload.userCommentsEnabled,
    downloadsEnabled: patch.downloadsEnabled ?? upload.downloadsEnabled,
    // uploadFormSchema requires seriesId; series moves are applied separately.
    seriesId: null as string | null,
  };
}

// Member management schemas
export const memberPermissionsSchema = z.object({
  isAdmin: z.boolean().default(false),
  canEdit: z.boolean().default(false),
  canUpload: z.boolean().default(true),
  canDownload: z.boolean().default(false),
});

export const addMemberSchema = z
  .object({
    channelId: channelIdSchema,
    userId: userIdSchema,
  })
  .and(memberPermissionsSchema);

export const removeMemberSchema = z.object({
  channelId: channelIdSchema,
  appUserId: userIdSchema,
});

// Query input schemas
export const channelQuerySchema = z.object({
  channelId: channelIdSchema,
});

export const uploadQuerySchema = z.object({
  channelId: channelIdSchema,
  uploadId: uploadIdSchema,
});

export const channelUploadsQuerySchema = channelQuerySchema
  .and(paginationSchema)
  .and(
    z.object({
      search: z.string().optional(),
      sort: z
        .enum(['title', 'visibility', 'views', 'createdAt'])
        .default('createdAt'),
      direction: z.enum(['asc', 'desc']).default('desc'),
    }),
  );

export const userSearchSchema = z.object({
  channelId: channelIdSchema,
  query: z.string().min(1),
});

export const inviteChannelMemberSchema = z
  .object({
    channelId: channelIdSchema,
    email: z.preprocess(
      (val) => (typeof val === 'string' ? val.toLowerCase().trim() : val),
      z.email('Invalid email address'),
    ),
  })
  .and(memberPermissionsSchema);

export const respondToChannelInvitationSchema = z.object({
  token: IncomingIdSchema,
  accept: z.boolean(),
});

export const cancelChannelInvitationSchema = z.object({
  channelId: channelIdSchema,
  invitationId: IncomingIdSchema,
});

export const resendChannelInvitationSchema = z.object({
  channelId: channelIdSchema,
  invitationId: IncomingIdSchema,
});

// Speaker library schemas
export const speakerIdSchema = IncomingIdSchema;
const speakerLabelSchema = z.string().trim().min(1).max(120);

export const uploadSpeakerQuerySchema = z.object({
  channelId: channelIdSchema,
  uploadId: uploadIdSchema,
});

export const setParagraphLabelSchema = z.object({
  channelId: channelIdSchema,
  uploadId: uploadIdSchema,
  paragraphId: IncomingIdSchema,
  label: speakerLabelSchema,
});

// Batched save of a labeling session: paragraph-label overrides + label→speaker
// attributions applied in one transaction with a single reindex. A null
// speakerId unassigns the label.
export const saveSpeakerLabelingSchema = z.object({
  channelId: channelIdSchema,
  uploadId: uploadIdSchema,
  paragraphLabels: z
    .array(
      z.object({
        paragraphId: IncomingIdSchema,
        label: speakerLabelSchema,
      }),
    )
    .default([]),
  attributions: z
    .array(
      z.object({
        speakerLabel: speakerLabelSchema,
        speakerId: speakerIdSchema.nullable(),
      }),
    )
    .default([]),
});

export const attributeSpeakerSchema = z.object({
  channelId: channelIdSchema,
  uploadId: uploadIdSchema,
  speakerLabel: speakerLabelSchema,
  speakerId: speakerIdSchema,
});

export const unattributeSpeakerSchema = z.object({
  channelId: channelIdSchema,
  uploadId: uploadIdSchema,
  speakerLabel: speakerLabelSchema,
});

export const suggestSpeakerCandidatesSchema = z.object({
  channelId: channelIdSchema,
  uploadId: uploadIdSchema,
  speakerLabel: speakerLabelSchema,
});

export const createSpeakerSchema = z.object({
  channelId: channelIdSchema,
  name: z.string().trim().min(1, 'Name is required').max(200),
  slug: z
    .string()
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      'Slug can only contain lowercase letters, numbers, and hyphens',
    )
    .optional(),
  bio: z.string().max(2000).optional(),
});

export const updateSpeakerSchema = z.object({
  channelId: channelIdSchema,
  speakerId: speakerIdSchema,
  name: z.string().trim().min(1).max(200).optional(),
  bio: z.string().max(2000).nullable().optional(),
});

export const deleteSpeakerSchema = z.object({
  channelId: channelIdSchema,
  speakerId: speakerIdSchema,
});

export const searchSpeakersSchema = z.object({
  channelId: channelIdSchema,
  query: z.string().trim().min(1).max(200),
});

// Site-admin speaker search. Without `channelId` it spans every channel (the
// merge target picker); with one it's scoped to that channel's assignable pool
// (own + ACCEPTED links), for picking an existing speaker to attribute a queue
// cluster to. `excludeId` drops one speaker (e.g. a merge's source).
export const adminSearchSpeakersSchema = z.object({
  query: z.string().trim().min(1).max(200),
  channelId: channelIdSchema.optional(),
  excludeId: speakerIdSchema.optional(),
});

// Merge the `sourceId` speaker into `targetId`: move every attribution, link,
// and tag request onto the target, then permanently delete the source.
export const mergeSpeakersSchema = z.object({
  sourceId: speakerIdSchema,
  targetId: speakerIdSchema,
});

export const requestSpeakerLinkSchema = z.object({
  channelId: channelIdSchema,
  speakerId: speakerIdSchema,
  forUploadId: uploadIdSchema.optional(),
});

export const speakerLinkActionSchema = z.object({
  channelId: channelIdSchema,
  linkId: IncomingIdSchema,
});

export const approveSpeakerLinkSchema = z.object({
  channelId: channelIdSchema,
  linkId: IncomingIdSchema,
  scope: z.enum(['upload', 'channel']),
});

// One (upload, effective-label) → speaker assignment from the labeling queue.
export const speakerAssignmentSchema = z.object({
  uploadId: uploadIdSchema,
  speakerLabel: speakerLabelSchema,
  speakerId: speakerIdSchema,
});

// Per-channel labeling queue (channel admins).
export const getSpeakerLabelingQueueSchema = z.object({
  channelId: channelIdSchema,
  minMatchPercent: z.number().min(0).max(100).optional(),
  // Pagination over the unlabeled segments (most-spoken first). One page bounds
  // the per-request scan + kNN + clustering so large channels don't time out.
  limit: z.number().min(1).max(500).optional(),
  offset: z.number().min(0).optional(),
});

export const getSpeakerAppearancesSchema = z.object({
  channelId: channelIdSchema,
  limit: z.number().min(1).max(500).optional(),
  offset: z.number().min(0).optional(),
});

export const assignSpeakerLabelsSchema = z.object({
  channelId: channelIdSchema,
  assignments: z.array(speakerAssignmentSchema).min(1).max(500),
});

// Site-admin labeling queue (across all channels).
export const adminLabelingQueueSchema = z.object({
  minMatchPercent: z.number().min(0).max(100).optional(),
  limit: z.number().min(1).max(1000).optional(),
  offset: z.number().min(0).optional(),
});

export const adminAssignSpeakerLabelsSchema = z.object({
  assignments: z.array(speakerAssignmentSchema).min(1).max(500),
});

// Mass-mark a cluster of unlabeled segments as one new speaker.
const clusterMemberSchema = z.object({
  uploadId: uploadIdSchema,
  speakerLabel: speakerLabelSchema,
});

export const createSpeakerFromClusterSchema = z.object({
  channelId: channelIdSchema,
  name: z.string().trim().min(1, 'Name is required').max(200),
  members: z.array(clusterMemberSchema).min(1).max(500),
});

export const adminCreateSpeakerFromClusterSchema = z.object({
  channelId: channelIdSchema,
  name: z.string().trim().min(1, 'Name is required').max(200),
  members: z.array(clusterMemberSchema).min(1).max(500),
});

// Owner asks the content channel to tag its speaker on another channel's upload.
export const requestSpeakerTagSchema = z.object({
  channelId: channelIdSchema,
  speakerId: speakerIdSchema,
  uploadId: uploadIdSchema,
  speakerLabel: speakerLabelSchema,
});

export const tagRequestActionSchema = z.object({
  channelId: channelIdSchema,
  requestId: IncomingIdSchema,
});

export const adminSpeakersPageSchema = z.object({
  page: z.number().min(1).default(1),
});

export const createUploadSchema = z.object({
  channelId: channelIdSchema,
  originalFileName: z
    .string()
    .optional()
    .transform((val) => (val ? sanitizeFilename(val) : val)),
});

export const deleteUploadSchema = z.object({
  channelId: channelIdSchema,
  uploadId: uploadIdSchema,
});

export const bulkSetVisibilitySchema = z.object({
  channelId: channelIdSchema,
  uploadIds: z
    .array(uploadIdSchema)
    .min(1, 'At least one upload must be selected'),
  visibility: z.nativeEnum(UploadVisibility),
});

// Playlist schemas
export const playlistFormSchema = z.object({
  title: z.string().min(1, 'Playlist title is required'),
  type: z.nativeEnum(UploadListType).default('PLAYLIST'),
});

export const createPlaylistSchema = playlistFormSchema.extend({
  channelId: channelIdSchema,
  visibility: z.nativeEnum(UploadListVisibility).default('PUBLIC'),
});

export const updatePlaylistSchema = playlistFormSchema.extend({
  channelId: channelIdSchema,
  playlistId: playlistIdSchema,
  // Optional for compatibility with clients deployed before list visibility.
  visibility: z.nativeEnum(UploadListVisibility).optional(),
});

export const playlistQuerySchema = z.object({
  channelId: channelIdSchema,
  playlistId: playlistIdSchema,
});

export const deletePlaylistSchema = z.object({
  channelId: channelIdSchema,
  playlistId: playlistIdSchema,
});

export const playlistUploadCandidatesSchema = z.object({
  channelId: channelIdSchema,
  playlistId: playlistIdSchema,
  search: z.string().max(200).optional(),
});

export const addToPlaylistSchema = z.object({
  channelId: channelIdSchema,
  playlistId: playlistIdSchema,
  uploadId: uploadIdSchema,
});

export const removeFromPlaylistSchema = z.object({
  channelId: channelIdSchema,
  playlistId: playlistIdSchema,
  uploadId: uploadIdSchema,
});

export const reorderPlaylistSchema = z.object({
  channelId: channelIdSchema,
  playlistId: playlistIdSchema,
  uploadIds: z.array(uploadIdSchema).min(1),
});

export const searchChannelSeriesSchema = z.object({
  channelId: channelIdSchema,
  query: z.string().min(1, 'Search query is required'),
});

export const importMediaSchema = z.object({
  channelId: channelIdSchema,
  // NOTE: scheme restriction only. Full SSRF protection (blocking
  // loopback/private/link-local/metadata IPs after DNS resolution, redirect
  // revalidation) must be enforced in the import worker before fetching.
  url: z.url({ protocol: /^https?$/, message: 'Please enter a valid URL' }),
  title: z.string().min(1, 'Title is required'),
  description: z.string().optional(),
  license: z.nativeEnum(UploadLicense).default('STANDARD'),
  visibility: z.nativeEnum(UploadVisibility).default('PUBLIC'),
  publishedAt: z.date(),
  userCommentsEnabled: z.boolean().default(true),
  trimSilence: z.boolean().default(false),
});

// Where a batch import (CSV or feed) lands: a series created for it, or one the
// channel already has (appended after its current entries).
export const importSeriesSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('new'),
    title: z.string().trim().min(1, 'Series title is required').max(500),
  }),
  z.object({ mode: z.literal('existing'), seriesId: playlistIdSchema }),
]);

export const importFeedSchema = z.object({
  channelId: channelIdSchema,
  // Scheme restriction only; the import worker's safeFetch enforces the SSRF
  // policy on the feed and on every enclosure/artwork URL inside it.
  url: z.url({ protocol: /^https?$/, message: 'Please enter a valid URL' }),
  // Omitted → the feed's declared license, else the channel default.
  license: z.nativeEnum(UploadLicense).optional(),
  series: importSeriesSchema.optional(),
});
