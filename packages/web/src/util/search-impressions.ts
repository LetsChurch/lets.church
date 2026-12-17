import { db, SearchImpression } from '@letschurch/db';
import { sql } from 'drizzle-orm';
import { isbot } from 'isbot';
import { z } from 'zod';

import { IncomingIdSchema } from '@/schemas/common';
import { createSearchReceipt, parseSearchReceipt } from '@/util/jwt';
import logger from '@/util/logger';
import { getViewerHash } from '@/util/viewer-hash';

const moduleLogger = logger.child({ module: 'util/search-impressions' });

type Impression = {
  /** Either form of upload id. */
  uploadId: string;
  segments: ReadonlyArray<{ startSeconds: number; endSeconds: number }>;
};

/** What to store about each upload, with times in whole seconds. */
const toRows = (impressions: readonly Impression[]) =>
  impressions.map(({ uploadId, segments }) => ({
    uploadId: IncomingIdSchema.parse(uploadId),
    starts: segments.map((s) => Math.floor(s.startSeconds)),
    ends: segments.map((s) => Math.floor(s.endSeconds)),
  }));

/** A search or an answer must not fail over its statistics. */
async function neverThrow(task: () => Promise<void>) {
  try {
    await task();
  } catch (error) {
    moduleLogger.warn(
      {
        context: {
          error: error instanceof Error ? error.message : String(error),
        },
      },
      'Failed to record search impressions',
    );
  }
}

/**
 * Record uploads turning up in a search, and which parts matched, for channel
 * analytics.
 */
async function record(
  surface: 'RESULTS' | 'ANSWER',
  searchLogEntryId: string | null,
  rows: ReturnType<typeof toRows>,
  headers: Headers,
  appUserId: string | null | undefined,
) {
  if (rows.length === 0) return;
  if (isbot(headers.get('user-agent'))) return;
  const searcherHash = await getViewerHash(headers, appUserId);
  if (searcherHash === null) return;
  // A video can be deleted while an answer citing it is cached, and one that's
  // gone would fail the whole insert.
  const existing = await db.query.UploadRecord.findMany({
    columns: { id: true },
    where: (t, { inArray }) =>
      inArray(
        t.id,
        rows.map(({ uploadId }) => uploadId),
      ),
  });
  const ids = new Set(existing.map(({ id }) => id));
  const kept = rows.filter(({ uploadId }) => ids.has(uploadId));
  if (kept.length === 0) return;
  await db
    .insert(SearchImpression)
    .values(
      kept.map(({ uploadId, starts, ends }) => ({
        uploadRecordId: uploadId,
        searchLogEntryId,
        surface,
        searcherHash,
        segmentStarts: starts,
        segmentEnds: ends,
      })),
    )
    // The results page can list a video twice for one search: for its keywords,
    // then again by meaning, with the passages that matched. Keep the later ones.
    .onConflictDoUpdate({
      target: [
        SearchImpression.searchLogEntryId,
        SearchImpression.uploadRecordId,
        SearchImpression.surface,
      ],
      set: {
        segmentStarts: sql`excluded.segment_starts`,
        segmentEnds: sql`excluded.segment_ends`,
      },
      setWhere: sql`cardinality(excluded.segment_starts) > 0`,
    });
}

/** A search's id comes from the client, so check that it's the right search. */
async function isSearchFor(searchLogId: string, query: string) {
  if (!z.uuid().safeParse(searchLogId).success) return false;
  const search = await db.query.SearchLogEntry.findFirst({
    columns: { query: true },
    where: (t, { eq }) => eq(t.id, searchLogId),
  });
  return search?.query.trim() === query.trim();
}

/** Sign what a list of results matched, for `recordShownResults`. */
export function signSearchReceipt(
  query: string,
  impressions: readonly Impression[],
): Promise<string> {
  return createSearchReceipt({
    use: 'search-receipt',
    query,
    results: toRows(impressions),
  });
}

/**
 * Record a list of results that someone is looking at. The search itself can't:
 * it also runs when a link to it is hovered over, for crawlers, and on the
 * server, where the visitor's browser isn't known.
 */
export async function recordShownResults({
  receipt,
  searchLogId,
  headers,
  appUserId,
}: {
  receipt: string;
  /** The search these results belong to, which its first list was logged as. */
  searchLogId: string;
  headers: Headers;
  appUserId: string | null | undefined;
}) {
  await neverThrow(async () => {
    const signed = await parseSearchReceipt(receipt);
    if (!signed) return;
    if (!(await isSearchFor(searchLogId, signed.query))) return;
    await record('RESULTS', searchLogId, signed.results, headers, appUserId);
  });
}

/**
 * Record the videos an AI answer cites: once per search, though its answer is
 * requested again each time someone comes back to the page.
 */
export async function recordAnswerCitations(
  sources: ReadonlyArray<{ id: string; startSeconds: number }>,
  headers: Headers,
  appUserId: string | null | undefined,
  /** The search it answers, unless it's part of a conversation. */
  search?: { searchLogId: string; query: string },
) {
  await neverThrow(async () => {
    if (search && !(await isSearchFor(search.searchLogId, search.query)))
      return;
    await record(
      'ANSWER',
      search?.searchLogId ?? null,
      toRows(answerImpressions(sources)),
      headers,
      appUserId,
    );
  });
}

/** An AI answer's citations, grouped by the video they cite. */
export function answerImpressions(
  sources: ReadonlyArray<{ id: string; startSeconds: number }>,
): Impression[] {
  const byUpload = new Map<string, number[]>();
  for (const { id, startSeconds } of sources) {
    byUpload.set(id, [...(byUpload.get(id) ?? []), startSeconds]);
  }
  return Array.from(byUpload, ([uploadId, starts]) => ({
    uploadId,
    // A citation is a moment, not a passage.
    segments: starts.map((s) => ({ startSeconds: s, endSeconds: s })),
  }));
}
