import {
  ApplicationFailure,
  continueAsNew,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import { BACKGROUND_QUEUE, PRIORITY_REPROCESS } from '../../queues';
import { getBackfillAnnotationsProgressQuery } from '../../refs';
import { uuidShards } from '../../util/uuid-shards';

export { getBackfillAnnotationsProgressQuery };

const { backfillAnnotationsBatch } = proxyActivities<typeof activities>({
  // Dozens of uploads, each several Flex calls that can take minutes (an hour
  // at worst). Finished uploads are skipped when a batch is retried.
  startToCloseTimeout: '12 hours',
  heartbeatTimeout: '5 minutes',
  taskQueue: BACKGROUND_QUEUE,
  // Without limit: the batch only fails as a whole when something is down.
  retry: { initialInterval: '1 minute', maximumInterval: '30 minutes' },
  priority: { priorityKey: PRIORITY_REPROCESS },
});

const {
  getBackfillAnnotationsCount,
  getBackfillAnnotationsPage,
  getSearchDiskUsedPercent,
  refreshReindexTargets,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: '10 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumInterval: '5 minutes' },
  priority: { priorityKey: PRIORITY_REPROCESS },
});

export type BackfillAnnotationsWorkflowParams = {
  /**
   * Required ISO time, not in the future. Only uploads transcribed before it
   * are backfilled, and annotations made after it are kept. Use the time the
   * split strategies went live, so uploads already annotated with `windows`
   * aren't redone with a cheaper strategy, and pass the same time again to
   * resume a stopped backfill.
   */
  since: string;
  strategy?: Strategy;
  /** Stop after about this many uploads, for a trial run. */
  limit?: number;
  batchSize?: number;
  /** Uploads in flight at once per shard. */
  concurrency?: number;
  /** Batches in parallel; each takes a background activity slot. */
  shards?: number;
  /** Pause while OpenSearch disk usage is at or above this percent. */
  maxDiskPercent?: number;
  // Carried across continueAsNew
  cursors?: Array<string | null>;
  doneShards?: number[];
  processed?: number;
  failed?: number;
  total?: number;
};

type Strategy = activities.BackfillAnnotationsBatchParams['strategy'];
// Spelled out: workflow code can't import util/llm, which reads the
// environment.
const STRATEGIES: Strategy[] = ['windows', 'whole-sermon', 'single-call'];

// Checked by the compiler against the type above, both ways.
const PARAMS: ReadonlySet<string> = new Set(
  Object.keys({
    since: true,
    strategy: true,
    limit: true,
    batchSize: true,
    concurrency: true,
    shards: true,
    maxDiskPercent: true,
    cursors: true,
    doneShards: true,
    processed: true,
    failed: true,
    total: true,
  } satisfies Record<keyof BackfillAnnotationsWorkflowParams, true>),
);

const DEFAULT_BATCH_SIZE = 60;
const DEFAULT_CONCURRENCY = 20;
const DEFAULT_SHARDS = 2;
// See backfill-scripture-refs.ts: every reindex leaves a ~2.4 MB dead copy.
const DEFAULT_MAX_DISK_PERCENT = 80;
const DISK_RECHECK_INTERVAL = '5 minutes';
const MAX_BATCHES_BEFORE_CONTINUE_AS_NEW = 100;

/**
 * Re-annotate the archive, one LLM pass per upload, and rewrite what depends
 * on the annotations (translation, summary and chapter descriptions, search
 * document). Defaults to the `whole-sermon` strategy, the cheapest one.
 * Costs money per upload: see docs/annotation-evaluation.md.
 */
