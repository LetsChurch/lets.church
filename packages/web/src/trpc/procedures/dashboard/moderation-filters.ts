import {
  AppUser,
  Channel,
  CommentModeration,
  type ImageModeration,
  UploadModeration,
  UploadRecord,
  UploadUserComment,
} from '@letschurch/db';
import {
  type AnyColumn,
  and,
  asc,
  desc,
  eq,
  ilike,
  isNull,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';

import {
  AREA_PROBABILITY_THRESHOLD,
  type ModerationCommentListInput,
  type ModerationListInput,
} from '@/schemas/dashboard/moderation';
import { escapeLikePattern } from '@/util/misc';

type ModerationTable = typeof UploadModeration | typeof CommentModeration;

/** Filters on the screen and second opinion, which both queues store alike. */
function verdictFilters(
  table: ModerationTable,
  { screen, llm, area }: ModerationCommentListInput,
) {
  return [
    screen ? eq(table.screenDecision, screen) : undefined,
    llm === 'none'
      ? isNull(table.llmJudgedAt)
      : llm
        ? eq(table.llmDecision, llm)
        : undefined,
    area
      ? or(
          sql`(${table.screenAreas} ->> ${area}::text)::float8 >= ${AREA_PROBABILITY_THRESHOLD}::float8`,
          sql`${table.llmAreas} @> ${JSON.stringify([area])}::jsonb`,
        )
      : undefined,
  ];
}

function channelFilter({ channel }: ModerationCommentListInput) {
  return channel ? eq(UploadRecord.channelId, channel) : undefined;
}

export function searchFilter(q: string | undefined, columns: AnyColumn[]) {
  // The page shows usernames and channel slugs with an @.
  const term = q?.replace(/^@/, '');
  if (!term) return undefined;
  const pattern = `%${escapeLikePattern(term)}%`;
  return or(...columns.map((column) => ilike(column, pattern)));
}

/**
 * Every filter except the status, so the same condition also counts the
 * matches in each status tab.
 */
export function uploadModerationFilters(input: ModerationListInput) {
  return and(
    isNull(UploadRecord.deletedAt),
    ...verdictFilters(UploadModeration, input),
    channelFilter(input),
    input.visibility
      ? eq(UploadRecord.visibility, input.visibility)
      : undefined,
    searchFilter(input.q, [UploadRecord.title, Channel.name, Channel.slug]),
  );
}

/** Like `uploadModerationFilters`. A comment counts while its upload is live. */
export function commentModerationFilters(input: ModerationCommentListInput) {
  return and(
    isNull(UploadRecord.deletedAt),
    ...verdictFilters(CommentModeration, input),
    channelFilter(input),
    searchFilter(input.q, [
      UploadUserComment.text,
      AppUser.username,
      UploadRecord.title,
      Channel.name,
      Channel.slug,
    ]),
  );
}

/** Ends with the primary key, so rows that tie don't move between pages. */
export function moderationOrderBy(
  table: ModerationTable,
  input: ModerationCommentListInput,
): SQL[] {
  return moderationSort(table, input, {
    id:
      'commentId' in table
        ? CommentModeration.commentId
        : UploadModeration.uploadRecordId,
    title: sql`${UploadRecord.title}`,
  });
}

/** `moderationOrderBy` for any queue, given its primary key and title. */
export function moderationSort(
  table: ModerationTable | typeof ImageModeration,
  { status, sort, dir }: ModerationCommentListInput,
  { id, title }: { id: AnyColumn; title: SQL },
): SQL[] {
  if (!sort) {
    // Pending: oldest first, so the queue is worked in order. Others: most
    // recent first.
    return [
      status === 'PENDING' ? asc(table.screenedAt) : desc(table.updatedAt),
      asc(id),
    ];
  }
  const key = {
    title: sql`lower(${title})`,
    channel: sql`lower(${Channel.name})`,
    // How far the screen is from clearing it.
    screen: sql`1 - coalesce((${table.screenDecisionProbabilities} ->> 'allow')::float8, 0)`,
    screenedAt: sql`${table.screenedAt}`,
  }[sort];
  return [
    dir === 'desc' ? sql`${key} desc nulls last` : sql`${key} asc nulls last`,
    asc(id),
  ];
}
