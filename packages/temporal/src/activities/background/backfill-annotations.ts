import { db, UploadRecord } from '@letschurch/db';
import { Context } from '@temporalio/activity';
import { and, asc, eq, gt, gte, inArray, lt } from 'drizzle-orm';
import { Semaphore } from 'es-toolkit';
import pMap from 'p-map';
import pRetry from 'p-retry';

import { asError } from '../../util/activity-error';
import {
  countPendingAnnotationBackfill,
  isPendingAnnotationBackfill,
} from '../../util/annotation-backfill';
import { whileHeartbeating } from '../../util/heartbeat';
import type { AnnotateStrategy } from '../../util/llm';
import { isDeterministicLlmFallbackFailure } from '../../util/llm-completion-guards';
import logger from '../../util/logger';
import {
  type CompletedCalls,
  isPermanentCallFailure,
} from './annotate-transcript-split';
import { annotateUpload } from './annotate-upload';
import embedUpload from './embed-upload';
import { indexDocument } from './index-document';
import summarizeUpload, { recordSummaryRun } from './summarize-upload';
import translateTranscript from './translate-transcript';
import translateUploadMetadata from './translate-upload-metadata';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/backfill-annotations',
});

export type BackfillAnnotationsPageParams = {
  /** Inclusive lower bound of this shard's uuid range (see util/uuid-shards). */
  lo: string;
  /** Exclusive upper bound; null on the last shard. */
  hi: string | null;
  /** Keyset cursor: the last upload this shard processed, exclusive. */
  after: string | null;
  pageSize: number;
  since: string;
};

export type BackfillAnnotationsBatchParams = {
  uploadRecordIds: string[];
  /** Uploads in flight at once within the batch. */
  concurrency: number;
  strategy: AnnotateStrategy;
  since: string;
};

export type BackfillAnnotationsBatchResult = { failed: number };

export async function getBackfillAnnotationsCount(
  since: string,
): Promise<number> {
  return countPendingAnnotationBackfill(new Date(since));
}

/**
 * A shard's next uploads. Selected apart from the batch that processes them,
 * so a retried batch covers the same ones.
 */
export async function getBackfillAnnotationsPage({
  lo,
  hi,
  after,
  pageSize,
  since,
}: BackfillAnnotationsPageParams): Promise<string[]> {
  const rows = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(
      and(
        after ? gt(UploadRecord.id, after) : gte(UploadRecord.id, lo),
        hi ? lt(UploadRecord.id, hi) : undefined,
        isPendingAnnotationBackfill(new Date(since)),
      ),
    )
    .orderBy(asc(UploadRecord.id))
    .limit(pageSize);
  return rows.map((row) => row.id);
}

// Indexing builds a multi-megabyte document and OpenSearch has one shard for
// them (see background-worker), so a batch writes a couple at a time however
// many uploads are waiting on the model.
const INDEX_CONCURRENCY = 2;

// Mostly for Flex's 429s, which aren't billed and come in spells. With the
// backoff below, about an hour.
const RETRIES_PER_UPLOAD = 8;

// Its LLM calls go under their own names, so the admin's lists of failed
// annotations and summaries, and their retry buttons, don't pick up uploads
// this is still working on.
const ANNOTATE_ACTIVITY = 'backfillAnnotations';
const SUMMARIZE_ACTIVITY = 'backfillSummaries';

/** What one upload's tries have in common. */
type UploadProgress = {
  completed: CompletedCalls;
  /** Steps that succeeded, or failed in a way another try can't fix. */
  settled: Set<string>;
  /** Whether this backfill replaced the annotations. */
  rewritten: boolean;
};

/**
 * Bring one upload up to date: annotate, then rewrite what annotating
 * invalidates (the English translation, and the summary with its chapter
 * descriptions), then reindex. A retry picks up at the step that failed.
 */
