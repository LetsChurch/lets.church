import { db } from '@letschurch/db';
import { createFileRoute } from '@tanstack/react-router';

import { IncomingIdSchema } from '@/schemas/common';
import type { Context } from '@/trpc/context';
import { getSession } from '@/util/auth';
import { canViewMediaById } from '@/util/media-visibility';
import { recordDownload } from '@/util/record-download';
import { makeDownloadServiceUrl } from '@/util/server-env';

function notFound() {
  return new Response('Episode not found', {
    status: 404,
    headers: { 'Content-Type': 'text/plain' },
  });
}

/** The audio file's name in a podcast feed, as podcast apps save it. */
function podcastEpisodeFilename(upload: { id: string; title: string | null }) {
  return `${(upload.title ?? `media_${upload.id}`).replace(/[^\w\s.-]/g, '_')}.m4a`;
}

// A podcast episode's enclosure (see channel.$slug.podcast.xml). The download
// service's links carry a token that expires in minutes, but feeds are cached
// and podcast apps fetch episodes hours or days after reading the feed. The
// feed links here instead, and each request gets a fresh download link, as
// long as the episode can still be viewed.
export const Route = createFileRoute('/media/$mediaId/podcast.m4a')({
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

        const upload = await db.query.UploadRecord.findFirst({
          columns: {
            id: true,
            title: true,
            storageLocation: true,
            variants: true,
            transcodingFinishedAt: true,
          },
          where: (t, { eq }) => eq(t.id, mediaId),
        });
        if (
          !upload?.transcodingFinishedAt ||
          !upload.variants.includes('AUDIO')
        ) {
          return notFound();
        }

        const location = await makeDownloadServiceUrl(
          upload.id,
          upload.storageLocation,
          'AUDIO',
          podcastEpisodeFilename(upload),
          false,
          upload.transcodingFinishedAt,
        );
        // HEAD requests run this too, to check the link or read the size.
        if (request.method === 'GET') {
          await recordDownload(
            request.headers,
            session?.appUserId,
            upload.id,
            'PODCAST',
          );
        }
        return new Response(null, {
          status: 302,
          headers: {
            Location: location,
            // The link's token expires; never reuse one from a cache.
            'Cache-Control': 'no-store',
          },
        });
      },
    },
  },
});
