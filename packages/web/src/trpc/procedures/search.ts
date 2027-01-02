import { db, SearchLogEntry } from '@letschurch/db';
import {
  CHANNEL_INDEX,
  type MediaSegment,
  MEDIA_SEARCH_MAX_CANDIDATES,
  MediaSearchPaginationSchema,
  MSearchResponseSchema,
  mergeParagraphSnippets,
  msearchChannels,
  osMsearch,
  runMediaFacets,
  runMediaFilterSearch,
  runMediaHybridSearch,
  suggestMediaPalette,
} from '@letschurch/opensearch';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  type AiRateLimitDecision,
  type AiRequestKind,
  enforceAiClientLimit,
  enforceAiResourceLimit,
} from '@/ai/abuse-control';
import { IncomingIdSchema, OutgoingIdSchema } from '@/schemas/common';
import type { Context } from '@/trpc/context';
import { appAvatarSm2x, appAvatarXs2x } from '@/util/avatar-sizes';
import { bibleBookName, formatVerseRef } from '@/util/bible-url';
import { facetMatchScore } from '@/util/facet-score';
import { escapeHtml } from '@/util/html-escape';
import logger from '@/util/logger';
import { isChannelRoutable } from '@/util/media-visibility';
import { getQueryEmbeddingCached, shouldWarmEmbed } from '@/util/query-embed';
import { searchForVisitor, searchGate, suggestGate } from '@/util/search-gate';
import {
  recordShownResults,
  signSearchReceipt,
} from '@/util/search-impressions';
import { enforceSearchRateLimit } from '@/util/search-rate-limit';
import { SEARCH_RATE_LIMIT_MESSAGE } from '@/util/search-rate-limit-error';
import { imageUrl } from '@/util/server-env';
import { resolveThumbnailUrl } from '@/util/thumbnails';
import { languageName } from '@/util/transcript-translation';
import { getVerseParagraphsByUpload } from '@/util/verse-paragraphs';

import { hydrateUploads } from '../search/hydrate';
import { extractQuotedPhrases, parseSearchQuery } from '../search/parse-query';
import {
  generateQuerySuggestions,
  type SuggestContext,
} from '../search/query-suggestions';
import { generateRelatedSearches } from '../search/related-searches';
import { authProcedure, publicProcedure } from '../trpc';
import { searchAiProcedures } from './search-ai';

const moduleLogger = logger.child({
  module: 'trpc/procedures/search',
});

export const SEARCH_QUERY_MAX_LENGTH = 1_000;
// Search answer accepts at most 32 active channel/speaker filters, while the
// facet aggregations returned to searchMeta contain at most 100/200 entries.
export const SEARCH_FILTER_MAX_ITEMS = 32;
export const SEARCH_FACET_CHANNEL_MAX_ITEMS = 100;
export const SEARCH_FACET_SPEAKER_MAX_ITEMS = 200;
export const SEARCH_FACET_CHANNEL_NAME_MAX_LENGTH = 256;
export const SEARCH_FACET_CHANNEL_SLUG_MAX_LENGTH = 128;
export const SEARCH_FACET_SPEAKER_MAX_LENGTH = 256;
export const SEARCH_SUGGEST_CONTEXT_MAX_ITEMS = 5;
export const SEARCH_SUGGEST_CONTEXT_ITEM_MAX_LENGTH = 256;

// The parser only needs the highest-count channels. The transport cap above
// matches the OpenSearch facet response; this lower cap bounds paid grounding.
const MAX_CANDIDATE_CHANNELS = 12;

const boundedSearchQuerySchema = z.string().max(SEARCH_QUERY_MAX_LENGTH);
const boundedChannelSlugSchema = z
  .string()
  .max(SEARCH_FACET_CHANNEL_SLUG_MAX_LENGTH);
const boundedSpeakerSchema = z.string().max(SEARCH_FACET_SPEAKER_MAX_LENGTH);
// ISO 639-1 codes ("sv"). The index stores them lowercased, so normalize before
// filtering; an unknown code just matches nothing.
const languageCodeSchema = z
  .string()
  .max(16)
  .transform((code) => code.toLowerCase());
const suggestionContextItemSchema = z
  .string()
  .max(SEARCH_SUGGEST_CONTEXT_ITEM_MAX_LENGTH);
const suggestionContextArraySchema = z
  .array(suggestionContextItemSchema)
  .max(SEARCH_SUGGEST_CONTEXT_MAX_ITEMS);

type SearchModelRequestKind = Extract<
  AiRequestKind,
  'search-embed' | 'search-meta' | 'search-suggest' | 'search-warm-embed'
>;

type SearchModelContext = Pick<
  Context,
  'req' | 'resHeaders' | 'session' | 'rateLimitSubject'
>;

function normalizeSearchModelText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function searchModelResourceId(
  kind: SearchModelRequestKind,
  query: string,
  grounding: Record<string, string[]> = {},
): string {
  return JSON.stringify([
    kind,
    normalizeSearchModelText(query),
    Object.entries(grounding).map(([name, values]) => [
      name,
      values.map(normalizeSearchModelText),
    ]),
  ]);
}

/**
 * Charge the client's own budget for a model-backed helper, cached or not, and
 * return what charges the budget everyone shares for this resource. Pass that
 * to the helper as `beforeGenerate`, so it's charged only when a cache misses.
 * It charges once however many of a request's caches miss, and refuses them all
 * or none.
 */
async function admitSearchModelRequest(
  ctx: SearchModelContext,
  kind: SearchModelRequestKind,
  resourceId: string,
): Promise<() => Promise<void>> {
  // Search model helpers are public, but authenticated sessions follow the
  // existing search policy and are not charged against anonymous buckets.
  if (ctx.session) return async () => {};

  const refuseUnlessAllowed = (decision: AiRateLimitDecision) => {
    if (decision.allowed) return;
    ctx.resHeaders.set('Cache-Control', 'no-store');
    ctx.resHeaders.set('Retry-After', String(decision.retryAfterSeconds));
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: SEARCH_RATE_LIMIT_MESSAGE,
    });
  };
  refuseUnlessAllowed(
    await enforceAiClientLimit({
      headers: ctx.req.headers,
      subject: ctx.rateLimitSubject,
      kind,
    }),
  );
  let charged: Promise<void> | undefined;
  return () =>
    (charged ??= enforceAiResourceLimit({ resourceId, kind }).then(
      refuseUnlessAllowed,
    ));
}

