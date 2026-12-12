import {
  continueAsNew,
  isCancellation,
  log,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';
import { getBackfillUploadTranslationsProgressQuery } from '../../refs';
import { embedUploadDirect, translateUploadMetadataFlex } from './llm-flex';

export { getBackfillUploadTranslationsProgressQuery };

const {
  listUploadsNeedingMetadataTranslation,
  getBackfillUploadTranslationsCount,
  isUploadLive,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: '2 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

// Same timeouts as the media indexer workflow; refresh once at the end.
const { refreshReindexTargets } = proxyActivities<typeof activities>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '5 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

// Once an upload is translated, no rerun lists it again, so its reindex keeps
// retrying through an OpenSearch outage or overload instead of giving up after
// a few attempts.
const { indexDocument } = proxyActivities<typeof activities>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '5 minutes',
  scheduleToCloseTimeout: '6 hours',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumInterval: '5 minutes' },
});

// Retries without limit: if OpenSearch is unreachable the backfill should
// wait it out, not fail and lose its place.
const { getSearchDiskUsedPercent } = proxyActivities<typeof activities>({
  startToCloseTimeout: '1 minute',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumInterval: '5 minutes' },
});

export type BackfillUploadTranslationsWorkflowParams = {
  /** Uploads translated at once. */
  concurrency?: number;
  pageSize?: number;
  /** Pause while OpenSearch disk usage is at or above this percent. */
  maxDiskPercent?: number;
  // Carried across continueAsNew
  after?: string | null;
  processed?: number;
  translated?: number;
  skipped?: number;
  failed?: number;
  total?: number;
};

// Each translated upload rewrites its ~2.4 MB media doc, like the transcript
// translation backfill; Flex throughput, not the index, is the usual limit.
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_PAGE_SIZE = 50;
// OpenSearch blocks writes at its 95% flood stage; pause well short of that.
const DEFAULT_MAX_DISK_PERCENT = 80;
const DISK_RECHECK_INTERVAL = '5 minutes';
// Each upload is a handful of history events; continue well before the limit.
const MAX_PAGES_BEFORE_CONTINUE_AS_NEW = 10;

/**
 * Translate the title, description and summary of every non-English upload
 * with no English version (`upload_translation`), rewrite its searchSummary
 * in English and re-embed it when that changed it, then reindex it so English
 * queries match its metadata (`titleEn`, `descriptionEn`, `summaryEn`) and
 * its summary vector. Runs only `translateUploadMetadata` (one OpenAI Flex
 * call), the summary embed and the media reindex. Idempotent: a rerun lists
 * only uploads with no current translation, plus uploads summarized since
 * the last run (their reindex translated the metadata but not the search
 * summary, which the summary prompt already wrote in English; the model
 * returns it unchanged, so nothing is re-embedded). Start it at PRIORITY_REPROCESS
 * (the just recipe does): its activities inherit that, so new uploads' work
 * goes first.
 */
export async function backfillUploadTranslationsWorkflow(
  params: BackfillUploadTranslationsWorkflowParams,
): Promise<{
  processed: number;
  translated: number;
  skipped: number;
  failed: number;
}> {
  const { maxDiskPercent = DEFAULT_MAX_DISK_PERCENT } = params;
  // A zero or fractional value would never advance through a page.
  const concurrency = Math.max(
    1,
    Math.floor(params.concurrency ?? DEFAULT_CONCURRENCY),
  );
  const pageSize = Math.max(
    1,
    Math.floor(params.pageSize ?? DEFAULT_PAGE_SIZE),
  );
  let after = params.after ?? null;
  let processed = params.processed ?? 0;
  let translated = params.translated ?? 0;
  let skipped = params.skipped ?? 0;
  let failed = params.failed ?? 0;
  const total = params.total ?? (await getBackfillUploadTranslationsCount());
  let diskPercent: number | null = null;
  let paused = false;
  let pagesInThisRun = 0;

  setHandler(getBackfillUploadTranslationsProgressQuery, () => ({
    processed,
    translated,
    skipped,
    failed,
    total,
    diskPercent,
    paused,
  }));

  const translateOne = async (uploadRecordId: string) => {
    try {
      // Listed a while ago: the upload may have been deleted since.
      if (!(await isUploadLive(uploadRecordId))) {
        skipped += 1;
      } else {
        const result = await translateUploadMetadataFlex(uploadRecordId, {
          searchSummary: true,
        });
        if (!result.translated) {
          skipped += 1;
        } else if (await isUploadLive(uploadRecordId)) {
          // The summary vector follows the English searchSummary.
          if (result.searchSummaryChanged) {
            await embedUploadDirect(uploadRecordId, { force: true });
          }
          await indexDocument('media', uploadRecordId, { refresh: false });
          translated += 1;
        } else {
          // Deleted while it was translated; don't write its doc back.
          skipped += 1;
        }
      }
    } catch (error) {
      if (isCancellation(error)) throw error;
      failed += 1;
      log.warn('Metadata translation backfill failed; skipping upload', {
        uploadRecordId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    processed += 1;
  };

  for (;;) {
    diskPercent = await getSearchDiskUsedPercent();
    paused = diskPercent >= maxDiskPercent;
    if (paused) {
      await sleep(DISK_RECHECK_INTERVAL);
      pagesInThisRun += 1;
    } else {
      const ids = await listUploadsNeedingMetadataTranslation({
        after,
        limit: pageSize,
      });
      if (ids.length === 0) break;
      // A pool, not fixed slices: one upload stuck in Flex retries for hours
      // shouldn't idle the other slots.
      const queue = [...ids];
      await Promise.all(
        Array.from(
          { length: Math.min(concurrency, queue.length) },
          async () => {
            for (let id = queue.shift(); id; id = queue.shift()) {
              await translateOne(id);
            }
          },
        ),
      );
      after = ids.at(-1) ?? after;
      pagesInThisRun += 1;
      if (ids.length < pageSize) break;
    }

    if (pagesInThisRun >= MAX_PAGES_BEFORE_CONTINUE_AS_NEW) {
      await continueAsNew<typeof backfillUploadTranslationsWorkflow>({
        concurrency,
        pageSize,
        maxDiskPercent,
        after,
        processed,
        translated,
        skipped,
        failed,
        total,
      });
    }
  }

  // The reindexes ran with refresh: false; make them visible now.
  await refreshReindexTargets('media');
  return { processed, translated, skipped, failed };
}
