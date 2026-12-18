import { db } from '@letschurch/db';
import { getGrowth, getGrowthSeries } from '@letschurch/db/site-stats';
import { TRPCError } from '@trpc/server';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';

import { IncomingIdSchema, OutgoingIdSchema } from '@/schemas/common';
import {
  ANALYTICS_RANGES,
  type AnalyticsRange,
  fillSeries,
  fillTimeline,
  MIN_HEATMAP_PLAYS,
  MIN_RETENTION_PLAYS,
  MIN_TERM_SEARCHERS,
  type RangeBounds,
  rangeBounds,
  pickupParts,
  playableSeconds,
  type TimelinePart,
  timelinePartSeconds,
  topParts,
} from '@/util/analytics';
import type { TrafficSource } from '@/util/traffic-source';

import { authProcedure, router } from '../../trpc';
import { channelAdminProcedure } from './channels';

const adminProcedure = authProcedure.use(async ({ ctx, next }) => {
  if (!ctx.isSiteAdmin) throw new TRPCError({ code: 'FORBIDDEN' });
  return next();
});

const PLAYED = sql`v.is_play`;
const WATCHED = sql`(v.played_seconds + v.live_seconds)`;

const rangeInput = z.object({
  range: z.enum(ANALYTICS_RANGES).default('90d'),
});

async function rows<T extends Record<string, unknown>>(
  query: SQL,
): Promise<T[]> {
  return (await db.execute(query)).rows as T[];
}

async function one<T extends Record<string, unknown>>(query: SQL): Promise<T> {
  const [row] = await rows<T>(query);
  if (!row) throw new Error('Expected a row');
  return row;
}

// created_at is a timestamp without a time zone, in UTC.
const at = (date: Date) => sql`${date.toISOString().slice(0, -1)}::timestamp`;
const since = (column: SQL, start: Date | null) =>
  start ? sql`${column} >= ${at(start)}` : sql`true`;
const unitOf = ({ unit }: RangeBounds) => sql.raw(`'${unit}'`);

/** Which uploads (`r`) the numbers are about. */
type Scope = { channelId: string } | { uploadId: string } | 'site';
function inScope(scope: Scope): SQL {
  if (scope === 'site') return sql`r.deleted_at IS NULL`;
  return 'uploadId' in scope
    ? sql`r.id = ${scope.uploadId} AND r.deleted_at IS NULL`
    : sql`r.channel_id = ${scope.channelId} AND r.deleted_at IS NULL`;
}

type Totals = {
  plays: number;
  watchSeconds: number;
  embedPlays: number;
  timestampPlays: number;
  /** Leaves out people who only watched it live. */
  recordingPlays: number;
};

async function getTotals(scope: Scope, bounds: RangeBounds) {
  const { start, previousStart } = bounds;
  const sums = (during: SQL) => sql`
    json_build_object(
      'plays', count(*) FILTER (WHERE ${during}),
      'watchSeconds', coalesce(sum(${WATCHED}) FILTER (WHERE ${during}), 0),
      'embedPlays', count(*) FILTER (WHERE ${during} AND v.source = 'EMBED'),
      'timestampPlays', count(*) FILTER (WHERE ${during} AND v.start_second > 0),
      'recordingPlays', count(*) FILTER (WHERE ${during} AND v.played_seconds > 0)
    )`;
  const { current, previous } = await one<{
    current: Totals;
    previous: Totals;
  }>(sql`
    SELECT
      ${sums(since(sql`v.created_at`, start))} AS current,
      ${sums(start ? sql`v.created_at < ${at(start)}` : sql`false`)} AS previous
    FROM upload_view v JOIN upload_record r ON r.id = v.upload_record_id
    WHERE ${inScope(scope)} AND ${PLAYED}
      AND ${since(sql`v.created_at`, previousStart)}
  `);
  return { current, previous: previousStart ? previous : null };
}

async function getSeries(scope: Scope, bounds: RangeBounds, now: Date) {
  const series = await rows<{
    date: string;
    plays: number;
    watchSeconds: number;
  }>(sql`
    SELECT to_char(date_trunc(${unitOf(bounds)}, v.created_at), 'YYYY-MM-DD') AS date,
      count(*)::int AS plays, sum(${WATCHED})::int AS "watchSeconds"
    FROM upload_view v JOIN upload_record r ON r.id = v.upload_record_id
    WHERE ${inScope(scope)} AND ${PLAYED}
      AND ${since(sql`v.created_at`, bounds.start)}
    GROUP BY 1 ORDER BY 1
  `);
  return fillSeries(series, bounds, now, { plays: 0, watchSeconds: 0 });
}