const uploadThumbnailSchema = z.object({
  uploadId: IncomingIdSchema,
});

// Accept only ISO-8601-parseable date strings (date-only "YYYY-MM-DD" or full
// timestamps) at the boundary, so a malformed value can't reach — and error —
// the OpenSearch `publishedAt` range query. Empty string is permitted: it's
// falsy downstream and treated as "no bound".
const isoDateString = z
  .string()
  .refine((s) => s.length === 0 || !Number.isNaN(Date.parse(s)), {
    message: 'Must be an ISO-8601 date string (e.g. "2024-01-31")',
  });

export const hybridSearchSchema = z
  .object({
    // Empty is allowed: a facet-only browse (e.g. a `/search?bibleRefs=[...]`
    // link with no free text) runs a filter-only query instead of a hybrid one.
    q: boundedSearchQuerySchema.default(''),
    channelIds: z
      .array(IncomingIdSchema)
      .max(SEARCH_FILTER_MAX_ITEMS)
      .optional()
      .nullable(),
    channelSlugs: z
      .array(boundedChannelSlugSchema)
      .max(SEARCH_FILTER_MAX_ITEMS)
      .optional()
      .nullable(),
    // Verbatim phrases (from the parser's `quotes`) to boost as phrase matches.
    quotes: z.array(z.string()).optional().nullable(),
    // Inclusive publish-date bounds (date-only, from the parser's `dates`).
    dateGte: isoDateString.optional().nullable(),
    dateLte: isoDateString.optional().nullable(),
    // OSIS verse tokens ("John.3.16") from the Bible-verse facet. OR semantics.
    bibleRefs: z.array(z.string()).optional().nullable(),
    // OSIS book ids ("Rom") from the Bible-book facet. OR semantics.
    bibleBooks: z.array(z.string()).optional().nullable(),
    // Resolved speaker names from the speaker facet. OR semantics.
    speakers: z
      .array(boundedSpeakerSchema)
      .max(SEARCH_FILTER_MAX_ITEMS)
      .optional()
      .nullable(),
    // ISO 639-1 spoken-language codes from the language facet. OR semantics.
    languages: z
      .array(languageCodeSchema)
      .max(SEARCH_FILTER_MAX_ITEMS)
      .optional()
      .nullable(),
    // Manual date-range filter from the UI (computed to a publishedAt range
    // server-side by dateRangeToPublishedAt). Explicit dateGte/dateLte win.
    dateRange: z
      .enum(['all-time', 'today', 'this-week', 'this-month', 'this-year'])
      .optional(),
    // 'relevance' (default) keeps the fused RRF order; 'date-asc'/'date-desc'
    // order results by publishedAt (applied as a field sort on the hybrid query).
    sort: z.enum(['relevance', 'date-asc', 'date-desc']).optional(),
    skipLogging: z.boolean().optional().default(false),
    // Semantic-fallback pass. The instant list is BM25-only (no query embed, no
    // kNN — see the retriever); a verbose natural-language query whose content
    // words are a minority of its tokens can't clear the `minimum_should_match`
    // floor and returns nothing (e.g. "WWUTT Q&A Jehovah's Witness episode
    // number"). When the lexical pass comes back empty/sparse, the client re-fires
    // with `deep: true`: we embed the query and run the full hybrid path (whose
    // doc-summary kNN clause is NOT gated by the term-overlap floor), so
    // semantically-relevant media surface even with no keyword overlap. Never on
    // the hot path — only as a client-driven fallback, with a visible "digging
    // deeper" state. Deep passes don't log (the lexical pass owns the log row).
    deep: z.boolean().optional().default(false),
  })
  .and(MediaSearchPaginationSchema);

export const searchMetaSchema = z.object({
  q: boundedSearchQuerySchema.min(1),
  searchLogId: z.string().max(128).nullish(),
  facetChannels: z
    .array(
      z.object({
        slug: boundedChannelSlugSchema,
        name: z.string().max(SEARCH_FACET_CHANNEL_NAME_MAX_LENGTH),
      }),
    )
    .max(SEARCH_FACET_CHANNEL_MAX_ITEMS)
    .optional(),
  facetSpeakers: z
    .array(boundedSpeakerSchema)
    .max(SEARCH_FACET_SPEAKER_MAX_ITEMS)
    .optional(),
});

export const warmEmbedSchema = z.object({
  q: boundedSearchQuerySchema,
});

export const suggestQueriesSchema = z.object({
  q: boundedSearchQuerySchema,
  context: z
    .object({
      titles: suggestionContextArraySchema.optional(),
      channels: suggestionContextArraySchema.optional(),
      speakers: suggestionContextArraySchema.optional(),
      books: suggestionContextArraySchema.optional(),
    })
    .optional(),
});

/**
 * Whether the typed text names a language: it is the code ("sv"), a prefix of
 * the English name being typed ("swe"), or contains the name as a whole word
 * ("sermons in swedish"). Whole words only, so "in" doesn't match "Finnish".
 */
export function queryNamesLanguage(
  query: string,
  code: string,
  label: string,
): boolean {
  const q = query.trim().toLowerCase();
  const name = label.toLowerCase();
  if (!q) return false;
  if (q === code.toLowerCase()) return true;
  if (q.length >= 3 && name.startsWith(q)) return true;
  return q.split(/[^\p{L}]+/u).includes(name);
}

// Language facet rows: the ISO 639-1 code (the filter value), its English name
// and doc_count, most first. Labeled here so the server and the browser (whose
// Intl data can name a language differently) render the same text.
function toLanguageFacet(
  buckets: ReadonlyArray<{ key: string; doc_count: number }> | undefined,
): Array<{ code: string; label: string; count: number }> {
  return (buckets ?? []).map((b) => ({
    code: b.key,
    label: languageName(b.key),
    count: b.doc_count,
  }));
}

