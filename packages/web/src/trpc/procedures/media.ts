import {
  Annotation,
  ChannelSubscription,
  db,
  TranscriptParagraph,
  TranscriptParagraphTranslation,
  UploadList,
  UploadListEntry,
  UploadRecord,
  UploadUserComment,
  UploadUserCommentRating,
  UploadUserRating,
  UploadView,
  UploadViewSecond,
  UploadViewSource,
  PLAY_SECONDS,
} from '@letschurch/db';
import { MEDIA_INDEX, osSearch } from '@letschurch/opensearch';
import { getPublicUrlWithFilename } from '@letschurch/s3';
import { getLocation } from '@letschurch/s3/locations';
import { BACKGROUND_QUEUE, PRIORITY_USER } from '@letschurch/temporal/queues';
import { UPLOAD_ID_KEY } from '@letschurch/temporal/search-attributes';
import { notifyAboutComment } from '@letschurch/temporal/util/notification-store';
import { storedProbeHasAudio } from '@letschurch/temporal/util/zod';
import { getRequest } from '@tanstack/react-start/server';
import { TRPCError } from '@trpc/server';
import { and, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import { isbot } from 'isbot';
import rehypeExternalLinks from 'rehype-external-links';
import rehypeStringify from 'rehype-stringify';
import remarkLinkify from 'remark-linkify';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { z } from 'zod';

import { IncomingIdSchema, OutgoingIdSchema } from '@/schemas/common';
import { startBackground } from '@/temporal';
import { appAvatarXs2x } from '@/util/avatar-sizes';
import { canExposeListWithoutDirectLink } from '@/util/list-visibility-rules';
import logger from '@/util/logger';
import { canViewMediaById } from '@/util/media-visibility';
import { getMuxLivePlaybackUrl } from '@/util/mux';
import { wakeDelivery } from '@/util/notification-wake';
import { isPlay, secondsForPlay } from '@/util/plays';
import {
  clientBuckets,
  consumeTokenBucketWithFallback,
} from '@/util/rate-limit';
import { recordDownload } from '@/util/record-download';
import { getClientIpAddress } from '@/util/request-ip';
import { isSafeUrl } from '@/util/safe-url';
import {
  imageUrl,
  makeDownloadServiceUrl,
  transcodedFileUrl,
} from '@/util/server-env';
import { resolveThumbnailUrl } from '@/util/thumbnails';
import { classifyTraffic, visitOriginSchema } from '@/util/traffic-source';
import {
  captionTracksFor,
  translateParagraph,
} from '@/util/transcript-translation';
import { getViewerHash } from '@/util/viewer-hash';
import { ffprobeSchema } from '@/util/zod';

import { generateSuggestedQuestions } from '../media/suggested-questions';
import { participationProcedure, publicProcedure } from '../trpc';

const moduleLogger = logger.child({
  module: 'trpc/procedures/media',
});

// Per account: a burst of 10 comments, then one every 30 seconds, under a
// per-network ceiling ten times that (a church on one connection shares it).
// Each comment is a paid moderation screen, so this also bounds what one
// account, or a batch of accounts on one network, can spend, and keeps them
// from crowding upload screens out of Jev's limit.
const COMMENT_RATE_LIMIT = { capacity: 10, refillTokensPerSecond: 1 / 30 };
const COMMENT_RATE_LIMIT_SHARED_IP_MULTIPLIER = 10;

/**
 * Screen a new comment against the moderation policy, emailing the site
 * admin if it's flagged. A failure to start is logged, not thrown: the
 * comment is posted unscreened.
 */
async function startCommentModeration(commentId: string, mediaId: string) {
  try {
    await startBackground('moderateCommentWorkflow', {
      taskQueue: BACKGROUND_QUEUE,
      priority: { priorityKey: PRIORITY_USER },
      // Its own prefix: this run can wait hours on the Flex second opinion,
      // and mustn't block an admin's re-screen (makeModerateCommentWorkflowId).
      workflowId: `moderateComment:post:${commentId}`,
      staticSummary: 'Moderation screen (new comment)',
      args: [commentId, { notify: true }],
      typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: mediaId }],
    });
  } catch (err) {
    moduleLogger.warn(
      {
        context: {
          commentId,
          error: err instanceof Error ? err.message : String(err),
        },
      },
      'Could not start the comment moderation screen',
    );
  }
}

// Comment authors go out with a signed avatar URL, never the raw storage
// path/location (the client has no route that can resolve a bare path).
function commentAuthor(author: {
  id: string;
  username: string;
  fullName: string | null;
  avatarPath: string | null;
  avatarLocation: string | null;
}) {
  return {
    id: OutgoingIdSchema.parse(author.id),
    username: author.username,
    fullName: author.fullName,
    avatarUrl: imageUrl(author.avatarLocation, author.avatarPath, {
      resize: appAvatarXs2x,
    }),
  };
}

const TIMESTAMP_RE = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/g;

function timestampToSeconds(ts: string): number {
  const parts = ts.split(':').map(Number);
  return parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts[0] * 60 + parts[1];
}

type AnyNode = {
  type: string;
  value?: string;
  tagName?: string;
  children?: AnyNode[];
  properties?: Record<string, string>;
};

function walkTimestamps(node: AnyNode): void {
  if (!node.children) return;

  // Skip text nodes inside anchor tags
  if (node.tagName === 'a') return;

  const replacements: Array<{ index: number; nodes: AnyNode[] }> = [];

  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (child.type === 'text' && child.value) {
      const text = child.value;
      const nodes: AnyNode[] = [];
      let last = 0;

      TIMESTAMP_RE.lastIndex = 0;
      let m = TIMESTAMP_RE.exec(text);
      while (m !== null) {
        const seconds = timestampToSeconds(m[0]);
        if (m.index > last)
          nodes.push({ type: 'text', value: text.slice(last, m.index) });
        nodes.push({
          type: 'element',
          tagName: 'a',
          properties: {
            href: `#t=${seconds}`,
            'data-timestamp': String(seconds),
          },
          children: [{ type: 'text', value: m[0] }],
        });
        last = m.index + m[0].length;
        m = TIMESTAMP_RE.exec(text);
      }

      if (nodes.length > 0) {
        if (last < text.length)
          nodes.push({ type: 'text', value: text.slice(last) });
        replacements.push({ index: i, nodes });
      }
    } else {
      walkTimestamps(child);
    }
  }

  for (const { index, nodes } of replacements.reverse()) {
    node.children.splice(index, 1, ...nodes);
  }
}

function rehypeTimestamps() {
  return (tree: AnyNode) => walkTimestamps(tree);
}

// Markdown is rendered to HTML and injected with dangerouslySetInnerHTML on the
// public media page. remark-rehype drops raw HTML, but Markdown links are still
// turned into <a href>, and the default URL handling does not reject
// `javascript:`/`data:`/`vbscript:` schemes — so `[click](javascript:alert(1))`
// would render as an executable href. Strip unsafe url-bearing attributes here.
const URL_ATTRS = ['href', 'src'] as const;

function walkSafeUrls(node: AnyNode): void {
  if (node.properties) {
    for (const attr of URL_ATTRS) {
      const value = node.properties[attr];
      if (typeof value === 'string' && !isSafeUrl(value)) {
        delete node.properties[attr];
      }
    }
  }
  if (node.children) {
    for (const child of node.children) {
      walkSafeUrls(child);
    }
  }
}

function rehypeSafeUrls() {
  return (tree: AnyNode) => walkSafeUrls(tree);
}

const md = unified()
  .use(remarkLinkify)
  .use(remarkParse)
  .use(remarkRehype)
  .use(rehypeExternalLinks, {
    rel: ['nofollow', 'noopener', 'noreferrer'],
    target: '_blank',
  })
  .use(rehypeTimestamps)
  .use(rehypeSafeUrls)
  .use(rehypeStringify);

const getMediaByIdSchema = z.object({
  mediaId: IncomingIdSchema,
});

const getTranscriptSchema = z.object({
  mediaId: IncomingIdSchema,
  // ISO 639-1 language to show the transcript in. Omitted, or the language
  // the media was preached in, gives the original; another language gives
  // its machine translation where one exists, else the original.
  language: z
    .string()
    .regex(/^[a-z]{2,3}$/)
    .optional(),
});

const getRelatedMediaSchema = z.object({
  mediaId: IncomingIdSchema,
  limit: z.number().min(1).max(24).default(12),
});

