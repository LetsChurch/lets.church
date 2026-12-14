import { db, UploadModeration, UploadRecord } from '@letschurch/db';
import { ApplicationFailure } from '@temporalio/activity';
import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  isNull,
  lt,
  lte,
  notExists,
  sql,
} from 'drizzle-orm';

import { whileHeartbeating } from '../../util/heartbeat';
import { isJevConfigured, JevRateLimitedError } from '../../util/jev';
import logger from '../../util/logger';
import { POLICY_VERSION } from '../../util/moderation-policy';
import { type JevUsage, screenUpload } from './moderate-upload';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/backfill-moderation',
});

// Every live upload in every channel, transcribed or not, that the current
// policy hasn't screened since its latest content. Uploads without a
// transcript are screened on their title and description, and screened again
// automatically once they're transcribed. Mirrors the "unchanged" check in
// screenUpload, so a re-run (or a run after a policy change) only touches
// what's stale.
function needsScreen() {
  return and(
    isNull(UploadRecord.deletedAt),
    notExists(
      db
        .select({ one: sql`1` })
        .from(UploadModeration)
        .where(
          and(
            sql`${UploadModeration.uploadRecordId} = ${UploadRecord.id}`,
            sql`${UploadModeration.policyVersion} = ${POLICY_VERSION}`,
            // greatest() skips nulls: an upload never edited compares
            // against its transcript alone.
            sql`${UploadModeration.screenedAt} >= greatest(coalesce(${UploadRecord.transcribingFinishedAt}, ${UploadRecord.createdAt}), ${UploadRecord.metadataEditedAt})`,
          ),
        ),
    ),
  );
}

export async function getModerationBackfillCount(): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(UploadRecord)
    .where(needsScreen());
  return row?.count ?? 0;
}

export type ModerationBackfillBatchParams = {
  /** Inclusive lower bound of this shard's uuid range (see util/uuid-shards). */
  lo: string;
  /** Exclusive upper bound; null on the last shard. */
  hi: string | null;
  /** Keyset cursor: the last upload this shard returned, exclusive. */
  after: string | null;
  batchSize: number;
  /**
   * An upload that kept failing transiently at this cursor: count it as
   * failed and move past it instead of trying it again.
   */
  skipId?: string | null;
};

export type ModerationBackfillBatchResult = {
  screened: number;
  flagged: number;
  failed: number;
  /** Flagged uploads that still need the LLM second opinion. */
  needsJudgement: string[];
  lastId: string | null;
  hasMore: boolean;
  /**
   * Set when the batch stopped early on a transient error (Jev outage, a
   * timeout): the upload it stopped at, which `lastId` leaves next in line.
   * The workflow backs off before the next batch.
   */
  transientFailureId?: string;
  /**
   * Set when Jev rate-limited the batch: its Retry-After in milliseconds, or
   * 0 when it sent none. The upload it stopped at is next in line.
   */
  rateLimitedForMs?: number;
  /** Input tokens the batch sent to Jev, for the workflow's pacing. */
  inputTokens: number;
};

/**
 * Screen the next batch of one shard with Jev, one upload at a time. One
 * upload's failure (an unparseable answer, an input Jev still refuses after
 * splitting, a request Jev rejects) is counted and skipped; it stays stale,
 * so a later run retries it. A refused key stops the backfill, since every
 * other upload would fail the same way.
 */
export async function backfillModerationBatch(
  params: ModerationBackfillBatchParams,
): Promise<ModerationBackfillBatchResult> {
  if (!isJevConfigured()) {
    throw ApplicationFailure.nonRetryable(
      'TYPESAFE_AI_API_KEY is not set; the moderation backfill needs it',
      'JevNotConfigured',
    );
  }
  return whileHeartbeating(() => runBatch(params));
}