async function backfillUpload(
  uploadRecordId: string,
  { strategy, since }: { strategy: AnnotateStrategy; since: Date },
  progress: UploadProgress,
  indexing: Semaphore,
  isLastTry: boolean,
): Promise<void> {
  const { completed, settled } = progress;
  // A try can start hours after the batch did. Since then the upload may have
  // been deleted, or re-transcribed and so taken over by the upload pipeline.
  const [pending] = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(
      and(
        eq(UploadRecord.id, uploadRecordId),
        isPendingAnnotationBackfill(since),
      ),
    );
  if (!pending) return;

  // Once the annotations are replaced, the upload has to be reindexed even if
  // a later step fails, as in the upload pipeline. It isn't marked finished,
  // unless trying that step again is pointless.
  let unfinished: unknown = null;
  const attempt = async (step: string, run: () => Promise<unknown>) => {
    if (settled.has(step)) return;
    try {
      await run();
      settled.add(step);
    } catch (err) {
      throwIfCancelled();
      if (isPermanent(err)) {
        settled.add(step);
      } else if (isLastTry) {
        unfinished = err;
      } else {
        throw err;
      }
      moduleLogger.warn(
        { uploadRecordId, err: asError(err) },
        `Backfill ${step} failed; indexing without it`,
      );
      // Annotating cleared the chapter descriptions, so let an admin retry it.
      if (step === 'summary') await recordSummaryRun(uploadRecordId, err);
    }
  };

  if (!settled.has('annotation')) {
    const result = await annotateUpload(uploadRecordId, {
      force: true,
      keepSince: since,
      activity: ANNOTATE_ACTIVITY,
      strategy,
      completed,
    });
    progress.rewritten = !('reused' in result);
    settled.add('annotation');
  }
  await attempt('translation', () =>
    translateTranscript(uploadRecordId, { force: progress.rewritten }),
  );
  await attempt('summary', () =>
    summarizeUpload(uploadRecordId, { activity: SUMMARIZE_ACTIVITY }),
  );
  // Forced: the stored embedding may be of the summary just replaced.
  await attempt('summary embedding', () =>
    embedUpload(uploadRecordId, { force: true }),
  );
  await attempt('metadata translation', () =>
    translateUploadMetadata(uploadRecordId),
  );
  await indexing.acquire();
  try {
    await indexDocument('media', uploadRecordId, { refresh: false });
  } finally {
    indexing.release();
  }
  if (unfinished) throw unfinished;
  await db
    .update(UploadRecord)
    .set({ annotationsBackfilledAt: new Date() })
    .where(eq(UploadRecord.id, uploadRecordId));
}

function throwIfCancelled(): void {
  const signal = Context.current().cancellationSignal;
  if (signal.aborted) throw signal.reason;
}

// Trying the same upload again would fail the same way.
const isPermanent = (err: unknown) =>
  isPermanentCallFailure(err) || isDeterministicLlmFallbackFailure(err);

// Below this many uploads, "all of them failed" may just be bad luck.
const MIN_BATCH_TO_JUDGE = 5;
// Each attempt lasts about an hour (see RETRIES_PER_UPLOAD), so this rides out
// several hours. Not longer, because uploads left over from an earlier run may
// be ones that can never succeed.
const MAX_OUTAGE_ATTEMPTS = 6;

/**
 * Backfill these uploads. They run side by side in one activity because each
 * spends minutes waiting on the model, and the background worker only has a
 * few activity slots.
 */
export async function backfillAnnotationsBatch(
  params: BackfillAnnotationsBatchParams,
): Promise<BackfillAnnotationsBatchResult> {
  return whileHeartbeating(() => runBatch(params));
}

async function runBatch({
  uploadRecordIds,
  concurrency,
  strategy,
  since: sinceIso,
}: BackfillAnnotationsBatchParams): Promise<BackfillAnnotationsBatchResult> {
  const { info, cancellationSignal } = Context.current();
  const since = new Date(sinceIso);
  const pending = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(
      and(
        inArray(UploadRecord.id, uploadRecordIds),
        isPendingAnnotationBackfill(since),
      ),
    );

  const indexing = new Semaphore(INDEX_CONCURRENCY);
  let failed = 0;
  let temporary = 0;
  let lastError: unknown = null;
  await pMap(
    pending,
    async ({ id }) => {
      const progress: UploadProgress = {
        completed: new Map(),
        settled: new Set(),
        rewritten: false,
      };
      try {
        await pRetry(
          async (attempt) => {
            throwIfCancelled();
            try {
              await backfillUpload(
                id,
                { strategy, since },
                progress,
                indexing,
                attempt > RETRIES_PER_UPLOAD,
              );
            } catch (err) {
              // p-retry never retries a TypeError, which would skip the last
              // try's reindex.
              throw err instanceof TypeError
                ? new Error(err.message, { cause: err })
                : err;
            }
          },
          {
            retries: RETRIES_PER_UPLOAD,
            minTimeout: 30_000,
            maxTimeout: 15 * 60_000,
            randomize: true,
            signal: cancellationSignal,
            shouldRetry: ({ error }) => !isPermanent(error),
          },
        );
      } catch (err) {
        throwIfCancelled();
        failed += 1;
        if (!isPermanent(err)) temporary += 1;
        lastError = err;
        moduleLogger.error(
          { uploadRecordId: id, err: asError(err) },
          'Failed to backfill annotations, skipping',
        );
      }
    },
    { concurrency },
  );

  if (
    failed === pending.length &&
    temporary >= MIN_BATCH_TO_JUDGE &&
    info.attempt < MAX_OUTAGE_ATTEMPTS
  ) {
    // More likely an outage or an exhausted account than bad uploads. Fail so
    // Temporal waits and repeats the batch instead of skipping the rest of
    // the archive.
    throw new Error(
      `All ${failed} uploads in the batch failed; the last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  moduleLogger.info(
    `Annotation backfill batch complete: uploads=${uploadRecordIds.length} failed=${failed}`,
  );
  return { failed };
}