// Map the UI's coarse date-range bucket to an absolute publishedAt range.
function dateRangeToPublishedAt(
  dateRange: string | undefined,
  now: Date,
): { gte: string; lte: string } | null {
  if (!dateRange || dateRange === 'all-time') return null;
  let startDate: Date;
  switch (dateRange) {
    case 'today':
      startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      break;
    case 'this-week':
      startDate = new Date(now);
      startDate.setDate(now.getDate() - now.getDay());
      startDate.setHours(0, 0, 0, 0);
      break;
    case 'this-month':
      startDate = new Date(now.getFullYear(), now.getMonth(), 1);
      break;
    case 'this-year':
      startDate = new Date(now.getFullYear(), 0, 1);
      break;
    default:
      return null;
  }
  return { gte: startDate.toISOString(), lte: now.toISOString() };
}

// Resolve channel UUIDs to the display shape the carousel + facet filters use
// (outgoing id, name, slug, avatar). Order follows the input ids.
async function hydrateChannelsForDisplay(channelIds: string[]) {
  if (channelIds.length === 0) return [];
  const dbChannels = await db.query.Channel.findMany({
    where: (t, { inArray: inArr, eq: eqOp, and: andOp, isNotNull, isNull }) =>
      andOp(
        inArr(t.id, channelIds),
        eqOp(t.visibility, 'PUBLIC'),
        isNotNull(t.approvedAt),
        isNull(t.deletedAt),
      ),
    columns: {
      id: true,
      name: true,
      slug: true,
      avatarPath: true,
      avatarLocation: true,
    },
  });
  const byId = new Map(dbChannels.map((c) => [c.id, c]));
  return channelIds
    .map((id) => byId.get(id))
    .filter((c): c is NonNullable<typeof c> => Boolean(c))
    .map((channel) => ({
      ...channel,
      id: OutgoingIdSchema.parse(channel.id),
      avatarUrl: imageUrl(channel.avatarLocation, channel.avatarPath, {
        resize: appAvatarSm2x,
      }),
    }));
}

// Hydrate channel-facet buckets (channelId + count) into display rows for the
// command-palette facet column — keeps the count joined (unlike
// hydrateChannelsForDisplay, which drops the internal id). Public + approved only.
async function hydrateFacetChannels(
  buckets: Array<{ key: string; count: number }>,
): Promise<
  Array<{ slug: string; name: string; count: number; avatarUrl: string | null }>
> {
  if (buckets.length === 0) return [];
  const dbChannels = await db.query.Channel.findMany({
    where: (t, { inArray: inArr, eq: eqOp, and: andOp, isNotNull, isNull }) =>
      andOp(
        inArr(
          t.id,
          buckets.map((b) => b.key),
        ),
        eqOp(t.visibility, 'PUBLIC'),
        isNotNull(t.approvedAt),
        isNull(t.deletedAt),
      ),
    columns: {
      id: true,
      name: true,
      slug: true,
      avatarPath: true,
      avatarLocation: true,
    },
  });
  const byId = new Map(dbChannels.map((c) => [c.id, c]));
  return buckets
    .map((b) => {
      const c = byId.get(b.key);
      if (!c) return null;
      return {
        slug: c.slug,
        name: c.name,
        count: b.count,
        avatarUrl: imageUrl(c.avatarLocation, c.avatarPath, {
          resize: appAvatarXs2x,
        }),
      };
    })
    .filter((c): c is NonNullable<typeof c> => Boolean(c));
}

// Float facet rows whose label matches the typed query to the top — exact match
// first, then full-substring, then per-token overlap — while preserving the
// aggregation's native order (doc_count- or date-desc) for everything else via a
// stable sort. So typing a specific reference like "matthew 10:8" surfaces that
// exact verse even when other buckets share or exceed its doc_count. This is a
// small display-layer reorder of a handful of facet labels against free text
// (which terms aggregations can't express), not the media result ranking.
function rankFacetsByQuery<T>(
  rows: T[],
  query: string,
  getLabel: (row: T) => string,
): T[] {
  if (!query.trim()) return rows;
  // Stable sort, so equal-score rows keep their input (doc_count/date) order.
  return [...rows].sort(
    (a, b) =>
      facetMatchScore(getLabel(b), query) - facetMatchScore(getLabel(a), query),
  );
}

// A palette facet group, fully ordered server-side: rows are query-ranked within
// the group, and the groups themselves are ordered so the most query-relevant one
// leads. Rows are normalized to a single shape — `value` is the param payload
// (slug / speaker / book / ref / year) the client feeds back into the search, and
// `kind` tells the client which `/search` param to set. The client renders the
// array as-is and only attaches the per-kind click handler (the one thing it can't
// receive over the wire); no client-side scoring.
type SuggestFacetGroup = {
  kind: 'channels' | 'speakers' | 'scripture' | 'verses' | 'year' | 'languages';
  title: string;
  rows: Array<{
    value: string;
    label: string;
    count: number;
    avatarUrl: string | null;
  }>;
};

type SuggestResult = { titles: string[]; facetGroups: SuggestFacetGroup[] };

// Convert provided channel slugs to internal UUIDs (public + approved only).
async function channelSlugsToIds(slugs: string[]): Promise<string[]> {
  if (slugs.length === 0) return [];
  const channels = await db.query.Channel.findMany({
    where: (t, { inArray: inArr, eq: eqOp, and: andOp, isNotNull, isNull }) =>
      andOp(
        inArr(t.slug, slugs),
        eqOp(t.visibility, 'PUBLIC'),
        isNotNull(t.approvedAt),
        isNull(t.deletedAt),
      ),
    columns: { id: true },
  });
  return channels.map((c) => c.id);
}

// Longer than anyone types while looking at suggestions.
const MAX_SUGGEST_CHARS = 200;