async function getTraffic(scope: Scope, { start }: RangeBounds) {
  const [sources, hosts] = await Promise.all([
    rows<{ source: TrafficSource; plays: number }>(sql`
      SELECT v.traffic_source AS source, count(*)::int AS plays
      FROM upload_view v JOIN upload_record r ON r.id = v.upload_record_id
      WHERE ${inScope(scope)} AND ${PLAYED} AND v.traffic_source IS NOT NULL
        AND ${since(sql`v.created_at`, start)}
      GROUP BY 1 ORDER BY 2 DESC, 1
    `),
    rows<{ host: string; plays: number }>(sql`
      SELECT v.referrer_host AS host, count(*)::int AS plays
      FROM upload_view v JOIN upload_record r ON r.id = v.upload_record_id
      WHERE ${inScope(scope)} AND ${PLAYED} AND v.referrer_host IS NOT NULL
        AND ${since(sql`v.created_at`, start)}
      GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 10
    `),
  ]);
  return { sources, hosts };
}

async function getDownloads(scope: Scope, { start }: RangeBounds) {
  return one<{ podcast: number; audio: number; video: number }>(sql`
    SELECT count(*) FILTER (WHERE d.kind = 'PODCAST')::int AS podcast,
      count(*) FILTER (WHERE d.kind = 'AUDIO')::int AS audio,
      count(*) FILTER (WHERE d.kind = 'VIDEO')::int AS video
    FROM upload_download d JOIN upload_record r ON r.id = d.upload_record_id
    WHERE ${inScope(scope)} AND ${since(sql`d.created_at`, start)}
  `);
}

async function getSearchTotals(scope: Scope, { start }: RangeBounds) {
  return one<{ results: number; answers: number; plays: number }>(sql`
    SELECT
      (SELECT count(*)::int
        FROM search_impression i JOIN upload_record r ON r.id = i.upload_record_id
        WHERE ${inScope(scope)} AND i.surface = 'RESULTS'
          AND ${since(sql`i.created_at`, start)}) AS results,
      (SELECT count(*)::int
        FROM search_impression i JOIN upload_record r ON r.id = i.upload_record_id
        WHERE ${inScope(scope)} AND i.surface = 'ANSWER'
          AND ${since(sql`i.created_at`, start)}) AS answers,
      (SELECT count(*)::int
        FROM upload_view v JOIN upload_record r ON r.id = v.upload_record_id
        WHERE ${inScope(scope)} AND ${PLAYED} AND v.traffic_source = 'SEARCH'
          AND ${since(sql`v.created_at`, start)}) AS plays
  `);
}

/**
 * What people searched for when these uploads turned up. Searches can be
 * personal, so a term is only shown once several people have used it, and the
 * rest are just counted.
 */
async function getSearchTerms(scope: Scope, { start }: RangeBounds) {
  // One searcher per search, though scrolling through its results on the move
  // can give them several ids.
  const terms = sql`
    SELECT term, count(*)::int AS searches,
      count(DISTINCT searcher)::int AS searchers
    FROM (
      SELECT lower(regexp_replace(btrim(l.query), '\\s+', ' ', 'g')) AS term,
        coalesce(l.app_user_id::text, min(i.searcher_hash)::text) AS searcher
      FROM search_impression i
      JOIN upload_record r ON r.id = i.upload_record_id
      JOIN search_log_entry l ON l.id = i.search_log_entry_id
      WHERE ${inScope(scope)} AND l.user_deleted_at IS NULL
        AND ${since(sql`i.created_at`, start)}
      GROUP BY l.id
    ) s
    GROUP BY 1
  `;
  const [shown, { hidden }] = await Promise.all([
    rows<{ term: string; searches: number }>(sql`
      SELECT term, searches FROM (${terms}) t
      WHERE searchers >= ${MIN_TERM_SEARCHERS}
      ORDER BY searches DESC, term LIMIT 20
    `),
    one<{ hidden: number }>(sql`
      SELECT count(*)::int AS hidden FROM (${terms}) t
      WHERE searchers < ${MIN_TERM_SEARCHERS}
    `),
  ]);
  return { shown, hidden };
}

