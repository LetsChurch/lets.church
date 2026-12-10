import { createFileRoute } from '@tanstack/react-router';
import { TRPCError } from '@trpc/server';

import type { Context } from '@/trpc/context';
import { appRouter } from '@/trpc/router';
import logger from '@/util/logger';
import {
  buildMediaOEmbed,
  OEMBED_CACHE_AGE,
  parseOEmbedDimension,
  parseOEmbedMediaUrl,
} from '@/util/oembed';

const moduleLogger = logger.child({ module: 'routes/oembed' });

// Longest `url` parameter we'll look at (principle 6).
const MAX_URL_LENGTH = 2048;

function textResponse(status: number, body: string) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      // Browser-side consumers need to read the error, not a CORS failure.
      'Access-Control-Allow-Origin': '*',
    },
  });
}

// oEmbed provider endpoint (https://oembed.com) for media pages: consumers
// (Discourse, WordPress, Notion, Slack, iframely, …) turn a lets.church media
// link into the embedded player. Discovered via the
// `<link rel="alternate" type="application/json+oembed">` on the media page.
//
// JSON only: the spec lets a provider support one format and answer 501 for
// the other.
export const Route = createFileRoute('/oembed')({
  component: () => null,
  server: {
    handlers: {
      GET: async ({ request }) => {
        const params = new URL(request.url).searchParams;
        const rawUrl = params.get('url');
        if (!rawUrl || rawUrl.length > MAX_URL_LENGTH) {
          return textResponse(400, 'Missing or invalid url parameter');
        }

        const format = params.get('format') ?? 'json';
        if (format !== 'json') {
          return textResponse(501, 'Only format=json is supported');
        }

        const maxWidth = parseOEmbedDimension(params.get('maxwidth'));
        const maxHeight = parseOEmbedDimension(params.get('maxheight'));
        if (maxWidth === 'invalid' || maxHeight === 'invalid') {
          return textResponse(400, 'Invalid maxwidth or maxheight');
        }

        const siteUrl = process.env.PUBLIC_URL || 'https://lets.church';
        const mediaId = parseOEmbedMediaUrl(rawUrl, siteUrl);
        if (!mediaId) {
          return textResponse(404, "Not an embeddable Let's Church URL");
        }

        // Always anonymous, even if the request carries a session cookie: the
        // response is cached by consumers and shown to everyone who sees the
        // link, so it must only ever describe publicly viewable media.
        // getMediaById applies the visibility rules (null for private/missing).
        const ctx: Context = {
          session: null,
          req: request,
          resHeaders: new Headers(),
          isSiteAdmin: false,
          rateLimitSubject: null,
          omitProcedureInputFromLogs: false,
        };
        let media;
        try {
          media = await appRouter
            .createCaller(ctx)
            .media.getMediaById({ mediaId });
        } catch (err) {
          // Maintenance mode makes every anonymous procedure throw. Tell
          // consumers to come back rather than serving an opaque 500.
          if (err instanceof TRPCError && err.code === 'SERVICE_UNAVAILABLE') {
            return new Response('Temporarily unavailable', {
              status: 503,
              headers: {
                'Content-Type': 'text/plain; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
                'Retry-After': '300',
              },
            });
          }
          moduleLogger.error(
            {
              uploadId: mediaId,
              context: {
                error: err instanceof Error ? err.message : String(err),
              },
            },
            'Failed to load media for oEmbed',
          );
          return textResponse(500, 'Internal server error');
        }
        if (!media || (!media.mediaSource && !media.audioSource)) {
          return textResponse(404, 'Media not found');
        }

        moduleLogger.info({ uploadId: mediaId }, 'Serving oEmbed response');

        const body = buildMediaOEmbed({
          media: {
            id: media.id,
            title: media.title,
            width: media.width,
            height: media.height,
            hasVideo: media.mediaSource !== null,
            thumbnailUrl: media.ogImageUrl,
            channel: { name: media.channel.name, slug: media.channel.slug },
          },
          siteUrl,
          maxWidth,
          maxHeight,
        });

        return new Response(JSON.stringify(body), {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': `public, max-age=${OEMBED_CACHE_AGE}`,
          },
        });
      },
    },
  },
});
