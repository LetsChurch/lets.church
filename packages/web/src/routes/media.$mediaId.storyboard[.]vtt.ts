import { db } from '@letschurch/db';
import { getLocation } from '@letschurch/s3/locations';
import { createFileRoute } from '@tanstack/react-router';

import { IncomingIdSchema } from '@/schemas/common';
import type { Context } from '@/trpc/context';
import { getSession } from '@/util/auth';
import logger from '@/util/logger';
import { canViewMediaById } from '@/util/media-visibility';
import { getPublicMediaUrl } from '@/util/server-env';

const moduleLogger = logger.child({
  module: 'routes/media/$mediaId/storyboard.vtt',
});

function notFound() {
  return new Response('Storyboard not found', {
    status: 404,
    headers: { 'Content-Type': 'text/plain' },
  });
}

// A cue's image line: a sprite sheet named relative to the VTT, plus the
// `#xywh=` crop. Anything else passes through untouched.
const SHEET_LINE = /^(storyboard_\d+\.jpg)(#xywh=\d+,\d+,\d+,\d+)$/;

// Every video page view loads the track, so keep rewritten VTTs in memory
// rather than reading storage each time. Keyed by location and generation
// time, so a moved or regenerated storyboard is a new entry; the oldest entry
// is evicted first.
const MAX_CACHED = 500;
const vttCache = new Map<string, string>();

function cacheVtt(key: string, body: string) {
  vttCache.set(key, body);
  if (vttCache.size > MAX_CACHED) {
    const oldest = vttCache.keys().next().value;
    if (oldest !== undefined) vttCache.delete(oldest);
  }
}

// The timeline storyboard (see temporal util/storyboard) for the player's
// `kind="metadata" label="thumbnails"` track. Served from our own origin so
// the track loads without CORS (a cross-origin track would need crossOrigin on
// the media element itself); the sprite sheets stay on the CDN, so their
// relative names are rewritten to absolute public URLs.
export const Route = createFileRoute('/media/$mediaId/storyboard.vtt')({
  component: () => null,
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const parsedId = IncomingIdSchema.safeParse(params.mediaId);
        if (!parsedId.success) {
          return notFound();
        }
        const mediaId = parsedId.data;

        const session = await getSession();
        const ctx: Context = {
          session,
          req: request,
          resHeaders: new Headers(),
          isSiteAdmin: session?.appUser?.role === 'ADMIN',
          rateLimitSubject: null,
          omitProcedureInputFromLogs: false,
        };
        if (!(await canViewMediaById(mediaId, ctx))) {
          return notFound();
        }

        const media = await db.query.UploadRecord.findFirst({
          columns: { storageLocation: true, storyboardGeneratedAt: true },
          where: (t, { eq }) => eq(t.id, mediaId),
        });
        if (!media?.storyboardGeneratedAt) {
          return notFound();
        }

        // A storage move changes the sheets' URLs without regenerating them.
        const cacheKey = `${mediaId}:${media.storageLocation}:${media.storyboardGeneratedAt.getTime()}`;
        let body = vttCache.get(cacheKey);
        if (body === undefined) {
          let vtt: string;
          try {
            vtt = await getLocation(media.storageLocation).public.getObjectText(
              `${mediaId}/storyboard.vtt`,
            );
          } catch (err) {
            moduleLogger.warn(
              {
                uploadId: mediaId,
                err: err instanceof Error ? err : new Error(String(err)),
              },
              'Storyboard marked generated but missing from storage',
            );
            return notFound();
          }

          const version = media.storyboardGeneratedAt.getTime();
          body = vtt
            .split('\n')
            .map((line) => {
              const match = SHEET_LINE.exec(line.trim());
              // Regeneration overwrites the sheets under the same names,
              // so version them to get past CDN and browser caches.
              return match
                ? `${getPublicMediaUrl(media.storageLocation, `${mediaId}/${match[1]}`)}?v=${version}${match[2]}`
                : line;
            })
            .join('\n');
          cacheVtt(cacheKey, body);
        }

        return new Response(body, {
          headers: {
            'Content-Type': 'text/vtt; charset=utf-8',
            // Private media is gated per viewer, so keep it out of shared
            // caches; a viewer's own cache may hold it briefly.
            'Cache-Control': 'private, max-age=300',
          },
        });
      },
    },
  },
});