async function getTopUploads(scope: Scope, { start }: RangeBounds) {
  return rows<{
    id: string;
    channelId: string;
    channelName: string;
    title: string | null;
    plays: number;
    watchSeconds: number;
  }>(sql`
    SELECT r.id, r.title, c.id AS "channelId", c.name AS "channelName",
      t.plays, t.watch_seconds AS "watchSeconds"
    FROM (
      SELECT r.id, count(*)::int AS plays,
        sum(${WATCHED})::int AS watch_seconds
      FROM upload_view v JOIN upload_record r ON r.id = v.upload_record_id
      WHERE ${inScope(scope)} AND ${PLAYED}
        AND ${since(sql`v.created_at`, start)}
      GROUP BY 1 ORDER BY 2 DESC, 3 DESC LIMIT 10
    ) t
    JOIN upload_record r ON r.id = t.id JOIN channel c ON c.id = r.channel_id
    ORDER BY t.plays DESC, t.watch_seconds DESC
  `);
}

/** Everything the channel and site-wide pages share. */
async function getOverview(scope: Scope, range: AnalyticsRange, now: Date) {
  const bounds = rangeBounds(range, now);
  const [totals, series, traffic, downloads, search, topUploads] =
    await Promise.all([
      getTotals(scope, bounds),
      getSeries(scope, bounds, now),
      getTraffic(scope, bounds),
      getDownloads(scope, bounds),
      getSearchTotals(scope, bounds),
      getTopUploads(scope, bounds),
    ]);
  return {
    unit: bounds.unit,
    totals,
    series,
    traffic,
    downloads,
    search,
    topUploads,
  };
}

/** What's being said at each of these times. */
async function withTranscript(uploadId: string, parts: TimelinePart[]) {
  const moments = await Promise.all(
    parts.map(async (part) => {
      const paragraph = await db.query.TranscriptParagraph.findFirst({
        columns: { id: true, text: true },
        where: (t, { and, eq, gt, lt }) =>
          and(
            eq(t.uploadRecordId, uploadId),
            lt(t.start, part.endSeconds),
            gt(t.end, part.startSeconds),
          ),
        // The one that takes up most of this part, not the tail of the one before.
        orderBy: (t, { asc, sql: q }) => [
          q`least(${t.end}, ${part.endSeconds}) - greatest(${t.start}, ${part.startSeconds}) DESC`,
          asc(t.order),
        ],
      });
      return { part, paragraph };
    }),
  );
  return (
    moments
      // Parts of one long paragraph would all read the same: keep the best.
      .filter(
        ({ paragraph }, index) =>
          !paragraph ||
          moments.findIndex((m) => m.paragraph?.id === paragraph.id) === index,
      )
      .map(({ part, paragraph }) => {
        const text = paragraph?.text.trim() ?? null;
        return {
          ...part,
          text:
            text && text.length > 160
              ? `${text.slice(0, 160).replace(/[^\p{L}\p{N}]*\s\S*$/u, '')}…`
              : text,
        };
      })
  );
}