export const searchProcedures = {
  ...searchAiProcedures,
  getUploadThumbnail: publicProcedure
    .input(uploadThumbnailSchema)
    .query(async ({ input }) => {
      const { uploadId } = input;

      const upload = await db.query.UploadRecord.findFirst({
        where: (t, { eq }) => eq(t.id, uploadId),
        columns: {
          overrideThumbnailPath: true,
          storageLocation: true,
          defaultThumbnailPath: true,
          visibility: true,
          deletedAt: true,
        },
        with: {
          channel: {
            columns: {
              defaultThumbnailPath: true,
              defaultThumbnailLocation: true,
              visibility: true,
              approvedAt: true,
              deletedAt: true,
            },
          },
        },
      });

      // Public endpoint: only resolve thumbnails for publicly-viewable media so
      // a known private/unapproved upload id can't leak its (or its channel's)
      // thumbnail URL.
      if (
        !upload ||
        upload.deletedAt ||
        upload.visibility === 'PRIVATE' ||
        !isChannelRoutable(upload.channel)
      ) {
        return null;
      }

      return resolveThumbnailUrl({
        storageLocation: upload.storageLocation,
        overrideThumbnailPath: upload.overrideThumbnailPath,
        defaultThumbnailPath: upload.defaultThumbnailPath,
        channelDefaultThumbnailPath: upload.channel.defaultThumbnailPath,
        channelDefaultThumbnailLocation:
          upload.channel.defaultThumbnailLocation,
        size: 'featured',
      });
    }),

  // Hybrid (BM25 + document/paragraph kNN, fused with RRF) search over
  // lc_media_v1. One request-time query embedding; matched paragraphs surface
  // as `segments` on each item (times in ms, matching the existing UI).
  hybridSearch: publicProcedure
    .input(hybridSearchSchema)
    .query(async ({ input, ctx }) => {
      const {
        q,
        channelSlugs,
        channelIds: inputChannelIds,
        quotes,
        dateGte,
        dateLte,
        dateRange,
        bibleRefs: inputBibleRefs,
        bibleBooks: inputBibleBooks,
        speakers: inputSpeakers,
        languages: inputLanguages,
        sort,
        limit,
        cursor,
        skipLogging,
        deep,
      } = input;

      // Search is intentionally public, but each request fans out into several
      // OpenSearch operations. Bound sustained anonymous traffic per client, and
      // all of it together (`searchGate`); authenticated sessions remain
      // unrestricted.
      const { signal } = ctx.req;
      const searchOpenSearch = <T>(run: () => Promise<T>) =>
        ctx.session
          ? searchForVisitor(signal, run)
          : searchGate.run(signal, () => searchForVisitor(signal, run));
      let chargeEmbedding: (() => Promise<void>) | undefined;
      if (!ctx.session) {
        const rateLimit = await enforceSearchRateLimit({
          headers: ctx.req.headers,
          subject: ctx.rateLimitSubject,
          kind: deep ? 'search-deep' : 'search',
        });
        if (!rateLimit.allowed) {
          ctx.resHeaders.set('Cache-Control', 'no-store');
          ctx.resHeaders.set(
            'Retry-After',
            String(rateLimit.retryAfterSeconds),
          );
          throw new TRPCError({
            code: 'TOO_MANY_REQUESTS',
            message: SEARCH_RATE_LIMIT_MESSAGE,
          });
        }
        // A deep fallback can reach the embedding provider, so it also consumes
        // the canonical AI budget: the client's before any DB, OpenSearch, or
        // cache work, the query's if its embedding isn't cached.
        if (deep && q.trim().length > 0) {
          chargeEmbedding = await admitSearchModelRequest(
            ctx,
            'search-embed',
            searchModelResourceId('search-embed', q),
          );
        }
      }

      const channelIds =
        channelSlugs && channelSlugs.length > 0
          ? await channelSlugsToIds(channelSlugs)
          : (inputChannelIds ?? null);

      const bibleRefs =
        inputBibleRefs && inputBibleRefs.length > 0 ? inputBibleRefs : null;
      const bibleBooks =
        inputBibleBooks && inputBibleBooks.length > 0 ? inputBibleBooks : null;
      const speakers =
        inputSpeakers && inputSpeakers.length > 0 ? inputSpeakers : null;
      const languages =
        inputLanguages && inputLanguages.length > 0 ? inputLanguages : null;

      // Explicit parser bounds win; otherwise fall back to the UI date bucket.
      const publishedAt =
        dateGte || dateLte
          ? {
              ...(dateGte ? { gte: dateGte } : {}),
              ...(dateLte ? { lte: dateLte } : {}),
            }
          : dateRangeToPublishedAt(dateRange, new Date());

      // Map the UI sort to a field sort. 'relevance' (default) keeps the fused
      // RRF order; the date sorts order by publishedAt (the RRF pipeline still
      // runs, then OpenSearch reorders by the field).
      const hybridSort =
        sort === 'date-asc'
          ? [{ publishedAt: 'asc' }]
          : sort === 'date-desc'
            ? [{ publishedAt: 'desc' }]
            : undefined;

      // ── Facet-only browse ──────────────────────────────────────────────────
      // No free-text query, but at least one filter is set (e.g. the study
      // panel's "Search this verse on lets.church" link → `?bibleRefs=[...]`).
      // Run a plain filtered query — no embedding, RRF, relevance gate, or
      // channel carousel — so the facet actually applies. Newest-first by
      // default (relevance is undefined without a query); the UI date sort still
      // wins. Facets are computed over the filtered set so the sidebar works.
      if (q.trim().length === 0) {
        const hasFilter = Boolean(
          channelIds ||
          bibleRefs ||
          bibleBooks ||
          speakers ||
          languages ||
          (publishedAt && (publishedAt.gte || publishedAt.lte)),
        );
        if (!hasFilter) {
          // Nothing to search on (the UI shows trending here); guard defensively.
          return {
            items: [],
            mediaCount: 0,
            channels: [],
            facetedChannels: [],
            facetedSpeakers: [],
            facetedVerses: [],
            facetedYears: [],
            facetedLanguages: [],
            nextCursor: null,
            searchLogId: null,
            receipt: null,
          };
        }

        const [filtered, facets] = await searchOpenSearch(() =>
          Promise.all([
            runMediaFilterSearch({
              channelIds,
              publishedAt,
              bibleRefs,
              bibleBooks,
              speakers,
              languages,
              from: cursor,
              size: limit,
              sort: hybridSort ?? [{ publishedAt: 'desc' }],
            }),
            cursor === 0
              ? runMediaFacets({
                  lexicalText: '',
                  channelIds,
                  publishedAt,
                  bibleRefs,
                  bibleBooks,
                  speakers,
                  languages,
                  // Unused for a filter-only facet body; satisfies the arg type.
                  queryVector: [],
                }).catch(() => null)
              : Promise.resolve(null),
          ]),
        );

        const uploadIds = filtered.hits.map((h) => h._id);
        // For a verse facet, surface the transcript paragraphs that actually
        // cite the verse (the "why this matched" grounding — OpenSearch can't
        // produce these since `bibleRefs` is a doc-level rollup).
        const segmentsByUploadId = bibleRefs
          ? await getVerseParagraphsByUpload(uploadIds, bibleRefs)
          : undefined;
        const [items, facetedChannels] = await Promise.all([
          hydrateUploads(uploadIds, segmentsByUploadId),
          hydrateChannelsForDisplay((facets?.channels ?? []).map((b) => b.key)),
        ]);

        const nextCursor =
          items.length === limit && cursor + limit < MEDIA_SEARCH_MAX_CANDIDATES
            ? cursor + limit
            : null;

        return {
          items,
          mediaCount: filtered.total,
          // No query text → no channel-name carousel.
          channels: [],
          facetedChannels,
          facetedSpeakers: (facets?.speakers ?? []).map((b) => ({
            name: b.key,
            count: b.doc_count,
          })),
          facetedVerses: (facets?.verses ?? []).map((b) => ({
            ref: b.key,
            label: formatVerseRef(b.key),
            count: b.doc_count,
          })),
          facetedYears: (facets?.years ?? []).map((b) => ({
            year: b.year,
            count: b.doc_count,
          })),
          facetedLanguages: toLanguageFacet(facets?.languages),
          nextCursor,
          searchLogId: null,
          receipt: null,
        };
      }

      // Quoted phrases drive `match_phrase` boosts in the retriever. Prefer
      // explicit input quotes; otherwise extract them deterministically from the
      // raw query (stable across pages, no LLM dependency).
      const quoteList =
        quotes && quotes.length > 0 ? quotes : extractQuotedPhrases(q);

      // Deep (semantic-fallback) pass: embed the query so `runMediaHybridSearch`
      // takes the full hybrid path (doc-summary kNN + exact-cosine rerank),
      // surfacing media the BM25 `minimum_should_match` gate rejected. Warm from
      // the shared query-embed cache (the search bar / answer panel usually
      // warmed it already). If the embed fails, degrade to the lexical path
      // (queryVector stays null) rather than erroring the whole search. A rate
      // limit refusal still refuses it.
      const queryVector =
        deep && q.trim().length > 0
          ? await getQueryEmbeddingCached(
              q,
              'searchDeepFallback',
              chargeEmbedding,
            ).catch((err: unknown) => {
              if (err instanceof TRPCError) throw err;
              return null;
            })
          : null;

      // Instant results are LEXICAL (BM25) only — no query embed, no doc-summary
      // kNN, no cosine rerank, and no kNN relevance probe. The query's semantics
      // are served by the AI overview (the answer panel embeds + digs on its own,
      // in parallel), so paying for kNN here too was redundant: it added ~800 ms
      // warm plus the cold faiss-graph tail to every navigation for signal the
      // overview already provides. BM25's `minimum_should_match` is the relevance
      // gate now (no lexical match → no results). The structured LLM parse +
      // related searches stay decoupled in `searchMeta`.
      const [hybrid, facets, channelsRaw] = await searchOpenSearch(() =>
        Promise.all([
          runMediaHybridSearch({
            lexicalText: q,
            quotes: quoteList,
            channelIds,
            publishedAt,
            bibleRefs,
            bibleBooks,
            speakers,
            languages,
            from: cursor,
            size: limit,
            sort: hybridSort,
            // Present only on the deep fallback pass → hybrid path; null keeps the
            // instant list a pure-BM25 query (no embed, no kNN, no cold-graph tail).
            queryVector: queryVector ?? undefined,
            // Nested inner_hits materialize paragraph sources on the OpenSearch
            // heap. Keep the eager page bounded; more transcript context can be
            // loaded from the media page without multiplying every search cost.
            innerHitsSize: 3,
            knnInnerHitsSize: 1,
          }),
          // All facet lists (channels, speakers, verses, years) with leave-one-out
          // scoping: each facet drops its OWN selection but respects the others, so
          // (e.g.) scoping to a channel narrows the speaker/verse/year facets to that
          // channel while the channel facet still lists alternatives. Every offered
          // option is guaranteed to return results when combined with the current
          // selections. The result set is still the AND of all selections (the main
          // lexical query above). Only page 0 consumes the facets, so skip on later
          // pages. Facets are computed lexically (BM25 min_score floor) — no vector.
          cursor === 0
            ? runMediaFacets({
                lexicalText: q,
                quotes: quoteList,
                channelIds,
                publishedAt,
                bibleRefs,
                bibleBooks,
                speakers,
                languages,
              }).catch(() => null)
            : Promise.resolve(null),
          osMsearch(msearchChannels(q, 0, 10)),
        ]),
      );

      const channelFacetBuckets = facets?.channels ?? [];
      const speakerFacetBuckets = facets?.speakers ?? [];
      const verseFacetBuckets = facets?.verses ?? [];
      const yearFacetBuckets = facets?.years ?? [];

      const mediaCount = hybrid.total;
      // Ranking (incl. the phrase-proximity boost for quoted + multi-word
      // queries) lives entirely in the OpenSearch hybrid query — no Node-side
      // re-rank — so the order here is already final.
      const uploadIds = hybrid.hits.map((h) => h._id);

      const segmentsByUploadId = new Map<string, MediaSegment[]>();
      for (const hit of hybrid.hits) {
        segmentsByUploadId.set(
          hit._id,
          mergeParagraphSnippets(hit, escapeHtml, undefined, q),
        );
      }

      const facetBuckets = channelFacetBuckets;
      // Speaker facet rows: resolved name (filter value + label) + doc_count,
      // most-frequent first (doc_count order from OpenSearch).
      const facetedSpeakers = speakerFacetBuckets.map((b) => ({
        name: b.key,
        count: b.doc_count,
      }));
      // Verse facet rows: token (for the filter) + human label (for display) +
      // doc_count. Already doc_count-ordered by OpenSearch (most-cited first).
      const facetedVerses = verseFacetBuckets.map((b) => ({
        ref: b.key,
        label: formatVerseRef(b.key),
        count: b.doc_count,
      }));
      // Year facet rows: the year string + real per-year count (date_histogram,
      // newest-first). Drives the absolute-year options in the Date facet.
      const facetedYears = yearFacetBuckets.map((b) => ({
        year: b.year,
        count: b.doc_count,
      }));
      const carouselIds =
        MSearchResponseSchema.parse(channelsRaw)
          .responses[0]?.hits.hits.filter((h) => h._index === CHANNEL_INDEX)
          .map((h) => h._id) ?? [];

      const [items, facetedChannels, channels] = await Promise.all([
        hydrateUploads(uploadIds, segmentsByUploadId),
        hydrateChannelsForDisplay(facetBuckets.map((b) => b.key)),
        hydrateChannelsForDisplay(carouselIds),
      ]);

      // Log the search (initial page only, skip for admins inspecting logs).
      // The row id is handed back so the answer route can append the final
      // answer to this same row's params (see ai/search-answer.server.ts).
      let searchLogId: string | null = null;
      try {
        const isAdmin = ctx.session?.appUser?.role === 'ADMIN';
        // The deep fallback re-runs the SAME user query; the lexical pass already
        // logged it, so skip logging here to avoid a duplicate row.
        if (
          q.trim().length > 0 &&
          cursor === 0 &&
          !deep &&
          !(skipLogging && isAdmin)
        ) {
          const [row] = await db
            .insert(SearchLogEntry)
            .values({
              query: q,
              params: {
                mode: 'hybrid',
                channelIds: channelIds ?? [],
                quotes: quoteList,
                dateGte: dateGte ?? null,
                dateLte: dateLte ?? null,
                bibleRefs: bibleRefs ?? [],
                bibleBooks: bibleBooks ?? [],
                speakers: speakers ?? [],
                languages: languages ?? [],
                limit,
                cursor,
                // The structured LLM parse (questions, speakers, keywords,
                // dates, …) is merged in out-of-band by `searchMeta` once it
                // resolves — see that procedure.
              },
              appUserId: ctx.session?.appUserId ?? null,
              mediaCount,
              transcriptCount: 0,
              channelCount: channels.length,
            })
            .returning({ id: SearchLogEntry.id });
          searchLogId = row?.id ?? null;
        }
      } catch (error) {
        moduleLogger.error(
          {
            context: {
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to log hybrid search',
        );
      }

      const receipt =
        items.length === 0 ||
        (skipLogging && ctx.session?.appUser?.role === 'ADMIN')
          ? null
          : await signSearchReceipt(
              q,
              items.map((item) => ({
                uploadId: item.id,
                segments: item.segments.map((segment) => ({
                  startSeconds: segment.start / 1000,
                  endSeconds: segment.end / 1000,
                })),
              })),
            );

      const nextCursor =
        items.length === limit && cursor + limit < MEDIA_SEARCH_MAX_CANDIDATES
          ? cursor + limit
          : null;

      return {
        items,
        mediaCount,
        channels,
        facetedChannels,
        facetedSpeakers,
        facetedVerses,
        facetedYears,
        facetedLanguages: toLanguageFacet(facets?.languages),
        nextCursor,
        searchLogId,
        /** For `recordShown`, once these results are on screen. */
        receipt,
      };
    }),

  // Count results someone is looking at, for channel analytics.
  recordShown: publicProcedure
    .input(
      z.object({
        searchLogId: z.uuid(),
        // A page of 20 results, each with a few passages, is about 4 kB.
        receipt: z.string().max(64_000),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await recordShownResults({
        ...input,
        headers: ctx.req.headers,
        appUserId: ctx.session?.appUserId,
      });
      return null;
    }),

  // Sidebar/answer metadata for a query: the structured LLM parse (questions →
  // answer-panel decision, speakers → notice, channels/dates → filter
  // suggestions) and nano-generated related searches. Split out of
  // `hybridSearch` so retrieval never blocks on these (slower) LLM calls — the
  // client fetches this in parallel and the results render the moment retrieval
  // returns. Both LLM calls are Valkey-cached, so this is cheap on repeats.
  searchMeta: publicProcedure
    .input(searchMetaSchema)
    .query(async ({ input, ctx }) => {
      const { q, searchLogId, facetChannels, facetSpeakers } = input;

      // Facets are doc_count-ordered; only the top few dominant channels are
      // plausible "you're looking for this channel" suggestions, and capping
      // keeps the parser prompt + its cache key bounded.
      const candidates = (facetChannels ?? []).slice(0, MAX_CANDIDATE_CHANNELS);
      const beforeGenerate = await admitSearchModelRequest(
        ctx,
        'search-meta',
        searchModelResourceId('search-meta', q, {
          channels: candidates.map((candidate) => candidate.name),
        }),
      );

      const [parsed, relatedSearches] = await Promise.all([
        parseSearchQuery(q, {
          candidateChannels: candidates.map((c) => c.name),
          beforeGenerate,
        }),
        // Rejects only when `beforeGenerate` refuses.
        generateRelatedSearches(q, beforeGenerate),
      ]);

      // Ground the suggestion: keep only parser-picked channels that map (by
      // normalized name) back to a real candidate, carrying its slug. The parser
      // is told to echo candidate names verbatim, so this is a direct lookup —
      // no extra OpenSearch round-trip.
      const candidateByName = new Map(
        candidates.map((c) => [c.name.trim().toLowerCase(), c]),
      );
      const matchedChannels: Array<{ slug: string; name: string }> = [];
      const seenSlugs = new Set<string>();
      for (const name of parsed.channels) {
        const candidate = candidateByName.get(name.trim().toLowerCase());
        if (candidate && !seenSlugs.has(candidate.slug)) {
          seenSlugs.add(candidate.slug);
          matchedChannels.push({ slug: candidate.slug, name: candidate.name });
        }
      }

      // Ground the parser's extracted speaker names against the speaker facet:
      // a parsed name that maps (normalized) to a real, filterable speaker is
      // offered as a click-to-apply speaker-facet suggestion (carrying the
      // canonical facet name as the filter value).
      const speakerByName = new Map(
        (facetSpeakers ?? []).map((n) => [n.trim().toLowerCase(), n]),
      );
      const matchedSpeakers: string[] = [];
      const seenSpeakers = new Set<string>();
      for (const name of parsed.speakers) {
        const canonical = speakerByName.get(name.trim().toLowerCase());
        if (canonical && !seenSpeakers.has(canonical)) {
          seenSpeakers.add(canonical);
          matchedSpeakers.push(canonical);
        }
      }

      // Best-effort: attach the structured parse to this search's log row.
      // No-op when there's no row id (logging skipped, or pagination).
      if (searchLogId) {
        try {
          await db
            .update(SearchLogEntry)
            .set({
              params: sql`${SearchLogEntry.params} || ${JSON.stringify({ parsed })}::jsonb`,
            })
            .where(eq(SearchLogEntry.id, searchLogId));
        } catch (error) {
          moduleLogger.warn(
            {
              context: {
                error: error instanceof Error ? error.message : String(error),
              },
            },
            'Failed to attach parse to search log',
          );
        }
      }

      return {
        relatedSearches,
        parsed: {
          questions: parsed.questions,
          speakers: parsed.speakers,
          // Parsed speaker names that resolve to a real, filterable speaker —
          // sparkled in the speaker facet as click-to-apply suggestions.
          matchedSpeakers,
          // Real facet channels the parser judged the query to be seeking —
          // offered as click-to-apply channel-filter suggestions.
          matchedChannels,
          // Date suggestion: a current-period bucket ("this week" → the facet
          // bucket), or an absolute range with an optional relative label
          // ("past month", "since 2020"). Null when no time bound was implied.
          dateRange: parsed.dateRange,
          dates: parsed.dates,
          dateLabel: parsed.dateLabel,
        },
      };
    }),

  // Speculative query embed: the search bar fires this (debounced) on a typing
  // pause so the ~226 ms embed happens WHILE the user is still typing, not as a
  // blocking prefix to retrieval on submit. Fire-and-forget — the vector lands
  // in the warm-embed cache keyed by the normalized query, and `hybridSearch`
  // (and the answer agent) read it from there. Only warms natural-language-ish
  // queries (`shouldWarmEmbed`) so we don't burn an embed per keystroke of a
  // navigational search. Never throws — an embed/cache hiccup just means the
  // vector is cold on submit (today's behavior). See docs/agentic-search-overview.md.
  warmEmbed: publicProcedure
    .input(warmEmbedSchema)
    .mutation(async ({ input, ctx }) => {
      const q = input.q.trim();
      if (!shouldWarmEmbed(q)) return { warmed: false };
      const beforeGenerate = await admitSearchModelRequest(
        ctx,
        'search-warm-embed',
        searchModelResourceId('search-warm-embed', q),
      );
      try {
        await getQueryEmbeddingCached(
          q,
          'searchEmbedQueryWarm',
          beforeGenerate,
        );
        return { warmed: true };
      } catch (err) {
        if (err instanceof TRPCError) throw err;
        moduleLogger.warn(
          {
            context: {
              error: err instanceof Error ? err.message : String(err),
            },
          },
          'warmEmbed failed (query will embed on submit)',
        );
        return { warmed: false };
      }
    }),

  // Powers the whole search-bar command palette from ONE OpenSearch query (see
  // `suggestMediaPalette`): left-column title suggestions + right-column facets
  // (channels / speakers / books / verses / years). Public, so logged-out users
  // get it too. Best-effort: any failure resolves to empty so the bar never
  // breaks. (Popular/trending queries — a moderated, hourly-generated list — will
  // slot in here later for the empty-`q` zero-state; see docs/search-scaling-guide.md.)
  suggest: publicProcedure
    .input(z.object({ q: z.string() }))
    .query(async ({ input, ctx }) => {
      const empty: SuggestResult = { titles: [], facetGroups: [] };
      const trimmed = input.q.trim().slice(0, MAX_SUGGEST_CHARS);
      if (!trimmed) return empty;

      try {
        // Over-fetch (perGroup) so the relevance reorder has candidates beyond the
        // top-by-count; rank against the typed query, then trim to the display cap.
        const { signal } = ctx.req;
        const run = () =>
          searchForVisitor(signal, () =>
            suggestMediaPalette({
              query: trimmed,
              titleSize: 6,
              perGroup: 15,
            }),
          );
        const palette = await (ctx.session
          ? run()
          : suggestGate.run(signal, run));
        const cap = 6;
        // Single batched Postgres read resolves all channel buckets to slug/name/avatar.
        const groups: SuggestFacetGroup[] = [
          {
            kind: 'channels',
            title: 'Channels',
            rows: rankFacetsByQuery(
              await hydrateFacetChannels(palette.channels),
              trimmed,
              (c) => c.name,
            )
              .slice(0, cap)
              .map((c) => ({
                value: c.slug,
                label: c.name,
                count: c.count,
                avatarUrl: c.avatarUrl,
              })),
          },
          {
            kind: 'speakers',
            title: 'Speakers',
            rows: rankFacetsByQuery(
              palette.speakers.map((b) => ({ name: b.key, count: b.count })),
              trimmed,
              (s) => s.name,
            )
              .slice(0, cap)
              .map((s) => ({
                value: s.name,
                label: s.name,
                count: s.count,
                avatarUrl: null,
              })),
          },
          {
            kind: 'scripture',
            title: 'Scripture',
            rows: rankFacetsByQuery(
              palette.books.map((b) => ({
                book: b.key,
                label: bibleBookName(b.key),
                count: b.count,
              })),
              trimmed,
              (b) => b.label,
            )
              .slice(0, cap)
              .map((b) => ({
                value: b.book,
                label: b.label,
                count: b.count,
                avatarUrl: null,
              })),
          },
          {
            kind: 'verses',
            title: 'Verses',
            rows: rankFacetsByQuery(
              palette.verses.map((b) => ({
                ref: b.key,
                label: formatVerseRef(b.key),
                count: b.count,
              })),
              trimmed,
              (v) => v.label,
            )
              .slice(0, cap)
              .map((v) => ({
                value: v.ref,
                label: v.label,
                count: v.count,
                avatarUrl: null,
              })),
          },
          {
            kind: 'year',
            title: 'Year',
            rows: rankFacetsByQuery(
              palette.years.map((y) => ({ year: y.year, count: y.count })),
              trimmed,
              (y) => y.year,
            )
              .slice(0, cap)
              .map((y) => ({
                value: y.year,
                label: y.year,
                count: y.count,
                avatarUrl: null,
              })),
          },
          {
            kind: 'languages',
            title: 'Language',
            // Library-wide language buckets, kept only when the typed text
            // names the language ("swedish") or is its code ("sv").
            rows: rankFacetsByQuery(
              palette.languages
                .map((b) => ({
                  code: b.key,
                  label: languageName(b.key),
                  count: b.count,
                }))
                .filter((l) => queryNamesLanguage(trimmed, l.code, l.label)),
              trimmed,
              (l) => l.label,
            )
              .slice(0, cap)
              .map((l) => ({
                value: l.code,
                label: l.label,
                count: l.count,
                avatarUrl: null,
              })),
          },
        ];
        // Order the groups by their best (already top-ranked) row's match to the
        // query, so the most relevant group leads (Verses for "matthew 10:8",
        // Channels for an exact channel name). Stable: equal-scored groups keep
        // the default Channels → Speakers → Scripture → Verses → Year → Language
        // order.
        const facetGroups = groups
          .filter((g) => g.rows.length > 0)
          .sort(
            (a, b) =>
              facetMatchScore(b.rows[0].label, trimmed) -
              facetMatchScore(a.rows[0].label, trimmed),
          );
        return { titles: palette.titles, facetGroups } satisfies SuggestResult;
      } catch (error) {
        // Busy isn't the same as no matches: callers would take it for an answer.
        if (error instanceof TRPCError) throw error;
        moduleLogger.warn(
          {
            context: {
              error: error instanceof Error ? error.message : String(error),
              q: trimmed,
            },
          },
          'Search suggestions failed',
        );
        return empty;
      }
    }),

  // Grounded, Grok-style query suggestions for the palette's left column. Fired
  // alongside `suggest` (the client passes back a compact slice of the facets
  // `suggest` just returned as grounding), so it's a separate, non-blocking
  // procedure: the OS palette renders instantly and these fill in when nano
  // responds. Best-effort, cached — failure / empty `q` → no suggestions.
  suggestQueries: publicProcedure
    .input(suggestQueriesSchema)
    .query(async ({ input, ctx }): Promise<{ suggestions: string[] }> => {
      const trimmed = input.q.trim();
      if (!trimmed) return { suggestions: [] };
      const context = input.context ?? {};
      const beforeGenerate = await admitSearchModelRequest(
        ctx,
        'search-suggest',
        searchModelResourceId('search-suggest', trimmed, {
          titles: context.titles ?? [],
          channels: context.channels ?? [],
          speakers: context.speakers ?? [],
          books: context.books ?? [],
        }),
      );
      const suggestions = await generateQuerySuggestions(
        trimmed,
        context satisfies SuggestContext,
        beforeGenerate,
      );
      return { suggestions };
    }),

  getRecentSearches: authProcedure.query(async ({ ctx }) => {
    // Use SQL-style query for distinct on query field
    const recentSearches = await db.query.SearchLogEntry.findMany({
      where: (t, { eq, isNull, and }) =>
        and(eq(t.appUserId, ctx.session.appUserId), isNull(t.userDeletedAt)),
      columns: {
        query: true,
        createdAt: true,
      },
      orderBy: (t, { desc }) => desc(t.createdAt),
      limit: 100, // Fetch more to deduplicate in JS
    });

    // Deduplicate by query, keeping the most recent entry for each query
    const seenQueries = new Set<string>();
    const deduplicated = recentSearches.filter((entry) => {
      if (seenQueries.has(entry.query)) return false;
      seenQueries.add(entry.query);
      return true;
    });

    const result = deduplicated.slice(0, 10);

    moduleLogger.info(
      {
        context: {
          userId: ctx.session.appUserId,
          searchCount: result.length,
        },
      },
      'Retrieved recent searches',
    );

    // Map createdAt to searchedAt for the API response
    return result.map((entry) => ({
      query: entry.query,
      searchedAt: entry.createdAt,
    }));
  }),

  deleteRecentSearch: authProcedure
    .input(
      z.object({
        query: z.string(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const result = await db
        .update(SearchLogEntry)
        .set({
          userDeletedAt: new Date(),
        })
        .where(
          and(
            eq(SearchLogEntry.appUserId, ctx.session.appUserId),
            eq(SearchLogEntry.query, input.query),
          ),
        )
        .returning();

      moduleLogger.info(
        {
          context: {
            userId: ctx.session.appUserId,
            query: input.query,
            entriesDeleted: result.length,
          },
        },
        'Deleted recent search',
      );

      return { success: true };
    }),
};
