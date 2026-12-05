import { db, UploadList, UploadListEntry, UploadRecord } from '@letschurch/db';
import {
  and,
  desc,
  eq,
  ilike,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';

import { escapeLikePattern } from '@/util/misc';

export const PLAYLIST_UPLOAD_CANDIDATE_LIMIT = 50;

/** The label the dashboard shows for an upload without a title. */
const UNTITLED = 'untitled';

export type PlaylistUploadCandidate = {
  id: string;
  title: string | null;
  createdAt: Date;
  /**
   * For a series: the other series this upload already belongs to. Series are
   * exclusive, so the picker shows it but can't add it.
   */
  otherSeries: { id: string; title: string } | null;
};

/**
 * The series (other than `excludingListId`) an upload already belongs to, if
 * any. An upload can be in many playlists but only one series.
 */
export async function findUploadSeries(
  uploadId: string,
  excludingListId: string,
): Promise<{ id: string; title: string } | null> {
  const [series] = await db
    .select({ id: UploadList.id, title: UploadList.title })
    .from(UploadListEntry)
    .innerJoin(UploadList, eq(UploadList.id, UploadListEntry.uploadListId))
    .where(
      and(
        eq(UploadListEntry.uploadRecordId, uploadId),
        eq(UploadList.type, 'SERIES'),
        ne(UploadList.id, excludingListId),
      ),
    )
    .limit(1);
  return series ?? null;
}

/**
 * Uploads that can be added to a playlist, for the "add upload" picker: the
 * channel's newest uploads (optionally narrowed by a title search), leaving out
 * deleted uploads and ones already in the playlist. Selects only what the
 * picker shows, so it stays cheap enough to run whenever the picker opens.
 * A search that "untitled" contains also finds uploads without a title, since
 * that's how the picker labels them.
 *
 * `channelId` must come from an authorized procedure. Returns null when the
 * playlist isn't one of that channel's, so a caller can't probe another
 * channel's playlist membership through the exclusion.
 */
export async function findPlaylistUploadCandidates({
  channelId,
  playlistId,
  search,
  limit = PLAYLIST_UPLOAD_CANDIDATE_LIMIT,
}: {
  channelId: string;
  playlistId: string;
  search?: string;
  limit?: number;
}): Promise<{ uploads: PlaylistUploadCandidate[]; hasMore: boolean } | null> {
  const [playlist] = await db
    .select({ id: UploadList.id, type: UploadList.type })
    .from(UploadList)
    .where(
      and(eq(UploadList.id, playlistId), eq(UploadList.channelId, channelId)),
    )
    .limit(1);
  if (!playlist) return null;

  const term = search?.trim();
  const titleMatch = term
    ? or(
        ilike(UploadRecord.title, `%${escapeLikePattern(term)}%`),
        ...(UNTITLED.includes(term.toLowerCase())
          ? [isNull(UploadRecord.title), eq(UploadRecord.title, '')]
          : []),
      )
    : undefined;

  // Only a series cares which other series an upload is in. The outer row's
  // id is qualified by hand: inside raw sql drizzle renders a column as a bare
  // "id", which Postgres would bind to the subquery's upload_list instead.
  const otherSeries =
    playlist.type === 'SERIES'
      ? sql<{ id: string; title: string } | null>`(
          select json_build_object('id', l.id, 'title', l.title)
          from ${UploadListEntry} e
          join ${UploadList} l on l.id = e.upload_list_id
          where e.upload_record_id = ${UploadRecord}.${sql.identifier('id')}
            and l.type = 'SERIES'
            and l.id <> ${playlistId}
          limit 1
        )`
      : sql<null>`null`;

  // One extra row says whether the list was cut off.
  const rows = await db
    .select({
      id: UploadRecord.id,
      title: UploadRecord.title,
      createdAt: UploadRecord.createdAt,
      otherSeries,
    })
    .from(UploadRecord)
    .where(
      and(
        eq(UploadRecord.channelId, channelId),
        isNull(UploadRecord.deletedAt),
        titleMatch,
        notExists(
          db
            .select({ one: sql`1` })
            .from(UploadListEntry)
            .where(
              and(
                eq(UploadListEntry.uploadListId, playlistId),
                eq(UploadListEntry.uploadRecordId, UploadRecord.id),
              ),
            ),
        ),
      ),
    )
    .orderBy(desc(UploadRecord.createdAt), desc(UploadRecord.id))
    .limit(limit + 1);

  return {
    uploads: rows.slice(0, limit).map((row) => ({
      ...row,
      otherSeries: row.otherSeries ?? null,
    })),
    hasMore: rows.length > limit,
  };
}