export async function backfillAnnotationsWorkflow(
  params: BackfillAnnotationsWorkflowParams,
): Promise<{ processed: number; failed: number }> {
  const {
    since,
    strategy = 'whole-sermon',
    limit,
    batchSize = DEFAULT_BATCH_SIZE,
    concurrency = DEFAULT_CONCURRENCY,
    shards = DEFAULT_SHARDS,
    maxDiskPercent = DEFAULT_MAX_DISK_PERCENT,
  } = params;
  // Date.now() is the workflow's own clock, the same on replay. A comparison
  // with NaN is false, so this also refuses an unreadable time.
  if (!(Date.parse(since) <= Date.now())) {
    throw ApplicationFailure.nonRetryable(
      'backfillAnnotationsWorkflow needs `since`, an ISO time in the past',
    );
  }

  // The options are typed by hand, and a mistake would spend money on the
  // wrong thing or never end.
  if (!STRATEGIES.includes(strategy)) {
    throw ApplicationFailure.nonRetryable(
      `Unknown strategy "${strategy}"; use one of ${STRATEGIES.join(', ')}`,
    );
  }
  const unknown = Object.keys(params).filter((key) => !PARAMS.has(key));
  if (unknown.length > 0) {
    throw ApplicationFailure.nonRetryable(
      `Unknown option(s): ${unknown.join(', ')}`,
    );
  }
  if (!(maxDiskPercent > 0 && maxDiskPercent <= 100)) {
    throw ApplicationFailure.nonRetryable(
      'maxDiskPercent must be a number up to 100',
    );
  }
  for (const [name, value] of Object.entries({
    batchSize,
    concurrency,
    shards,
    limit: limit ?? 1,
  })) {
    if (!Number.isInteger(value) || value < 1) {
      throw ApplicationFailure.nonRetryable(
        `${name} must be a whole number of at least 1`,
      );
    }
  }

  const allShards = uuidShards(shards);
  const cursors: Array<string | null> =
    params.cursors ?? allShards.map(() => null);
  const doneShards = new Set(params.doneShards ?? []);
  let processed = params.processed ?? 0;
  let failed = params.failed ?? 0;
  let batchesInThisRun = 0;
  let diskPercent: number | null = null;
  let paused = false;
  let total = params.total ?? null;

  setHandler(getBackfillAnnotationsProgressQuery, () => ({
    processed,
    failed,
    total,
    activeShards: allShards.length - doneShards.size,
    diskPercent,
    paused,
  }));

  total ??= await getBackfillAnnotationsCount(since);

  const isDone = () =>
    doneShards.size === allShards.length ||
    (limit !== undefined && processed >= limit);

  while (!isDone()) {
    diskPercent = await getSearchDiskUsedPercent();
    paused = diskPercent >= maxDiskPercent;
    if (paused) {
      await sleep(DISK_RECHECK_INTERVAL);
      // Count waits toward the history budget so a long pause still
      // continues-as-new instead of growing one history without bound.
      batchesInThisRun += 1;
    } else {
      let remaining =
        limit === undefined ? Number.POSITIVE_INFINITY : limit - processed;
      const batches = allShards.flatMap((shard) => {
        const size = Math.min(batchSize, remaining);
        if (doneShards.has(shard.index) || size <= 0) return [];
        remaining -= size;
        return [{ shard, size }];
      });
      await Promise.all(
        batches.map(async ({ shard, size }) => {
          const uploadRecordIds = await getBackfillAnnotationsPage({
            lo: shard.lo,
            hi: shard.hi,
            after: cursors[shard.index] ?? null,
            pageSize: size,
            since,
          });
          const lastId = uploadRecordIds.at(-1);
          if (lastId) {
            const result = await backfillAnnotationsBatch({
              uploadRecordIds,
              concurrency,
              strategy,
              since,
            });
            processed += uploadRecordIds.length;
            failed += result.failed;
            cursors[shard.index] = lastId;
          }
          if (uploadRecordIds.length < size) doneShards.add(shard.index);
        }),
      );
      batchesInThisRun += batches.length;
    }

    if (batchesInThisRun >= MAX_BATCHES_BEFORE_CONTINUE_AS_NEW && !isDone()) {
      await continueAsNew<typeof backfillAnnotationsWorkflow>({
        since,
        strategy,
        limit,
        batchSize,
        concurrency,
        shards,
        maxDiskPercent,
        cursors,
        doneShards: [...doneShards],
        processed,
        failed,
        total,
      });
    }
  }

  // The reindexes ran with refresh: false; make them visible now.
  await refreshReindexTargets('media');
  return { processed, failed };
}