export const mediaProcedures = {
  // Starter questions for the media-page "ask about this video" dropdown.
  // Generation is cached in Valkey (per upload), so it's fetched on page load
  // (pre-generated) and returns instantly thereafter without per-view cost.
  getSuggestedQuestions: publicProcedure
    .input(z.object({ mediaId: IncomingIdSchema }))
    .query(async ({ input, ctx }) => {
      // Gate on the same visibility rules as every other media read: without
      // this, an anonymous caller who knows a PRIVATE/unapproved/deleted upload
      // id could read its title/description/summary (echoed in the generated
      // questions) and drive a paid LLM generation for media they can't view.
      if (!(await canViewMediaById(input.mediaId, ctx))) {
        return [];
      }
      const media = await db.query.UploadRecord.findFirst({
        columns: { id: true, title: true, description: true, summary: true },
        where: (t, { eq: eqOp }) => eqOp(t.id, input.mediaId),
      });
      if (!media) return [];
      return generateSuggestedQuestions(
        media.id,
        media.title,
        media.description,
        media.summary,
      );
    }),

  getMediaById: publicProcedure
    .input(getMediaByIdSchema)
    .query(async ({ input, ctx }) => {
      moduleLogger.info(
        {
          context: {
            mediaId: input.mediaId,
          },
        },
        'Fetching media by ID',
      );

      const sessionUserId = ctx.session?.appUserId ?? null;

      const media = await db.query.UploadRecord.findFirst({
        columns: {
          id: true,
          title: true,
          description: true,
          createdAt: true,
          publishedAt: true,
          lengthSeconds: true,
          defaultThumbnailPath: true,
          overrideThumbnailPath: true,
          storageLocation: true,
          variants: true,
          transcodingFinishedAt: true,
          probe: true,
          userCommentsEnabled: true,
          downloadsEnabled: true,
          license: true,
          transcribingFinishedAt: true,
          transcriptLanguage: true,
          storyboardGeneratedAt: true,
          visibility: true,
          // Live broadcast fields. While `isLiveBroadcast` is set and the CDN
          // variants haven't landed yet, the player streams Mux's live HLS via
          // `muxPlaybackId`; afterwards it falls through to our CDN.
          isLiveBroadcast: true,
          muxPlaybackId: true,
          liveStartedAt: true,
          liveEndedAt: true,
          // LLM-generated display summary (Summary tab). Null until the
          // post-transcript summarize-upload activity has run for this upload.
          summary: true,
          // Per-section descriptions keyed to OUTLINE annotation IDs.
          // Joined to those annotations + their paragraph start time below
          // to produce the YouTube-style outline panel.
          sections: true,
        },
        with: {
          channel: {
            columns: {
              id: true,
              name: true,
              slug: true,
              avatarPath: true,
              avatarLocation: true,
              defaultThumbnailPath: true,
              defaultThumbnailLocation: true,
              visibility: true,
              approvedAt: true,
            },
          },
        },
        where: (t, { eq }) => eq(t.id, input.mediaId),
      });

      // Return null (rather than throwing) for anything the caller can't view
      // so the route loader renders an in-page "not found" instead of a 500.
      // UNLISTED media and media from UNLISTED channels stay viewable by direct
      // link — only PRIVATE/unapproved cases are gated here.
      if (!media) {
        return null;
      }

      // Check if channel is approved and not private
      if (media.channel.visibility === 'PRIVATE' || !media.channel.approvedAt) {
        moduleLogger.warn(
          {
            uploadId: input.mediaId,
            channelId: media.channel.id,
            context: {
              channelVisibility: media.channel.visibility,
              channelApproved: Boolean(media.channel.approvedAt),
            },
          },
          'Access denied to media from unapproved/private channel',
        );
        return null;
      }

      // Check if upload itself is private
      if (media.visibility === 'PRIVATE') {
        if (!sessionUserId) {
          return null;
        }
        if (!ctx.isSiteAdmin) {
          const membershipCheck = await db.query.ChannelMembership.findFirst({
            columns: { appUserId: true },
            where: (t, { and, eq }) =>
              and(
                eq(t.channelId, media.channel.id),
                eq(t.appUserId, sessionUserId),
              ),
          });
          if (!membershipCheck) {
            return null;
          }
        }
      }

      const {
        defaultThumbnailPath,
        overrideThumbnailPath,
        storageLocation,
        channel,
        variants,
        downloadsEnabled,
        transcribingFinishedAt,
        isLiveBroadcast,
        muxPlaybackId,
        ...mediaRest
      } = media;

      const thumbnailUrl = resolveThumbnailUrl({
        storageLocation,
        overrideThumbnailPath,
        defaultThumbnailPath,
        channelDefaultThumbnailPath: channel.defaultThumbnailPath,
        channelDefaultThumbnailLocation: channel.defaultThumbnailLocation,
        size: 'card',
      });

      const fullSizeThumbnailUrl = resolveThumbnailUrl({
        storageLocation,
        overrideThumbnailPath,
        defaultThumbnailPath,
        channelDefaultThumbnailPath: channel.defaultThumbnailPath,
        channelDefaultThumbnailLocation: channel.defaultThumbnailLocation,
        size: 'featured',
      });

      // Small JPEG for og:image / twitter:image (see getThumbnailResize).
      const ogImageUrl = resolveThumbnailUrl({
        storageLocation,
        overrideThumbnailPath,
        defaultThumbnailPath,
        channelDefaultThumbnailPath: channel.defaultThumbnailPath,
        channelDefaultThumbnailLocation: channel.defaultThumbnailLocation,
        size: 'og',
      });

      const posterThumbnailUrl = resolveThumbnailUrl({
        storageLocation,
        overrideThumbnailPath,
        defaultThumbnailPath,
        channelDefaultThumbnailPath: channel.defaultThumbnailPath,
        channelDefaultThumbnailLocation: channel.defaultThumbnailLocation,
        size: 'poster',
      });

      const channelAvatarUrl = imageUrl(
        channel.avatarLocation,
        channel.avatarPath,
        {
          resize: appAvatarXs2x,
        },
      );

      // Generate media source URLs based on available variants
      const hasVideo = variants.some((v) => v.startsWith('VIDEO'));
      const hasAudio = variants.includes('AUDIO');
      // A video with no audio track finishes processing without a transcript.
      // Without a usable probe, assume a finished transcription produced one.
      const hasTranscript =
        transcribingFinishedAt !== null &&
        storedProbeHasAudio(media.probe) !== false;

      // A live broadcast plays Mux's HLS until our CDN variants land (i.e. the
      // recording has been imported + transcoded). Once `variants` are
      // populated the record behaves like any other VOD and we serve our own
      // CDN — a seamless swap with no change to the player/URL contract.
      const servingMux = isLiveBroadcast && !hasVideo && Boolean(muxPlaybackId);
      // Only "actively live" (moving edge, no end recorded) gets the live
      // treatment — LIVE badge, hidden scrubber. Once the broadcast ends but
      // before our CDN is ready, Mux serves the finite recording, which is
      // normally seekable, so we let the player behave like VOD.
      const isActivelyLive =
        servingMux && Boolean(media.liveStartedAt) && !media.liveEndedAt;

      const mediaSource = servingMux
        ? getMuxLivePlaybackUrl(muxPlaybackId as string)
        : hasVideo
          ? transcodedFileUrl(
              storageLocation,
              `${media.id}/master.m3u8`,
              media.transcodingFinishedAt,
            )
          : null;

      const audioSource =
        !servingMux && hasAudio
          ? transcodedFileUrl(
              storageLocation,
              `${media.id}/AUDIO.m3u8`,
              media.transcodingFinishedAt,
            )
          : null;

      // Extract video dimensions from probe data
      let width: number | null = null;
      let height: number | null = null;

      if (media.probe) {
        const parseResult = ffprobeSchema.safeParse(media.probe);
        if (parseResult.success) {
          const videoStream = parseResult.data.streams.find(
            (s) => s.codec_type === 'video',
          );
          if (videoStream && videoStream.codec_type === 'video') {
            width = videoStream.width;
            height = videoStream.height;
          }
        }
      }

      // Generate peaks URLs
      const peaksJsonUrl = transcodedFileUrl(
        storageLocation,
        `${media.id}/peaks.json`,
        media.transcodingFinishedAt,
      );
      const peaksDatUrl = transcodedFileUrl(
        storageLocation,
        `${media.id}/peaks.dat`,
        media.transcodingFinishedAt,
      );

      const [
        subscription,
        savedMedia,
        membership,
        viewCountResult,
        subscriberCountResult,
        outlineRows,
      ] = await Promise.all([
        sessionUserId
          ? db.query.ChannelSubscription.findFirst({
              columns: { appUserId: true },
              where: (t, { and, eq }) =>
                and(
                  eq(t.appUserId, sessionUserId),
                  eq(t.channelId, channel.id),
                ),
            })
          : null,
        sessionUserId
          ? db.query.SavedMedia.findFirst({
              columns: { id: true },
              where: (t, { and, eq }) =>
                and(
                  eq(t.appUserId, sessionUserId),
                  eq(t.uploadRecordId, media.id),
                ),
            })
          : null,
        sessionUserId && !ctx.isSiteAdmin
          ? db.query.ChannelMembership.findFirst({
              columns: { isAdmin: true, canEdit: true },
              where: (t, { and, eq }) =>
                and(
                  eq(t.channelId, channel.id),
                  eq(t.appUserId, sessionUserId),
                ),
            })
          : null,
        db
          .select({ count: count() })
          .from(UploadView)
          .where(and(eq(UploadView.uploadRecordId, media.id), isPlay))
          .then((r) => r[0]),
        db
          .select({ count: count() })
          .from(ChannelSubscription)
          .where(eq(ChannelSubscription.channelId, channel.id))
          .then((r) => r[0]),
        // OUTLINE annotations + paragraph start times for this upload, used
        // alongside `media.sections` below to build the YouTube-style outline
        // panel. Empty array when annotate hasn't run yet — the panel just
        // doesn't render. Ordered by paragraph order so the LAG step further
        // down can derive each section's end timestamp from the next start.
        db
          .select({
            id: Annotation.id,
            paragraphId: Annotation.paragraphId,
            metadata: Annotation.metadata,
            start: TranscriptParagraph.start,
            order: TranscriptParagraph.order,
          })
          .from(Annotation)
          .innerJoin(
            TranscriptParagraph,
            eq(Annotation.paragraphId, TranscriptParagraph.id),
          )
          .where(
            and(
              eq(TranscriptParagraph.uploadRecordId, media.id),
              eq(Annotation.kind, 'OUTLINE'),
            ),
          )
          .orderBy(TranscriptParagraph.order),
      ]);

      const isFollowing = !!subscription;
      const isSaved = !!savedMedia;
      const canEdit =
        ctx.isSiteAdmin || !!(membership?.isAdmin || membership?.canEdit);
      const viewCount = viewCountResult?.count ?? 0;
      const subscriberCount = Number(subscriberCountResult?.count ?? 0);

      // Assemble the YouTube-style outline panel data: one entry per OUTLINE
      // annotation, matched to its per-section description from
      // `upload_record.sections` by annotation id. `endSeconds` is the next
      // section's start (or media length for the last); the UI uses it for
      // the timestamp range label. Sections without a matching description
      // (model hallucinated an id, or a re-annotate ran after summarize)
      // are surfaced anyway with a null description so the chapter list
      // stays correct.
      const sectionDescriptionById = new Map(
        (mediaRest.sections ?? []).map((s) => [s.id, s.description]),
      );
      // Machine translations of the transcript (non-English media only): the
      // languages offered, and each outline heading's translated title.
      const translationRows = await db
        .select({
          paragraphId: TranscriptParagraphTranslation.paragraphId,
          language: TranscriptParagraphTranslation.language,
          annotations: TranscriptParagraphTranslation.annotations,
        })
        .from(TranscriptParagraphTranslation)
        .innerJoin(
          TranscriptParagraph,
          eq(
            TranscriptParagraphTranslation.paragraphId,
            TranscriptParagraph.id,
          ),
        )
        .where(eq(TranscriptParagraph.uploadRecordId, media.id));
      const transcriptTranslations = [
        ...new Set(translationRows.map((t) => t.language)),
      ].toSorted();
      const translatedTitlesById = new Map<string, Record<string, string>>();
      for (const t of translationRows) {
        for (const a of t.annotations) {
          if (!a.title) continue;
          const titles = translatedTitlesById.get(a.annotationId) ?? {};
          titles[t.language] = a.title;
          translatedTitlesById.set(a.annotationId, titles);
        }
      }
      const outline = outlineRows.map((row, i) => {
        const next = outlineRows[i + 1];
        const endSeconds = next
          ? next.start
          : (mediaRest.lengthSeconds ?? row.start);
        const meta = row.metadata as { title?: unknown; level?: unknown };
        const title =
          typeof meta.title === 'string' ? meta.title : 'Untitled section';
        return {
          id: OutgoingIdSchema.parse(row.id),
          title,
          startSeconds: row.start,
          endSeconds,
          description: sectionDescriptionById.get(row.id) ?? null,
          // Title by language code, for the transcript's translations.
          translatedTitles: translatedTitlesById.get(row.id) ?? {},
        };
      });

      // Generate download URLs based on available variants
      type MediaDownloadKind =
        | 'VIDEO_4K'
        | 'VIDEO_1080P'
        | 'VIDEO_720P'
        | 'VIDEO_480P'
        | 'AUDIO'
        | 'TRANSCRIPT_VTT'
        | 'TRANSCRIPT_TXT'
        | 'TRANSCRIPT_JSON';

      const downloadUrls: Array<{
        kind: MediaDownloadKind;
        label: string;
        url: string;
      }> = [];

      if (downloadsEnabled) {
        const baseFilename = mediaRest.title ?? `media_${media.id}`;
        const downloadPromises: Array<Promise<void>> = [];

        // Signed download service URLs (HLS transcoded to MP4/m4a on the fly)
        type VideoEntry = {
          kind: MediaDownloadKind;
          label: string;
          variant: string;
          ext: string;
          quality: string;
        };

        const allVideoResolutionEntries: Array<VideoEntry> = [
          {
            kind: 'VIDEO_4K',
            label: '4k Video',
            variant: 'VIDEO_4K',
            ext: 'mp4',
            quality: '4k',
          },
          {
            kind: 'VIDEO_1080P',
            label: '1080p Video',
            variant: 'VIDEO_1080P',
            ext: 'mp4',
            quality: '1080p',
          },
          {
            kind: 'VIDEO_720P',
            label: '720p Video',
            variant: 'VIDEO_720P',
            ext: 'mp4',
            quality: '720p',
          },
          {
            kind: 'VIDEO_480P',
            label: '480p Video',
            variant: 'VIDEO_480P',
            ext: 'mp4',
            quality: '480p',
          },
        ];

        // Only offer 4K/1080p for download; if neither is available, fall back to the highest available resolution
        const availableVideoResolutionEntries =
          allVideoResolutionEntries.filter((e) =>
            variants.includes(e.variant as (typeof variants)[number]),
          );
        const highQualityVideoEntries = availableVideoResolutionEntries.filter(
          (e) => e.kind === 'VIDEO_4K' || e.kind === 'VIDEO_1080P',
        );
        const filteredVideoResolutionEntries =
          highQualityVideoEntries.length > 0
            ? highQualityVideoEntries
            : availableVideoResolutionEntries.slice(0, 1);

        const videoEntries: Array<VideoEntry> = [
          ...filteredVideoResolutionEntries,
          {
            kind: 'AUDIO',
            label: 'Audio',
            variant: 'AUDIO',
            ext: 'm4a',
            quality: '',
          },
        ];

        for (const entry of videoEntries) {
          if (!variants.includes(entry.variant as (typeof variants)[number])) {
            continue;
          }
          const filename = entry.quality
            ? `${baseFilename} ${entry.quality}.${entry.ext}`
            : `${baseFilename}.${entry.ext}`;
          downloadUrls.push({
            kind: entry.kind,
            label: entry.label,
            url: await makeDownloadServiceUrl(
              media.id,
              storageLocation,
              entry.variant,
              filename,
              entry.kind !== 'AUDIO' && variants.includes('AUDIO'),
              media.transcodingFinishedAt,
            ),
          });
        }

        // Add transcript downloads only if there is a transcript
        if (hasTranscript) {
          downloadPromises.push(
            getPublicUrlWithFilename(
              getLocation(storageLocation).public,
              `${media.id}/transcript.vtt`,
              `${baseFilename} transcript.vtt`,
            ).then((url) => {
              downloadUrls.push({
                kind: 'TRANSCRIPT_VTT',
                label: 'Transcript (vtt)',
                url,
              });
            }),
            getPublicUrlWithFilename(
              getLocation(storageLocation).public,
              `${media.id}/transcript.txt`,
              `${baseFilename} transcript.txt`,
            ).then((url) => {
              downloadUrls.push({
                kind: 'TRANSCRIPT_TXT',
                label: 'Transcript (txt)',
                url,
              });
            }),
          );
        }

        // Wait for all signed URLs to be generated
        await Promise.all(downloadPromises);

        // Built on request from transcript_paragraph rows rather than an S3
        // artifact; listed after the static transcripts so it doesn't race
        // them in the menu order.
        if (hasTranscript) {
          downloadUrls.push({
            kind: 'TRANSCRIPT_JSON',
            label: 'Transcript (json)',
            url: `/media/${OutgoingIdSchema.parse(media.id)}/transcript.json`,
          });
        }
      }

      // Compile markdown description to HTML if present
      const descriptionHtml = mediaRest.description
        ? String(await md.process(mediaRest.description))
        : null;

      // Look up the upload's series (if any)
      const [seriesRow] = await db
        .select({
          id: UploadList.id,
          title: UploadList.title,
          visibility: UploadList.visibility,
        })
        .from(UploadListEntry)
        .innerJoin(UploadList, eq(UploadListEntry.uploadListId, UploadList.id))
        .where(
          and(
            eq(UploadListEntry.uploadRecordId, input.mediaId),
            eq(UploadList.type, 'SERIES'),
          ),
        )
        .limit(1);

      // An UNLISTED series has its own direct-link capability. Possessing one
      // media URL must not disclose that series id or grant access to its other
      // uploads. Links rendered from a series carry an explicit ?list= value,
      // which preserves collection context without weakening this boundary.
      const series =
        seriesRow && canExposeListWithoutDirectLink(seriesRow.visibility)
          ? { id: OutgoingIdSchema.parse(seriesRow.id), title: seriesRow.title }
          : null;

      const { sections: _sections, ...mediaRestNoSections } = mediaRest;

      return {
        ...mediaRestNoSections,
        descriptionHtml,
        id: OutgoingIdSchema.parse(mediaRest.id),
        thumbnailUrl,
        fullSizeThumbnailUrl,
        posterThumbnailUrl,
        ogImageUrl,
        mediaSource,
        audioSource,
        // `isLiveBroadcast` marks the record as a broadcast. `servingMux` is
        // true whenever we're still playing Mux (live or the post-stream
        // recording, before our CDN is ready). `isLive` is true only while
        // actively broadcasting (moving edge).
        isLiveBroadcast,
        servingMux,
        isLive: isActivelyLive,
        peaksJsonUrl,
        peaksDatUrl,
        // Timeline preview frames, served same-origin (see the
        // /media/$mediaId/storyboard.vtt route) so the player's text track
        // loads without CORS. Only once the storyboard exists, and never for
        // Mux playback, whose timeline isn't ours.
        storyboardUrl:
          media.storyboardGeneratedAt && hasVideo && !servingMux
            ? `/media/${OutgoingIdSchema.parse(media.id)}/storyboard.vtt`
            : null,
        // Subtitles from the stored transcript (see the
        // /media/$mediaId/captions.vtt route): as spoken, then each machine
        // translation. Video only; Mux live playback has no transcript yet.
        captionTracks:
          hasTranscript && hasVideo && !servingMux
            ? captionTracksFor(
                OutgoingIdSchema.parse(media.id),
                media.transcriptLanguage,
                transcriptTranslations,
              )
            : [],
        width,
        height,
        downloadsEnabled,
        downloadUrls,
        isSaved,
        canEdit,
        viewCount,
        transcribingFinishedAt,
        hasTranscript,
        // Language the transcript was transcribed in (ISO 639-1), and the
        // languages it has machine translations into.
        transcriptLanguage: media.transcriptLanguage,
        transcriptTranslations,
        series,
        outline,
        channel: {
          id: OutgoingIdSchema.parse(channel.id),
          name: channel.name,
          slug: channel.slug,
          avatarUrl: channelAvatarUrl,
          subscriberCount,
          isFollowing,
        },
      };
    }),

  getMediaSources: publicProcedure
    .input(z.object({ mediaId: IncomingIdSchema }))
    .query(async ({ input, ctx }) => {
      const sessionUserId = ctx.session?.appUserId ?? null;

      const media = await db.query.UploadRecord.findFirst({
        columns: {
          id: true,
          variants: true,
          transcodingFinishedAt: true,
          probe: true,
          visibility: true,
          storageLocation: true,
        },
        with: {
          channel: {
            columns: { id: true, visibility: true, approvedAt: true },
          },
        },
        where: (t, { eq }) => eq(t.id, input.mediaId),
      });

      if (!media) return null;

      if (media.channel.visibility === 'PRIVATE' || !media.channel.approvedAt) {
        return null;
      }

      if (media.visibility === 'PRIVATE') {
        if (!sessionUserId) return null;
        if (!ctx.isSiteAdmin) {
          const membershipCheck = await db.query.ChannelMembership.findFirst({
            columns: { appUserId: true },
            where: (t, { and, eq }) =>
              and(
                eq(t.channelId, media.channel.id),
                eq(t.appUserId, sessionUserId),
              ),
          });
          if (!membershipCheck) return null;
        }
      }

      const hasVideo = media.variants.some((v) => v.startsWith('VIDEO'));
      const hasAudio = media.variants.includes('AUDIO');

      if (!hasVideo && !hasAudio) return null;

      const mediaSource = hasVideo
        ? transcodedFileUrl(
            media.storageLocation,
            `${media.id}/master.m3u8`,
            media.transcodingFinishedAt,
          )
        : null;
      const audioSource = hasAudio
        ? transcodedFileUrl(
            media.storageLocation,
            `${media.id}/AUDIO.m3u8`,
            media.transcodingFinishedAt,
          )
        : null;

      let videoWidth = 1280;
      let videoHeight = 720;

      if (media.probe) {
        const parseResult = ffprobeSchema.safeParse(media.probe);
        if (parseResult.success) {
          const videoStream = parseResult.data.streams.find(
            (s) => s.codec_type === 'video',
          );
          if (videoStream && videoStream.codec_type === 'video') {
            videoWidth = videoStream.width;
            videoHeight = videoStream.height;
          }
        }
      }

      return { mediaSource, audioSource, videoWidth, videoHeight };
    }),

  createUploadView: publicProcedure
    .input(
      z.object({
        uploadRecordId: IncomingIdSchema,
        source: z
          .enum(UploadViewSource.enumValues)
          .optional()
          .default('WEBSITE'),
        origin: visitOriginSchema.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { uploadRecordId, source, origin } = input;

      moduleLogger.info(
        {
          context: {
            userId: ctx.session?.appUserId,
          },
        },
        'Creating upload view',
      );

      // Only record views for media the caller can actually view. Otherwise an
      // arbitrary upload id could be planted into the caller's history/progress
      // (and later read back through library/home endpoints).
      if (!(await canViewMediaById(uploadRecordId, ctx))) {
        return null;
      }

      const viewHash = await getViewerHash(
        getRequest().headers,
        ctx.session?.appUserId,
      );
      if (viewHash === null) {
        moduleLogger.warn('Missing tracking salt or user agent');
        return null;
      }

      // Playback reports do know an embed, though not the site it's on, which
      // only the embed itself can add.
      const unknownOrigin = sql`(${UploadView.trafficSource} IS NULL OR (${UploadView.trafficSource} = 'EMBED' AND ${UploadView.referrerHost} IS NULL AND excluded.traffic_source = 'EMBED'))`;
      const [view] = await db
        .insert(UploadView)
        .values({
          uploadRecordId,
          viewHash,
          appUserId: ctx.session?.appUserId ?? null,
          source,
          ...classifyTraffic(source, origin),
          startSecond: origin?.startSecond ?? null,
        })
        .onConflictDoUpdate({
          target: [UploadView.uploadRecordId, UploadView.viewHash],
          // Where they came from stays as it was on their first visit that day,
          // unless the row is from a playback report, which doesn't say: a view
          // that ran on past midnight, or a report that got here first.
          set: {
            count: sql`${UploadView.count} + 1`,
            trafficSource: sql`CASE WHEN ${unknownOrigin} THEN excluded.traffic_source ELSE ${UploadView.trafficSource} END`,
            referrerHost: sql`CASE WHEN ${unknownOrigin} THEN excluded.referrer_host ELSE ${UploadView.referrerHost} END`,
            startSecond: sql`CASE WHEN ${unknownOrigin} THEN excluded.start_second ELSE ${UploadView.startSecond} END`,
          },
        })
        .returning({
          uploadRecordId: UploadView.uploadRecordId,
          viewHash: UploadView.viewHash,
        });

      moduleLogger.info(
        {
          uploadRecordId: view?.uploadRecordId,
          context: {
            viewHash: view?.viewHash.toString(),
          },
        },
        'Upload view created',
      );

      return {
        uploadRecordId: OutgoingIdSchema.parse(view?.uploadRecordId),
        viewHash: view?.viewHash.toString(),
      };
    }),

  recordViewSeconds: publicProcedure
    .input(
      z.object({
        uploadRecordId: IncomingIdSchema,
        // Still accepted from pages loaded before it was dropped, but IGNORED: the
        // dedup hash is derived server-side below, never trusted from the client.
        viewHash: z.string().optional(),
        ranges: z
          .array(
            z.object({
              start: z.number().finite().nonnegative(),
              end: z.number().finite().nonnegative(),
            }),
          )
          // Bound the request so a caller can't submit a huge range set and
          // force unbounded second-by-second expansion + row inserts.
          .max(1000),
        // Watched of a live broadcast since the last report.
        liveSeconds: z.number().int().nonnegative().max(86_400).default(0),
        source: z.enum(UploadViewSource.enumValues).default('WEBSITE'),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { uploadRecordId, ranges, source } = input;
      const { headers } = getRequest();

      // Some crawlers run the player. They don't count as viewers.
      if (isbot(headers.get('user-agent'))) {
        return { success: false, secondsRecorded: 0 };
      }

      moduleLogger.info(
        {
          context: {
            rangeCount: ranges.length,
          },
        },
        'Recording view seconds',
      );

      // Don't seed view/progress rows for media the caller can't view.
      if (!(await canViewMediaById(uploadRecordId, ctx))) {
        return { success: false, secondsRecorded: 0 };
      }

      const upload = await db.query.UploadRecord.findFirst({
        columns: {
          lengthSeconds: true,
          isLiveBroadcast: true,
          muxPlaybackId: true,
          variants: true,
        },
        where: (t, { eq }) => eq(t.id, uploadRecordId),
      });
      if (!upload) return { success: false, secondsRecorded: 0 };
      const { lengthSeconds } = upload;
      // As in getMediaById: until a broadcast is imported, also once it's over,
      // people play the live stream, whose positions aren't the recording's.
      const servingMux =
        upload.isLiveBroadcast &&
        Boolean(upload.muxPlaybackId) &&
        !upload.variants.some((v) => v.startsWith('VIDEO'));

      // Derive the view hash server-side from the authenticated principal (or
      // ip+user-agent) and the current daily salt. NEVER trust a client-supplied
      // viewHash: that would let a caller forge arbitrary dedup keys to inflate
      // the public view count and amplify UploadViewSecond inserts. This mirrors
      // createUploadView exactly, so the derived hash matches the parent
      // UploadView row for the same viewer/day.
      const viewHashBigInt = await getViewerHash(
        headers,
        ctx.session?.appUserId,
      );
      if (viewHashBigInt === null) {
        return { success: false, secondsRecorded: 0 };
      }

      // Cap the total number of expanded seconds so a few very large ranges
      // can't allocate an unbounded Set / insert batch (24h of seconds is far
      // beyond any real media length).
      const MAX_SECONDS = 86_400;
      // Nobody played past the end. Always bounded: adding one to a huge number
      // doesn't change it, so the loop below would never finish.
      const lastSecond =
        lengthSeconds && !servingMux
          ? Math.min(Math.floor(lengthSeconds), MAX_SECONDS)
          : MAX_SECONDS;

      // Convert ranges to individual seconds
      const seconds = new Set<number>();
      for (const range of ranges) {
        if (range.end < range.start) {
          continue;
        }
        const startSecond = Math.floor(range.start);
        const endSecond = Math.min(Math.floor(range.end), lastSecond);
        for (let second = startSecond; second <= endSecond; second++) {
          seconds.add(second);
          if (seconds.size >= MAX_SECONDS) {
            break;
          }
        }
        if (seconds.size >= MAX_SECONDS) {
          break;
        }
      }

      let liveSeconds = upload.isLiveBroadcast ? input.liveSeconds : 0;
      if (servingMux) {
        liveSeconds += seconds.size;
        seconds.clear();
      }

      // Create records for each second
      const creates = Array.from(seconds).map((second) => ({
        uploadRecordId,
        viewHash: viewHashBigInt,
        second,
      }));

      // Ensure the parent UploadView exists and create child records in a transaction
      await db.transaction(async (tx) => {
        await tx
          .insert(UploadView)
          .values({
            uploadRecordId,
            viewHash: viewHashBigInt,
            appUserId: ctx.session?.appUserId ?? null,
            source,
            // A view that runs on past midnight starts here, without the page
            // saying where it came from.
            trafficSource: source === 'EMBED' ? 'EMBED' : null,
          })
          .onConflictDoNothing();

        if (creates.length > 0 || liveSeconds > 0) {
          const thisView = and(
            eq(UploadView.uploadRecordId, uploadRecordId),
            eq(UploadView.viewHash, viewHashBigInt),
          );
          // One report per view at a time, so that the count below sees every
          // second recorded so far.
          const [view] = await tx
            .select({ createdAt: UploadView.createdAt })
            .from(UploadView)
            .where(thisView)
            .for('no key update');
          const inserted =
            creates.length > 0
              ? await tx
                  .insert(UploadViewSecond)
                  .values(creates)
                  .onConflictDoNothing()
              : null;
          // Nothing new while replaying a part already played.
          if (view && (inserted?.rowCount || liveSeconds > 0)) {
            const playedSeconds = await tx.$count(
              UploadViewSecond,
              and(
                eq(UploadViewSecond.uploadRecordId, uploadRecordId),
                eq(UploadViewSecond.viewHash, viewHashBigInt),
              ),
            );
            // Watching live can't take longer than has passed, give or take the
            // minute that can go by before the view is recorded.
            const elapsed = Math.ceil(
              (Date.now() - view.createdAt.getTime()) / 1000 + 60,
            );
            const live = sql`least(${UploadView.liveSeconds} + ${liveSeconds}::int, ${elapsed}::int)`;
            await tx
              .update(UploadView)
              .set({
                playedSeconds,
                liveSeconds: live,
                isPlay: sql`${UploadView.isPlay} OR ${playedSeconds}::int >= ${secondsForPlay(lengthSeconds)}::int OR ${live} >= ${PLAY_SECONDS}::int`,
              })
              .where(thisView);
          }
        }
      });

      moduleLogger.info(
        {
          context: {
            secondsRecorded: seconds.size,
          },
        },
        'View seconds recorded',
      );

      return { success: true, secondsRecorded: seconds.size };
    }),

  // Downloads go straight to the download service, so the page reports them.
  recordDownload: publicProcedure
    .input(
      z.object({
        uploadRecordId: IncomingIdSchema,
        kind: z.enum(['AUDIO', 'VIDEO']),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (!(await canViewMediaById(input.uploadRecordId, ctx))) return null;
      await recordDownload(
        getRequest().headers,
        ctx.session?.appUserId,
        input.uploadRecordId,
        input.kind,
      );
      return null;
    }),

  // Paragraph transcript with per-word timings. Returns null when no rows
  // exist yet (transcription still in progress).
  getTranscriptParagraphs: publicProcedure
    .input(getTranscriptSchema)
    .query(async ({ input, ctx }) => {
      // The shared check, so a soft-deleted upload or channel hides its
      // transcript (and translations) like the rest of the media.
      if (!(await canViewMediaById(input.mediaId, ctx))) return null;

      const paragraphRows = await db.query.TranscriptParagraph.findMany({
        columns: {
          id: true,
          order: true,
          start: true,
          end: true,
          speaker: true,
          text: true,
          words: true,
        },
        where: (t, { eq }) => eq(t.uploadRecordId, input.mediaId),
        orderBy: (t, { asc }) => asc(t.order),
      });

      if (paragraphRows.length === 0) return null;

      // No Drizzle `relations()` is defined for TranscriptParagraph ↔
      // Annotation; a second findMany + JS group-by avoids introducing
      // relations just for this read path. One DB query, indexed by
      // `annotation_paragraph_kind_idx`.
      const annotationRows = await db.query.Annotation.findMany({
        columns: {
          id: true,
          paragraphId: true,
          kind: true,
          startWord: true,
          endWord: true,
          metadata: true,
        },
        where: (t, { inArray: inA }) =>
          inA(
            t.paragraphId,
            paragraphRows.map((p) => p.id),
          ),
      });
      // `{ [key: string]: {} }` (vs `Record<string, unknown>`): tRPC's
      // queryOptions inference normalizes `unknown` to `{}` (non-null
      // object) when computing the queryFn's data type, so the loader
      // and component see the narrowed form. Matching it here keeps the
      // procedure's return assignable to TanStack's loader-return slot
      // — without it, the `ensureQueryData(...)` result type drifts
      // from the declared loader-data type and the route fails to
      // typecheck with "two different types with this name exist".
      type AnnotationOut = {
        kind: (typeof annotationRows)[number]['kind'];
        startWord: number | null;
        endWord: number | null;
        // oxlint-disable-next-line typescript/no-empty-object-type -- see comment above — TanStack/tRPC inference uses `{}` for the JSON-safe metadata shape; matching here keeps the loader contract aligned.
        metadata: { [key: string]: {} };
      };
      const translations = input.language
        ? await db.query.TranscriptParagraphTranslation.findMany({
            columns: {
              paragraphId: true,
              text: true,
              words: true,
              annotations: true,
            },
            where: (t, { and, eq, inArray: inA }) =>
              and(
                inA(
                  t.paragraphId,
                  paragraphRows.map((p) => p.id),
                ),
                eq(t.language, input.language as string),
              ),
          })
        : [];
      const translationByParagraphId = new Map(
        translations.map((t) => [t.paragraphId, t]),
      );
      const rawAnnotationsByParagraphId = new Map<
        string,
        Array<(typeof annotationRows)[number]>
      >();
      for (const a of annotationRows) {
        const list = rawAnnotationsByParagraphId.get(a.paragraphId) ?? [];
        list.push(a);
        rawAnnotationsByParagraphId.set(a.paragraphId, list);
      }
      const annotationsByParagraphId = new Map<string, Array<AnnotationOut>>();
      for (const p of paragraphRows) {
        const shown = translateParagraph(
          p,
          rawAnnotationsByParagraphId.get(p.id) ?? [],
          translationByParagraphId.get(p.id),
        );
        p.text = shown.text;
        p.words = shown.words;
        annotationsByParagraphId.set(
          p.id,
          shown.annotations.map((a) => ({
            kind: a.kind,
            startWord: a.startWord,
            endWord: a.endWord,
            // oxlint-disable-next-line typescript/no-empty-object-type -- see AnnotationOut type comment.
            metadata: a.metadata as { [key: string]: {} },
          })),
        );
      }
      // Stable order: nulls first (OUTLINE), then ascending by startWord.
      // Gives the renderer a deterministic span iteration that mirrors
      // reading order.
      for (const list of annotationsByParagraphId.values()) {
        list.sort((a, b) => {
          const aw = a.startWord ?? -1;
          const bw = b.startWord ?? -1;
          return aw - bw;
        });
      }

      // Resolve each paragraph's NAMED speaker: per-paragraph override label ??
      // diarization label → speaker_attribution → Speaker.name. Lets the
      // transcript surface a real name + a "more from this speaker" link; null
      // when the voice isn't attributed to a (non-deleted) named speaker.
      const paragraphIds = paragraphRows.map((p) => p.id);
      const [overrideRows, attributionRows] = await Promise.all([
        db.query.SpeakerParagraphLabel.findMany({
          columns: { paragraphId: true, label: true },
          where: (t, { inArray: inA }) => inA(t.paragraphId, paragraphIds),
        }),
        db.query.SpeakerAttribution.findMany({
          columns: { speakerLabel: true },
          where: (t, { eq }) => eq(t.uploadRecordId, input.mediaId),
          with: { speaker: { columns: { name: true, deletedAt: true } } },
        }),
      ]);
      const overrideByParagraph = new Map(
        overrideRows.map((o) => [o.paragraphId, o.label]),
      );
      const nameByLabel = new Map<string, string>();
      for (const a of attributionRows) {
        if (a.speaker && a.speaker.deletedAt === null) {
          nameByLabel.set(a.speakerLabel, a.speaker.name);
        }
      }

      return paragraphRows.map(({ id, ...rest }) => {
        const effectiveLabel = overrideByParagraph.get(id) ?? rest.speaker;
        const speakerName = effectiveLabel
          ? (nameByLabel.get(effectiveLabel) ?? null)
          : null;
        return {
          ...rest,
          speakerName,
          annotations: annotationsByParagraphId.get(id) ?? [],
        };
      });
    }),

  rateMedia: participationProcedure
    .input(
      z.object({
        mediaId: IncomingIdSchema,
        rating: z.enum(['LIKE', 'DISLIKE']),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { mediaId, rating } = input;
      const userId = ctx.session.appUserId;

      moduleLogger.info('Rating media');

      // Don't allow rating media the caller can't view (private/unapproved/
      // deleted), which would otherwise let anyone manipulate engagement on
      // media they have no access to.
      if (!(await canViewMediaById(mediaId, ctx))) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Media not found' });
      }

      type RatingValue = 'LIKE' | 'DISLIKE' | null;

      return db.transaction(async (tx) => {
        // Serialize rating changes for this upload. The row lock also makes the
        // rating mutation and invalidation version advance one atomic state
        // transition relative to the score worker's compare-and-clear update.
        const [upload] = await tx
          .select({ id: UploadRecord.id })
          .from(UploadRecord)
          .where(eq(UploadRecord.id, mediaId))
          .for('update');

        if (!upload) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Media not found',
          });
        }

        const existingRating = await tx.query.UploadUserRating.findFirst({
          where: (t, { and, eq }) =>
            and(eq(t.appUserId, userId), eq(t.uploadRecordId, mediaId)),
        });

        let result: {
          userRating: RatingValue;
          previousRating: RatingValue;
        };

        if (existingRating) {
          if (existingRating.rating === rating) {
            await tx
              .delete(UploadUserRating)
              .where(
                and(
                  eq(UploadUserRating.appUserId, userId),
                  eq(UploadUserRating.uploadRecordId, mediaId),
                ),
              );

            moduleLogger.info('Rating removed');
            result = { userRating: null, previousRating: rating };
          } else {
            await tx
              .update(UploadUserRating)
              .set({ rating })
              .where(
                and(
                  eq(UploadUserRating.appUserId, userId),
                  eq(UploadUserRating.uploadRecordId, mediaId),
                ),
              );

            moduleLogger.info(
              {
                context: {
                  previousRating: existingRating.rating,
                },
              },
              'Rating updated',
            );

            result = {
              userRating: rating,
              previousRating: existingRating.rating,
            };
          }
        } else {
          await tx.insert(UploadUserRating).values({
            appUserId: userId,
            uploadRecordId: mediaId,
            rating,
          });

          moduleLogger.info('New rating created');
          result = { userRating: rating, previousRating: null };
        }

        await tx
          .update(UploadRecord)
          .set({
            scoreStaleAt: new Date(),
            scoreInvalidationVersion: sql`${UploadRecord.scoreInvalidationVersion} + 1`,
          })
          .where(eq(UploadRecord.id, mediaId));

        return result;
      });
    }),

  getMediaRating: publicProcedure
    .input(z.object({ mediaId: IncomingIdSchema }))
    .query(async ({ input, ctx }) => {
      moduleLogger.info(
        {
          context: {
            mediaId: input.mediaId,
            userId: ctx.session?.appUserId,
          },
        },
        'Fetching media rating',
      );

      const sessionUserId = ctx.session?.appUserId;

      // Don't expose engagement counts for media the caller can't view.
      if (!(await canViewMediaById(input.mediaId, ctx))) {
        return { likes: 0, dislikes: 0, userRating: null };
      }

      // Get counts of likes and dislikes
      const [likesResult, dislikesResult, userRating] = await Promise.all([
        db
          .select({ count: count() })
          .from(UploadUserRating)
          .where(
            and(
              eq(UploadUserRating.uploadRecordId, input.mediaId),
              eq(UploadUserRating.rating, 'LIKE'),
            ),
          )
          .then((r) => r[0]?.count),
        db
          .select({ count: count() })
          .from(UploadUserRating)
          .where(
            and(
              eq(UploadUserRating.uploadRecordId, input.mediaId),
              eq(UploadUserRating.rating, 'DISLIKE'),
            ),
          )
          .then((r) => r[0]?.count),
        sessionUserId
          ? db.query.UploadUserRating.findFirst({
              columns: { rating: true },
              where: (t, { and, eq }) =>
                and(
                  eq(t.appUserId, sessionUserId),
                  eq(t.uploadRecordId, input.mediaId),
                ),
            })
          : null,
      ]);

      return {
        likes: likesResult ?? 0,
        dislikes: dislikesResult ?? 0,
        userRating: userRating?.rating ?? null,
      };
    }),

  getComments: publicProcedure
    .input(z.object({ mediaId: IncomingIdSchema }))
    .query(async ({ input, ctx }) => {
      moduleLogger.info(
        {
          context: {
            mediaId: input.mediaId,
          },
        },
        'Fetching comments',
      );

      const sessionUserId = ctx.session?.appUserId ?? null;
      const media = await db.query.UploadRecord.findFirst({
        columns: { id: true, visibility: true },
        with: {
          channel: {
            columns: { id: true, visibility: true, approvedAt: true },
          },
        },
        where: (t, { eq }) => eq(t.id, input.mediaId),
      });

      if (!media) return [];

      if (media.channel.visibility === 'PRIVATE' || !media.channel.approvedAt) {
        return [];
      }

      if (media.visibility === 'PRIVATE') {
        if (!sessionUserId) return [];
        if (!ctx.isSiteAdmin) {
          const membershipCheck = await db.query.ChannelMembership.findFirst({
            columns: { appUserId: true },
            where: (t, { and, eq }) =>
              and(
                eq(t.channelId, media.channel.id),
                eq(t.appUserId, sessionUserId),
              ),
          });
          if (!membershipCheck) return [];
        }
      }

      const comments = await db.query.UploadUserComment.findMany({
        columns: {
          id: true,
          text: true,
          createdAt: true,
          score: true,
        },
        with: {
          author: {
            columns: {
              id: true,
              username: true,
              fullName: true,
              avatarPath: true,
              avatarLocation: true,
            },
          },
          userRatings: {
            columns: { rating: true, appUserId: true },
          },
        },
        where: (t, { and, eq, isNull }) =>
          and(
            eq(t.uploadRecordId, input.mediaId),
            isNull(t.replyingToId), // Only top-level comments
            isNull(t.hiddenAt), // Removed by moderation
          ),
        orderBy: (t, { desc }) => [desc(t.score)],
      });

      const commentIds = comments.map((c) => c.id);
      const replyCountRows =
        commentIds.length > 0
          ? await db
              .select({
                replyingToId: UploadUserComment.replyingToId,
                cnt: count(),
              })
              .from(UploadUserComment)
              .where(
                and(
                  inArray(UploadUserComment.replyingToId, commentIds),
                  isNull(UploadUserComment.hiddenAt),
                ),
              )
              .groupBy(UploadUserComment.replyingToId)
          : [];
      const replyCountMap = new Map(
        replyCountRows.map((r) => [r.replyingToId, Number(r.cnt)]),
      );

      return comments.map((comment) => {
        const likeCount = comment.userRatings.filter(
          (r) => r.rating === 'LIKE',
        ).length;
        const replyCount = replyCountMap.get(comment.id) ?? 0;
        const userRating = ctx.session
          ? (comment.userRatings.find(
              (r) => r.appUserId === ctx.session?.appUserId,
            )?.rating ?? null)
          : null;

        return {
          id: OutgoingIdSchema.parse(comment.id),
          text: comment.text,
          createdAt: comment.createdAt,
          score: comment.score,
          author: commentAuthor(comment.author),
          userRating,
          likeCount,
          replyCount,
        };
      });
    }),

  getReplies: publicProcedure
    .input(z.object({ commentId: IncomingIdSchema }))
    .query(async ({ input, ctx }) => {
      moduleLogger.info(
        {
          context: {
            commentId: input.commentId,
          },
        },
        'Fetching replies',
      );

      const sessionUserId = ctx.session?.appUserId ?? null;
      const parentComment = await db.query.UploadUserComment.findFirst({
        columns: { id: true },
        with: {
          upload: {
            columns: { visibility: true },
            with: {
              channel: {
                columns: { id: true, visibility: true, approvedAt: true },
              },
            },
          },
        },
        // A thread under a comment moderation removed is gone with it.
        where: (t, { and, eq, isNull }) =>
          and(eq(t.id, input.commentId), isNull(t.hiddenAt)),
      });

      if (!parentComment) return [];

      const { upload } = parentComment;

      if (
        upload.channel.visibility === 'PRIVATE' ||
        !upload.channel.approvedAt
      ) {
        return [];
      }

      if (upload.visibility === 'PRIVATE') {
        if (!sessionUserId) return [];
        if (!ctx.isSiteAdmin) {
          const membershipCheck = await db.query.ChannelMembership.findFirst({
            columns: { appUserId: true },
            where: (t, { and, eq }) =>
              and(
                eq(t.channelId, upload.channel.id),
                eq(t.appUserId, sessionUserId),
              ),
          });
          if (!membershipCheck) return [];
        }
      }

      const replies = await db.query.UploadUserComment.findMany({
        columns: {
          id: true,
          text: true,
          createdAt: true,
          score: true,
        },
        with: {
          author: {
            columns: {
              id: true,
              username: true,
              fullName: true,
              avatarPath: true,
              avatarLocation: true,
            },
          },
          userRatings: {
            columns: { rating: true, appUserId: true },
          },
        },
        where: (t, { and, eq, isNull }) =>
          and(eq(t.replyingToId, input.commentId), isNull(t.hiddenAt)),
        orderBy: (t, { asc }) => [asc(t.createdAt)],
      });

      return replies.map((reply) => {
        const likeCount = reply.userRatings.filter(
          (r) => r.rating === 'LIKE',
        ).length;
        const userRating = ctx.session
          ? (reply.userRatings.find(
              (r) => r.appUserId === ctx.session?.appUserId,
            )?.rating ?? null)
          : null;

        return {
          id: OutgoingIdSchema.parse(reply.id),
          text: reply.text,
          createdAt: reply.createdAt,
          score: reply.score,
          author: commentAuthor(reply.author),
          userRating,
          likeCount,
        };
      });
    }),

  createComment: participationProcedure
    .input(
      z.object({
        mediaId: IncomingIdSchema,
        // Trimmed first, so a comment of only whitespace is refused.
        text: z.string().trim().min(1).max(5000),
        replyingToId: IncomingIdSchema.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { mediaId, text, replyingToId } = input;
      const userId = ctx.session.appUserId;

      moduleLogger.info('Creating comment');

      // Fetch the upload record with channel and visibility information
      const upload = await db.query.UploadRecord.findFirst({
        columns: {
          id: true,
          visibility: true,
          userCommentsEnabled: true,
          deletedAt: true,
        },
        with: {
          channel: {
            columns: {
              id: true,
              visibility: true,
              approvedAt: true,
              deletedAt: true,
            },
          },
        },
        where: (t, { eq }) => eq(t.id, mediaId),
      });

      if (!upload || upload.deletedAt || upload.channel.deletedAt) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Media not found' });
      }

      // Respect the per-upload comments toggle (server-side, not just the UI).
      if (!upload.userCommentsEnabled) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Comments are disabled for this media',
        });
      }

      // Check authorization based on channel and upload visibility. Unapproved
      // channels are treated like private (membership required) so comments
      // can't be attached to not-yet-public media.
      const needsChannelMembership =
        upload.channel.visibility === 'PRIVATE' ||
        !upload.channel.approvedAt ||
        upload.visibility === 'PRIVATE';

      if (needsChannelMembership) {
        // Check if user is a member of the channel
        const membership = await db.query.ChannelMembership.findFirst({
          columns: { channelId: true },
          where: (t, { and, eq }) =>
            and(eq(t.channelId, upload.channel.id), eq(t.appUserId, userId)),
        });

        if (!membership) {
          moduleLogger.warn('Unauthorized comment attempt');
          throw new TRPCError({
            code: 'FORBIDDEN',
            message:
              'You must be a member of the channel to comment on this media',
          });
        }
      }

      // If this is a reply, the parent comment must belong to the same media.
      // Otherwise a reply could be attached under another upload's comment
      // thread (and surfaced there via getReplies).
      if (replyingToId) {
        const parent = await db.query.UploadUserComment.findFirst({
          columns: { uploadRecordId: true, hiddenAt: true },
          where: (t, { eq }) => eq(t.id, replyingToId),
        });

        if (!parent || parent.uploadRecordId !== mediaId || parent.hiddenAt) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Parent comment not found for this media',
          });
        }
      }

      // The session's user is a verified subject (docs/security.md §6). Its
      // own bucket is checked first, so one account's refused attempts don't
      // drain the ceiling it shares with everyone on its network.
      for (const bucket of clientBuckets({
        prefix: 'comment-rate:v2',
        clientIp: getClientIpAddress(getRequest().headers),
        subject: {
          key: userId,
          sharedIpMultiplier: COMMENT_RATE_LIMIT_SHARED_IP_MULTIPLIER,
        },
        bucket: COMMENT_RATE_LIMIT,
        cost: 1,
      }).toReversed()) {
        const rate = await consumeTokenBucketWithFallback(bucket.options);
        if (!rate.allowed) {
          moduleLogger.warn(
            {
              context: {
                userId,
                limitedBy: bucket.scope,
                retryAfterSeconds: rate.retryAfterSeconds,
              },
            },
            'Comment rate limited',
          );
          throw new TRPCError({
            code: 'TOO_MANY_REQUESTS',
            message: `You're commenting too quickly. Try again in ${Math.max(1, Math.ceil(rate.retryAfterSeconds))} seconds.`,
          });
        }
      }

      const [comment] = await db
        .insert(UploadUserComment)
        .values({
          uploadRecordId: mediaId,
          authorId: userId,
          text,
          replyingToId,
          updatedAt: new Date(),
          score: 0,
        })
        .returning({
          id: UploadUserComment.id,
          text: UploadUserComment.text,
          createdAt: UploadUserComment.createdAt,
          score: UploadUserComment.score,
          authorId: UploadUserComment.authorId,
        });

      // Fetch the author info
      const author = await db.query.AppUser.findFirst({
        columns: {
          id: true,
          username: true,
          fullName: true,
          avatarPath: true,
          avatarLocation: true,
        },
        where: (t, { eq }) => eq(t.id, userId),
      });

      if (!comment) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
      }

      moduleLogger.info(
        {
          context: {
            commentId: comment.id,
          },
        },
        'Comment created successfully',
      );

      await startCommentModeration(comment.id, mediaId);
      try {
        try {
          await notifyAboutComment(comment.id);
        } finally {
          // It may have told one person before failing on another.
          await wakeDelivery();
        }
      } catch (err) {
        // The comment is posted either way.
        moduleLogger.error(
          { err: err instanceof Error ? err : new Error(String(err)) },
          'Failed to create comment notifications',
        );
      }

      return {
        ...comment,
        id: OutgoingIdSchema.parse(comment.id),
        author: {
          id: OutgoingIdSchema.parse(author?.id),
          username: author?.username,
          fullName: author?.fullName,
          avatarUrl: imageUrl(author?.avatarLocation, author?.avatarPath, {
            resize: appAvatarXs2x,
          }),
        },
      };
    }),

  rateComment: participationProcedure
    .input(
      z.object({
        commentId: IncomingIdSchema,
        rating: z.enum(['LIKE', 'DISLIKE']),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { commentId, rating } = input;
      const userId = ctx.session.appUserId;

      moduleLogger.info('Rating comment');

      // The caller must be able to view the comment's media before rating it.
      const comment = await db.query.UploadUserComment.findFirst({
        columns: { uploadRecordId: true, hiddenAt: true },
        where: (t, { eq }) => eq(t.id, commentId),
      });

      if (
        !comment ||
        comment.hiddenAt ||
        !(await canViewMediaById(comment.uploadRecordId, ctx))
      ) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Comment not found',
        });
      }

      type RatingValue = 'LIKE' | 'DISLIKE' | null;

      return db.transaction(async (tx) => {
        // Serialize rating changes for this comment so the rating row and
        // invalidation version always commit as one ordered transition.
        const [lockedComment] = await tx
          .select({ id: UploadUserComment.id })
          .from(UploadUserComment)
          .where(eq(UploadUserComment.id, commentId))
          .for('update');

        if (!lockedComment) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Comment not found',
          });
        }

        const existingRating = await tx.query.UploadUserCommentRating.findFirst(
          {
            where: (t, { and, eq }) =>
              and(
                eq(t.appUserId, userId),
                eq(t.uploadUserCommentId, commentId),
              ),
          },
        );

        let result: {
          userRating: RatingValue;
          previousRating: RatingValue;
        };

        if (existingRating) {
          if (existingRating.rating === rating) {
            await tx
              .delete(UploadUserCommentRating)
              .where(
                and(
                  eq(UploadUserCommentRating.appUserId, userId),
                  eq(UploadUserCommentRating.uploadUserCommentId, commentId),
                ),
              );

            moduleLogger.info('Comment rating removed');
            result = { userRating: null, previousRating: rating };
          } else {
            await tx
              .update(UploadUserCommentRating)
              .set({ rating })
              .where(
                and(
                  eq(UploadUserCommentRating.appUserId, userId),
                  eq(UploadUserCommentRating.uploadUserCommentId, commentId),
                ),
              );

            moduleLogger.info(
              {
                context: {
                  previousRating: existingRating.rating,
                },
              },
              'Comment rating updated',
            );

            result = {
              userRating: rating,
              previousRating: existingRating.rating,
            };
          }
        } else {
          await tx.insert(UploadUserCommentRating).values({
            appUserId: userId,
            uploadUserCommentId: commentId,
            rating,
          });

          moduleLogger.info('New comment rating created');
          result = { userRating: rating, previousRating: null };
        }

        await tx
          .update(UploadUserComment)
          .set({
            scoreStaleAt: new Date(),
            scoreInvalidationVersion: sql`${UploadUserComment.scoreInvalidationVersion} + 1`,
          })
          .where(eq(UploadUserComment.id, commentId));

        return result;
      });
    }),

  getRelatedMedia: publicProcedure
    .input(getRelatedMediaSchema)
    .query(async ({ input, ctx }) => {
      const { mediaId, limit } = input;
      const empty = { sameChannel: [], otherChannels: [] };

      // Pull the current upload's summary embedding from Postgres (the source
      // of truth for the vector). Null until the summarize-upload activity has
      // run, in which case there's no related content to show yet.
      const current = await db.query.UploadRecord.findFirst({
        columns: {
          summaryEmbedding: true,
          legacySummaryEmbedding: true,
          channelId: true,
          visibility: true,
        },
        with: {
          channel: {
            columns: { id: true, visibility: true, approvedAt: true },
          },
        },
        where: (t, { eq }) => eq(t.id, mediaId),
      });

      if (!current) {
        return empty;
      }

      // Mirror the access checks used by getMediaById/getTranscriptParagraphs: the caller
      // must be able to view the source media before we surface anything
      // derived from it (its embedding, even indirectly).
      if (
        current.channel.visibility === 'PRIVATE' ||
        !current.channel.approvedAt
      ) {
        return empty;
      }

      if (current.visibility === 'PRIVATE') {
        const sessionUserId = ctx.session?.appUserId ?? null;
        if (!sessionUserId) return empty;
        if (!ctx.isSiteAdmin) {
          const membershipCheck = await db.query.ChannelMembership.findFirst({
            columns: { appUserId: true },
            where: (t, { and, eq }) =>
              and(
                eq(t.channelId, current.channel.id),
                eq(t.appUserId, sessionUserId),
              ),
          });
          if (!membershipCheck) return empty;
        }
      }

      // Mid JSONB → pgvector move; see embeddingOf in @letschurch/db.
      const queryVector =
        current.legacySummaryEmbedding ?? current.summaryEmbedding;

      if (!queryVector || queryVector.length === 0) {
        return empty;
      }

      const { channelId } = current;

      // Over-fetch a few extra neighbors so post-filtering against the DB
      // (visibility / approval / transcoding state) can still yield `limit`.
      const k = limit + 5;

      // Run two kNN searches over the same summary vector: one restricted to
      // this channel ("More from <Channel>"), one excluding it ("Other Related
      // Content"). Same access-control constraints + kNN params on both; only
      // the channel clause differs.
      const knnByChannel = (sameChannel: boolean) =>
        osSearch({
          index: MEDIA_INDEX,
          _source: false,
          size: k,
          // OpenSearch knn query: vector + k + an optional `filter` query that
          // restricts which parent docs are eligible (efficient filtering).
          query: {
            knn: {
              summaryEmbedding: {
                vector: queryVector,
                k,
                filter: {
                  bool: {
                    must: [
                      { term: { visibility: 'PUBLIC' } },
                      { term: { channelVisibility: 'PUBLIC' } },
                      { exists: { field: 'channelApprovedAt' } },
                      { exists: { field: 'transcodingFinishedAt' } },
                      { exists: { field: 'transcribingFinishedAt' } },
                      ...(sameChannel ? [{ term: { channelId } }] : []),
                    ],
                    // Same channel excludes the current upload; cross-channel
                    // excludes the whole channel (which excludes it too).
                    must_not: sameChannel
                      ? [{ ids: { values: [mediaId] } }]
                      : [{ term: { channelId } }],
                  },
                },
              },
            },
          },
        });

      const [sameChannelRes, otherChannelsRes] = await Promise.all([
        knnByChannel(true),
        knnByChannel(false),
      ]);

      const hitIds = (res: Record<string, unknown>) =>
        (
          (res as { hits?: { hits?: Array<{ _id?: string }> } }).hits?.hits ??
          []
        )
          .map((hit) => hit._id)
          .filter((id): id is string => Boolean(id));

      const sameChannelIds = hitIds(sameChannelRes);
      const otherChannelIds = hitIds(otherChannelsRes);

      const allIds = Array.from(
        new Set([...sameChannelIds, ...otherChannelIds]),
      );

      if (allIds.length === 0) {
        return empty;
      }

      // Fetch full upload data from the database (Elasticsearch is the
      // relevance source of truth; the DB is the data source of truth).
      const uploads = await db.query.UploadRecord.findMany({
        where: (t, { inArray, and, isNotNull }) =>
          and(inArray(t.id, allIds), isNotNull(t.transcodingFinishedAt)),
        columns: {
          id: true,
          title: true,
          publishedAt: true,
          lengthSeconds: true,
          defaultThumbnailPath: true,
          overrideThumbnailPath: true,
          storageLocation: true,
        },
        with: {
          channel: {
            columns: {
              id: true,
              name: true,
              slug: true,
              avatarPath: true,
              avatarLocation: true,
              defaultThumbnailPath: true,
              defaultThumbnailLocation: true,
              visibility: true,
              approvedAt: true,
              deletedAt: true,
            },
          },
        },
      });

      const uploadsMap = new Map(
        uploads
          .filter(
            (u) =>
              u.channel.visibility === 'PUBLIC' &&
              u.channel.approvedAt !== null &&
              u.channel.deletedAt === null,
          )
          .map((u) => [u.id, u]),
      );

      // Preserve Elasticsearch ordering (semantic similarity) and cap at limit.
      const buildList = (ids: Array<string>) =>
        ids
          .map((id) => uploadsMap.get(id))
          .filter((upload): upload is NonNullable<typeof upload> =>
            Boolean(upload),
          )
          .slice(0, limit)
          .map((upload) => {
            const { channel } = upload;

            const thumbnailUrl = resolveThumbnailUrl({
              storageLocation: upload.storageLocation,
              overrideThumbnailPath: upload.overrideThumbnailPath,
              defaultThumbnailPath: upload.defaultThumbnailPath,
              channelDefaultThumbnailPath: channel.defaultThumbnailPath,
              channelDefaultThumbnailLocation: channel.defaultThumbnailLocation,
              size: 'card',
            });

            const channelAvatarUrl = imageUrl(
              channel.avatarLocation,
              channel.avatarPath,
              { resize: appAvatarXs2x },
            );

            return {
              id: OutgoingIdSchema.parse(upload.id),
              title: upload.title,
              thumbnailUrl,
              channelName: channel.name,
              channelSlug: channel.slug,
              channelAvatarUrl,
              lengthSeconds: upload.lengthSeconds,
              publishedAt: upload.publishedAt,
            };
          });

      return {
        sameChannel: buildList(sameChannelIds),
        otherChannels: buildList(otherChannelIds),
      };
    }),
};
