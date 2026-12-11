import * as importActivities from '@letschurch/temporal/activities/import';
import { IMPORT_QUEUE } from '@letschurch/temporal/queues';
import { compactActivityErrors } from '@letschurch/temporal/util/activity-error';
import { initSentry } from '@letschurch/temporal/util/sentry';
import { NativeConnection, Worker } from '@temporalio/worker';
import { z } from 'zod';

import { checkYtDlp } from './util/env-check';

const {
  IDENTITY,
  MAX_CONCURRENT_ACTIVITY_TASK_EXECUTIONS,
  SENTRY_DSN,
  TEMPORAL_ADDRESS,
  TEMPORAL_NAMESPACE,
  TEMPORAL_SHUTDOWN_GRACE_TIME,
} = z
  .object({
    IDENTITY: z.string(),
    MAX_CONCURRENT_ACTIVITY_TASK_EXECUTIONS: z.string(),
    SENTRY_DSN: z.string(),
    TEMPORAL_ADDRESS: z.string(),
    // Unset (`default`) in production; dev worktrees each get their own.
    TEMPORAL_NAMESPACE: z.string().default('default'),
    TEMPORAL_SHUTDOWN_GRACE_TIME: z.string(),
  })
  .parse(process.env);

initSentry(SENTRY_DSN);

await checkYtDlp();

const importWorker = await Worker.create({
  identity: `import-worker ${IDENTITY}`,
  connection: await NativeConnection.connect({ address: TEMPORAL_ADDRESS }),
  namespace: TEMPORAL_NAMESPACE,
  interceptors: { activity: [compactActivityErrors] },
  activities: importActivities,
  taskQueue: IMPORT_QUEUE,
  shutdownGraceTime: TEMPORAL_SHUTDOWN_GRACE_TIME as `${number}`, // TODO: fix this
  maxConcurrentActivityTaskExecutions: parseInt(
    MAX_CONCURRENT_ACTIVITY_TASK_EXECUTIONS,
    10,
  ),
});

await importWorker.run();
