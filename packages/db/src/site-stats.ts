import { type SQL, sql } from 'drizzle-orm';

import { db } from './index';

/**
 * Site-wide numbers that the admin dashboard and the admin's daily digest both
 * report, defined once so the two agree.
 */

/** A draft with no file after this long was most likely given up on. */
export const STALE_DRAFT_DAYS = 30;

// Timestamps are stored in UTC without a time zone.
const at = (date: Date) => sql`${date.toISOString().slice(0, -1)}::timestamp`;
function within(column: SQL, start: Date | null, end: Date | null): SQL {
  return sql`${column} IS NOT NULL
    AND ${start ? sql`${column} >= ${at(start)}` : sql`true`}
    AND ${end ? sql`${column} < ${at(end)}` : sql`true`}`;
}

async function rows<T>(query: SQL): Promise<T[]> {
  return (await db.execute(query)).rows as T[];
}

/** Finalized uploads (`r`) with a file: the ones processing has to finish. */
const HAS_FILE = sql`r.upload_finalized AND coalesce(r.finalized_upload_key, '') <> ''
  AND r.deleted_at IS NULL`;

export type PipelineHealth = {
  /** Includes uploads still being transcoded. */
  notTranscoded: number;
  notTranscribed: number;
  unprobed: number;
  /** Uploads started over STALE_DRAFT_DAYS ago whose file never arrived. */
  staleDrafts: number;
};

export async function getPipelineHealth(): Promise<PipelineHealth> {
  const [row] = await rows<PipelineHealth>(sql`
    SELECT
      count(*) FILTER (WHERE ${HAS_FILE} AND r.transcoding_finished_at IS NULL)::int
        AS "notTranscoded",
      count(*) FILTER (WHERE ${HAS_FILE} AND r.transcribing_finished_at IS NULL)::int
        AS "notTranscribed",
      count(*) FILTER (WHERE ${HAS_FILE} AND r.probe IS NULL)::int AS unprobed,
      -- Live broadcasts get their file when the recording is imported.
      count(*) FILTER (WHERE NOT r.upload_finalized AND NOT r.is_live_broadcast
        AND r.deleted_at IS NULL
        AND r.created_at < now() AT TIME ZONE 'UTC' - ${`${STALE_DRAFT_DAYS} days`}::interval)::int
        AS "staleDrafts"
    FROM upload_record r
  `);
  if (!row) throw new Error('Expected a row');
  return row;
}

/** The channels with the most uploads not yet transcoded or transcribed. */
export async function getUnprocessedByChannel(limit = 10) {
  return rows<{ id: string; name: string; slug: string; uploads: number }>(sql`
    SELECT c.id, c.name, c.slug, count(*)::int AS uploads
    FROM upload_record r JOIN channel c ON c.id = r.channel_id
    WHERE ${HAS_FILE}
      AND (r.transcoding_finished_at IS NULL OR r.transcribing_finished_at IS NULL)
    GROUP BY c.id, c.name, c.slug
    ORDER BY uploads DESC, c.name
    LIMIT ${limit}
  `);
}

export type Growth = {
  /** Sign-ups, including accounts deleted since. */
  accounts: number;
  uploadsFinalized: number;
  /**
   * Processing work, not new uploads: reprocessing an upload rewrites its
   * finished timestamps, so it counts on the day of its latest run.
   */
  transcoded: number;
  transcribed: number;
};

/** One row per thing that happened, for counting. */
function events(start: Date | null, end: Date | null): SQL {
  const uploads = (column: SQL, kind: keyof Growth) => sql`
    SELECT ${kind}::text AS kind, ${column} AS at FROM upload_record r
    WHERE r.deleted_at IS NULL AND ${within(column, start, end)}`;
  return sql`
    SELECT 'accounts'::text AS kind, u.created_at AS at FROM app_user u
    WHERE ${within(sql`u.created_at`, start, end)}
    UNION ALL ${uploads(sql`r.upload_finalized_at`, 'uploadsFinalized')}
    UNION ALL ${uploads(sql`r.transcoding_finished_at`, 'transcoded')}
    UNION ALL ${uploads(sql`r.transcribing_finished_at`, 'transcribed')}`;
}

const COUNTS = sql`
  count(*) FILTER (WHERE kind = 'accounts')::int AS accounts,
  count(*) FILTER (WHERE kind = 'uploadsFinalized')::int AS "uploadsFinalized",
  count(*) FILTER (WHERE kind = 'transcoded')::int AS transcoded,
  count(*) FILTER (WHERE kind = 'transcribed')::int AS transcribed`;

/** What happened from `start` (or the beginning) until `end` (or now). */
export async function getGrowth(
  start: Date | null,
  end: Date | null = null,
): Promise<Growth> {
  const [row] = await rows<Growth>(
    sql`SELECT ${COUNTS} FROM (${events(start, end)}) e`,
  );
  if (!row) throw new Error('Expected a row');
  return row;
}

export type GrowthUnit = 'day' | 'week' | 'month';

/** getGrowth per day, week, or month; periods with nothing are left out. */
export async function getGrowthSeries(start: Date | null, unit: GrowthUnit) {
  const trunc = { day: 'day', week: 'week', month: 'month' }[unit];
  return rows<Growth & { date: string }>(sql`
    SELECT to_char(date_trunc(${trunc}, at), 'YYYY-MM-DD') AS date, ${COUNTS}
    FROM (${events(start, null)}) e
    GROUP BY 1 ORDER BY 1
  `);
}

/**
 * Views and watch time from `start` until `end`, as the dashboard's analytics
 * count them: a view is a play of at least 10 seconds (`is_play`), and watch
 * time includes watching live.
 */
export async function getViews(start: Date, end: Date) {
  const [row] = await rows<{ views: number; watchSeconds: number }>(sql`
    SELECT count(*)::int AS views,
      coalesce(sum(v.played_seconds + v.live_seconds), 0)::float8 AS "watchSeconds"
    FROM upload_view v JOIN upload_record r ON r.id = v.upload_record_id
    WHERE r.deleted_at IS NULL AND v.is_play
      AND ${within(sql`v.created_at`, start, end)}
  `);
  if (!row) throw new Error('Expected a row');
  return row;
}