async function runBatch({
  lo,
  hi,
  after,
  batchSize,
  skipId,
}: ModerationBackfillBatchParams): Promise<ModerationBackfillBatchResult> {
  const rows = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(
      and(
        needsScreen(),
        gte(UploadRecord.id, lo),
        hi ? lt(UploadRecord.id, hi) : undefined,
        after ? gt(UploadRecord.id, after) : undefined,
      ),
    )
    .orderBy(asc(UploadRecord.id))
    .limit(batchSize);

  let screened = 0;
  let flagged = 0;
  let failed = 0;
  let lastId = after;
  let transientFailureId: string | undefined;
  let rateLimitedForMs: number | undefined;
  const usage: JevUsage = { inputTokens: 0 };
  for (const { id } of rows) {
    if (id === skipId) {
      failed += 1;
      lastId = id;
      moduleLogger.warn(
        { targetId: id },
        'Moderation backfill skipped an upload that kept failing',
      );
      continue;
    }
    try {
      const result = await screenUpload(
        id,
        {
          // The backfill covers every channel, including ones excluded from
          // the automatic screen.
          includeExcludedChannels: true,
        },
        usage,
      );
      if (result.outcome === 'screened') {
        screened += 1;
        if (result.flagged) flagged += 1;
      }
    } catch (error) {
      if (error instanceof JevRateLimitedError) {
        // Over the provider's rate limit: stop and let the workflow wait it
        // out. Not held against this upload, which is simply next.
        rateLimitedForMs = error.retryAfterMs ?? 0;
        moduleLogger.info(
          { targetId: id },
          'Moderation backfill paused by Jev rate limiting',
        );
        break;
      }
      if (!(error instanceof ApplicationFailure)) {
        // Transient (Jev down or rate limiting, a timeout): stop here so the
        // cursor doesn't sweep past the rest of the library while it lasts.
        // The workflow backs off and picks up at this upload.
        transientFailureId = id;
        moduleLogger.warn(
          {
            targetId: id,
            err: error instanceof Error ? error : new Error(String(error)),
          },
          'Moderation backfill paused on a transient error',
        );
        break;
      }
      if (error.type === 'JevAuthRejected') {
        // A refused key fails every upload the same way.
        throw error;
      }
      // A failure specific to this upload (Jev rejects it, it can't fit):
      // it stays stale and a later run tries it again.
      failed += 1;
      moduleLogger.warn(
        { targetId: id, err: error },
        'Moderation backfill could not screen an upload',
      );
    }
    lastId = id;
  }

  const hasMore =
    transientFailureId !== undefined ||
    rateLimitedForMs !== undefined ||
    rows.length === batchSize;
  // Read from the table rather than collected above, so a batch attempt
  // that died partway (timeout, worker restart) doesn't lose the second
  // opinion for uploads it already screened: the retry starts from the same
  // cursor and finds them here. The range is what this batch covered: up to
  // its last upload, or to the end of the shard when it finished the shard
  // (a retry of the final batch may find nothing left to screen).
  const needsJudgement =
    hasMore && (lastId === null || lastId === after)
      ? []
      : await db
          .select({ id: UploadModeration.uploadRecordId })
          .from(UploadModeration)
          .where(
            and(
              eq(UploadModeration.status, 'PENDING'),
              isNull(UploadModeration.llmJudgedAt),
              gte(UploadModeration.uploadRecordId, lo),
              after ? gt(UploadModeration.uploadRecordId, after) : undefined,
              hasMore && lastId
                ? lte(UploadModeration.uploadRecordId, lastId)
                : hi
                  ? lt(UploadModeration.uploadRecordId, hi)
                  : undefined,
            ),
          )
          .then((r) => r.map((x) => x.id));

  return {
    screened,
    flagged,
    failed,
    needsJudgement,
    lastId,
    hasMore,
    ...(transientFailureId ? { transientFailureId } : {}),
    ...(rateLimitedForMs !== undefined ? { rateLimitedForMs } : {}),
    inputTokens: usage.inputTokens,
  };
}