export const analyticsRouter = router({
  getChannel: channelAdminProcedure
    .input(rangeInput)
    .query(async ({ input }) => {
      const now = new Date();
      const bounds = rangeBounds(input.range, now);
      const scope = { channelId: input.channelId };
      const [overview, terms, subscribers, channel] = await Promise.all([
        getOverview(scope, input.range, now),
        getSearchTerms(scope, bounds),
        one<{ total: number; gained: number; lost: number }>(sql`
          SELECT
            (SELECT count(*)::int FROM channel_subscription
              WHERE channel_id = ${input.channelId}) AS total,
            count(*) FILTER (WHERE kind = 'SUBSCRIBED')::int AS gained,
            count(*) FILTER (WHERE kind = 'UNSUBSCRIBED')::int AS lost
          FROM channel_subscription_event
          WHERE channel_id = ${input.channelId}
            AND ${since(sql`created_at`, bounds.start)}
        `),
        db.query.Channel.findFirst({
          columns: { name: true },
          where: (t, { eq }) => eq(t.id, input.channelId),
        }),
      ]);
      if (!channel) throw new TRPCError({ code: 'NOT_FOUND' });
      return { ...overview, terms, subscribers, channelName: channel.name };
    }),

  getUpload: channelAdminProcedure
    .input(rangeInput.extend({ uploadId: IncomingIdSchema }))
    .query(async ({ input }) => {
      // The caller administers the channel they named, so the upload has to be
      // in it.
      const upload = await db.query.UploadRecord.findFirst({
        columns: { id: true, title: true, lengthSeconds: true },
        where: (t, { and, eq, isNull }) =>
          and(
            eq(t.id, input.uploadId),
            eq(t.channelId, input.channelId),
            isNull(t.deletedAt),
          ),
      });
      if (!upload) throw new TRPCError({ code: 'NOT_FOUND' });

      const now = new Date();
      const bounds = rangeBounds(input.range, now);
      const scope = { uploadId: upload.id };
      const length = upload.lengthSeconds ?? 0;
      const width = timelinePartSeconds(length);
      // Segments come from the transcript and can run past the end.
      const lastPart = Math.max(
        0,
        Math.ceil(playableSeconds(length) / width) - 1,
      );

      const [
        totals,
        series,
        traffic,
        downloads,
        search,
        terms,
        playedRows,
        searchedRows,
      ] = await Promise.all([
        getTotals(scope, bounds),
        getSeries(scope, bounds, now),
        getTraffic(scope, bounds),
        getDownloads(scope, bounds),
        getSearchTotals(scope, bounds),
        getSearchTerms(scope, bounds),
        rows<{ part: number; value: number }>(sql`
          SELECT s.second / ${width}::int AS part, count(*)::int AS value
          FROM upload_view v
          JOIN upload_view_second s
            ON s.upload_record_id = v.upload_record_id
            AND s.view_hash = v.view_hash
          WHERE v.upload_record_id = ${upload.id} AND ${PLAYED}
            AND ${since(sql`v.created_at`, bounds.start)}
            AND s.second < ${playableSeconds(length)}::int
          GROUP BY 1
        `),
        rows<{ part: number; value: number }>(sql`
          SELECT part, count(DISTINCT i.id)::int AS value
          FROM search_impression i
          CROSS JOIN LATERAL unnest(i.segment_starts, i.segment_ends)
            AS g(first, last)
          CROSS JOIN LATERAL generate_series(
            g.first / ${width}::int,
            least(g.last / ${width}::int, ${lastPart}::int)
          ) AS part
          WHERE i.upload_record_id = ${upload.id}
            AND ${since(sql`i.created_at`, bounds.start)}
          GROUP BY 1
        `),
      ]);

      const { recordingPlays: plays } = totals.current;
      const played =
        length > 0 && plays >= MIN_HEATMAP_PLAYS
          ? fillTimeline(playedRows, length, { perSecond: true })
          : null;
      const searched =
        length > 0 && searchedRows.length > 0
          ? fillTimeline(searchedRows, length)
          : null;
      const [playedMoments, searchedMoments] = await Promise.all([
        withTranscript(upload.id, pickupParts(played ?? [], 5)),
        withTranscript(upload.id, topParts(searched ?? [], 5)),
      ]);

      return {
        unit: bounds.unit,
        title: upload.title,
        publicId: OutgoingIdSchema.parse(upload.id),
        lengthSeconds: length,
        totals,
        series,
        traffic,
        downloads,
        search,
        terms,
        played,
        playedMoments,
        searched,
        searchedMoments,
        /** The share of plays still watching at each part, from 0 to 1. */
        retention:
          played && plays >= MIN_RETENTION_PLAYS
            ? played.map((part) => ({ ...part, value: part.value / plays }))
            : null,
      };
    }),

  getSite: adminProcedure.input(rangeInput).query(async ({ input }) => {
    const now = new Date();
    const bounds = rangeBounds(input.range, now);
    const [overview, topChannels, audience, searches] = await Promise.all([
      getOverview('site', input.range, now),
      rows<{ id: string; name: string; plays: number; watchSeconds: number }>(
        sql`
          SELECT c.id, c.name, count(*)::int AS plays,
            sum(${WATCHED})::int AS "watchSeconds"
          FROM upload_view v JOIN upload_record r ON r.id = v.upload_record_id
          JOIN channel c ON c.id = r.channel_id
          WHERE ${inScope('site')} AND ${PLAYED}
            AND ${since(sql`v.created_at`, bounds.start)}
          GROUP BY c.id, c.name ORDER BY 3 DESC, 4 DESC LIMIT 10
        `,
      ),
      one<{ pageOpens: number; signedInPlays: number; channels: number }>(sql`
        SELECT
          (SELECT count(*)::int FROM upload_view v
            WHERE ${since(sql`v.created_at`, bounds.start)}) AS "pageOpens",
          count(v.app_user_id)::int AS "signedInPlays",
          count(DISTINCT r.channel_id)::int AS channels
        FROM upload_view v JOIN upload_record r ON r.id = v.upload_record_id
        WHERE ${inScope('site')} AND ${PLAYED}
          AND ${since(sql`v.created_at`, bounds.start)}
      `),
      getSiteSearches(bounds),
    ]);
    return { ...overview, topChannels, audience, searches };
  }),

  /** The size of the site and how fast it's growing. */
  getSiteGrowth: adminProcedure.input(rangeInput).query(async ({ input }) => {
    const now = new Date();
    const bounds = rangeBounds(input.range, now);
    const [library, current, previous, series] = await Promise.all([
      getLibrary(),
      getGrowth(bounds.start),
      bounds.previousStart
        ? getGrowth(bounds.previousStart, bounds.start)
        : null,
      getGrowthSeries(bounds.start, bounds.unit),
    ]);
    return {
      unit: bounds.unit,
      library,
      growth: { current, previous },
      series: fillSeries(series, bounds, now, {
        accounts: 0,
        uploadsFinalized: 0,
        transcoded: 0,
        transcribed: 0,
      }),
    };
  }),
});

