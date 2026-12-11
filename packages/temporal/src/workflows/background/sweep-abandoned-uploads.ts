import {
  ParentClosePolicy,
  proxyActivities,
  startChild,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';
import { UPLOAD_ID_KEY } from '../../search-attributes';
import { inheritPriority } from '../priority';
import { deleteUploadWorkflow } from './delete-upload';

const { findAbandonedUploads, deleteExpiredIdempotencyRecords } =
  proxyActivities<typeof activities>({
    startToCloseTimeout: '1 minute',
    taskQueue: BACKGROUND_QUEUE,
    retry: { maximumAttempts: 3 },
  });

// Per run. The schedule runs hourly, so a backlog drains over a few runs
// instead of starting hundreds of deletes at once.
const BATCH_SIZE = 100;

/**
 * Hourly housekeeping for uploads created through the public API or the
 * mirror extension: delete the ones whose file was never finished (see
 * `findAbandonedUploads`), through the normal delete workflow so their
 * storage reservation and any stray objects are released. Also drops expired
 * API idempotency records.
 */
export async function sweepAbandonedUploadsWorkflow(): Promise<{
  deleteStarted: number;
  idempotencyRecordsDeleted: number;
}> {
  const uploadIds = await findAbandonedUploads(BATCH_SIZE);

  for (const uploadId of uploadIds) {
    await startChild(deleteUploadWorkflow, {
      args: [uploadId],
      // Matches makeDeleteUploadWorkflowId (workflow-ids.ts isn't
      // workflow-sandbox safe: it imports a native hash module).
      workflowId: `deleteUpload:${uploadId}:${Date.now()}`,
      taskQueue: BACKGROUND_QUEUE,
      priority: inheritPriority(),
      parentClosePolicy: ParentClosePolicy.ABANDON,
      typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadId }],
      retry: { maximumAttempts: 5 },
    });
  }

  const idempotencyRecordsDeleted = await deleteExpiredIdempotencyRecords();

  return { deleteStarted: uploadIds.length, idempotencyRecordsDeleted };
}
