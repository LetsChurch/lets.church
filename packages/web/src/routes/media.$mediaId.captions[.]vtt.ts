import { db } from '@letschurch/db';
import { createFileRoute } from '@tanstack/react-router';

import { IncomingIdSchema } from '@/schemas/common';
import type { Context } from '@/trpc/context';
import { getSession } from '@/util/auth';
import { paragraphsToVtt } from '@/util/captions-vtt';
import { canViewMediaById } from '@/util/media-visibility';

function notFound() {
  return new Response('Captions not found', {
    status: 404,
    headers: { 'Content-Type': 'text/plain' },
  });
}

const LANGUAGE = /^[a-z]{2,3}$/;

// Captions for the player's subtitles track, built from the stored transcript
// paragraphs: `?lang=` names a machine translation (see
// transcript_paragraph_translation); without it, the transcript as spoken.
// Served from our own origin so the track loads without CORS, like the
// storyboard route.
export const Route = createFileRoute('/media/$mediaId/captions.vtt')({
  component: () => null,
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const parsedId = IncomingIdSchema.safeParse(params.mediaId);
        if (!parsedId.success) return notFound();
        const mediaId = parsedId.data;
        const lang = new URL(request.url).searchParams.get('lang');
        if (lang !== null && !LANGUAGE.test(lang)) return notFound();

        const session = await getSession();
        const ctx: Context = {
          session,
          req: request,
          resHeaders: new Headers(),
          isSiteAdmin: session?.appUser?.role === 'ADMIN',
          rateLimitSubject: null,
          omitProcedureInputFromLogs: false,
        };
        if (!(await canViewMediaById(mediaId, ctx))) return notFound();

        const paragraphs = await db.query.TranscriptParagraph.findMany({
          columns: { id: true, words: true },
          where: (t, { eq }) => eq(t.uploadRecordId, mediaId),
          orderBy: (t, { asc }) => asc(t.order),
        });
        if (paragraphs.length === 0) return notFound();

        let body: string;
        if (lang === null) {
          body = paragraphsToVtt(paragraphs);
        } else {
          const translations =
            await db.query.TranscriptParagraphTranslation.findMany({
              columns: { paragraphId: true, words: true },
              where: (t, { and, eq, inArray }) =>
                and(
                  inArray(
                    t.paragraphId,
                    paragraphs.map((p) => p.id),
                  ),
                  eq(t.language, lang),
                ),
            });
          if (translations.length === 0) return notFound();
          const byParagraph = new Map(
            translations.map((t) => [t.paragraphId, t.words]),
          );
          body = paragraphsToVtt(
            paragraphs.map((p) => ({ words: byParagraph.get(p.id) ?? [] })),
          );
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