/**
 * From the search log, which goes back further than search impressions. Site
 * admins can already read it in full.
 */
async function getSiteSearches({ start }: RangeBounds) {
  const top = (having: SQL) =>
    rows<{ term: string; searches: number }>(sql`
      SELECT lower(regexp_replace(btrim(query), '\\s+', ' ', 'g')) AS term,
        count(*)::int AS searches
      FROM search_log_entry
      WHERE user_deleted_at IS NULL AND ${since(sql`created_at`, start)}
      GROUP BY 1 HAVING ${having}
      ORDER BY 2 DESC, 1 LIMIT 10
    `);
  const [{ total }, popular, unmatched] = await Promise.all([
    one<{ total: number }>(sql`
      SELECT count(*)::int AS total FROM search_log_entry
      WHERE ${since(sql`created_at`, start)}
    `),
    top(sql`true`),
    // The log counts keyword matches. Matches by meaning, which the page falls
    // back on, aren't counted: there are some for nearly anything.
    top(sql`max(media_count) = 0`),
  ]);
  return { total, popular, unmatched };
}

/** Everything there is now, not what happened in a period. */
async function getLibrary() {
  // Processed: transcoded and transcribed. Public: the upload and its channel.
  const processed = sql`r.transcoding_finished_at IS NOT NULL
    AND r.transcribing_finished_at IS NOT NULL`;
  const isPublic = sql`r.visibility = 'PUBLIC' AND c.visibility = 'PUBLIC'
    AND c.deleted_at IS NULL`;
  return one<{
    accounts: number;
    channels: number;
    publicChannels: number;
    processedUploads: number;
    publicUploads: number;
    publicSeconds: number;
    originalBytes: number;
    processedBytes: number;
    unmeasuredUploads: number;
  }>(sql`
    SELECT
      (SELECT count(*)::int FROM app_user WHERE deleted_at IS NULL) AS accounts,
      (SELECT count(*)::int FROM channel WHERE deleted_at IS NULL) AS channels,
      (SELECT count(*)::int FROM channel
        WHERE deleted_at IS NULL AND visibility = 'PUBLIC') AS "publicChannels",
      count(*) FILTER (WHERE r.deleted_at IS NULL AND ${processed})::int
        AS "processedUploads",
      count(*) FILTER (WHERE r.deleted_at IS NULL AND ${processed}
        AND ${isPublic})::int AS "publicUploads",
      coalesce(sum(r.length_seconds) FILTER (WHERE r.deleted_at IS NULL
        AND ${processed} AND ${isPublic}), 0)::float8 AS "publicSeconds",
      -- Deleted uploads hold their storage until their files are removed.
      coalesce(sum(r.upload_size_bytes), 0)::float8 AS "originalBytes",
      coalesce(sum(r.public_size_bytes), 0)::float8 AS "processedBytes",
      count(*) FILTER (WHERE r.deleted_at IS NULL AND ${processed}
        AND r.public_size_bytes IS NULL)::int AS "unmeasuredUploads"
    FROM upload_record r JOIN channel c ON c.id = r.channel_id
  `);
}
