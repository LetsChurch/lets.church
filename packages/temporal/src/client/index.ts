import { Client, Connection, type WorkflowOptions } from '@temporalio/client';
import PLazy from 'p-lazy';
import waitOn from 'wait-on';
import { z } from 'zod';

import type { DocumentKind } from '../activities/background/index-document';
import { BACKGROUND_QUEUE, type Priority, PRIORITY_USER } from '../queues';
import { emptySignal } from '../refs';
import { UPLOAD_ID_KEY } from '../search-attributes';
import { staticMeta } from '../util/dashboard-links';
import logger from '../util/logger';
import {
  DELIVER_NOTIFICATIONS_WORKFLOW_ID,
  makeAnnounceUploadWorkflowId,
  makeCreateUploadRecordWorkflowId,
  makeIndexDocumentWorkflowId,
  makeUpdateUploadRecordWorkflowId,
} from '../workflow-ids';
import {
  announceUploadWorkflow,
  createUploadRecordWorkflow,
  deliverNotificationsWorkflow,
  indexDocumentWorkflow,
  updateUploadRecordSignal,
  updateUploadRecordWorkflow,
} from '../workflows/background';
import type { UploadRecordCreateData } from './create-upload-record';

export type { UploadRecordCreateData } from './create-upload-record';

const moduleLogger = logger.child({ module: 'temporal' });

const { TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE } = z
  .object({
    TEMPORAL_ADDRESS: z.string(),
    // Unset (`default`) in production; dev worktrees each get their own.
    TEMPORAL_NAMESPACE: z.string().default('default'),
  })
  .parse(process.env);

async function waitOnTemporal() {
  await waitOn({ resources: [`tcp:${TEMPORAL_ADDRESS}`] });
  moduleLogger.info('Temporal is ready');
}

export const client = PLazy.from(async () => {
  await waitOnTemporal();

  return new Client({
    connection: await Connection.connect({
      address: TEMPORAL_ADDRESS,
    }),
    namespace: TEMPORAL_NAMESPACE,
  });
});

const retryOps: Pick<WorkflowOptions, 'retry'> = {
  retry: { maximumAttempts: 5 },
};

export type UploadRecordUpdateData = {
  title?: string | null;
  description?: string | null;
  license?: string;
  visibility?: string;
  publishedAt?: Date;
  userCommentsEnabled?: boolean;
  transcodingStartedAt?: Date | null;
  transcodingFinishedAt?: Date | null;
  transcodingProgress?: number;
  transcribingStartedAt?: Date | null;
  transcribingFinishedAt?: Date | null;
  transcribingProgress?: number;
  finalizedUploadKey?: string | null;
  uploadFinalizedAt?: Date | null;
  uploadFinalized?: boolean;
  uploadFinalizedById?: string | null;
  originalFileName?: string | null;
  probe?: unknown;
  variants?: string[];
  transcodePipelineVersion?: number | null;
  score?: number;
  scoreStaleAt?: Date | null;
  [key: string]: unknown;
};

export async function createUploadRecord(
  data: UploadRecordCreateData,
  creationOperationId: string,
  priority: Priority,
) {
  const res = await (
    await client
  ).workflow.start(createUploadRecordWorkflow, {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority,
    ...staticMeta({
      summary: `Create upload record${data.title ? `: ${data.title}` : ''}`,
    }),
    workflowId: makeCreateUploadRecordWorkflowId(creationOperationId),
    args: [data],
  });

  return res.result();
}

export async function updateUploadRecord(
  uploadRecordId: string,
  data: UploadRecordUpdateData,
  // Set for search-irrelevant updates (e.g. progress ticks) to avoid triggering
  // an Elasticsearch reindex. The DB write still happens; only the reindex is skipped.
  skipIndex = false,
) {
  return (await client).workflow.signalWithStart(updateUploadRecordWorkflow, {
    taskQueue: BACKGROUND_QUEUE,
    // One long-lived run per upload takes every caller's signals (transcode
    // progress keeps it alive), so a caller's priority would only apply to
    // whoever started it. It runs one small write at a time; let user edits
    // through.
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Update upload record' }),
    workflowId: makeUpdateUploadRecordWorkflowId(uploadRecordId),
    args: [uploadRecordId],
    signal: updateUploadRecordSignal,
    signalArgs: [data, skipIndex],
    typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadRecordId }],
    retry: {
      maximumAttempts: 8,
    },
  });
}

export async function indexDocument(kind: DocumentKind, uploadId: string) {
  return (await client).workflow.signalWithStart(indexDocumentWorkflow, {
    taskQueue: BACKGROUND_QUEUE,
    // Like updateUploadRecord: one run per document takes every caller.
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: `Index document (${kind})` }),
    workflowId: makeIndexDocumentWorkflowId(kind, uploadId),
    args: [kind, uploadId],
    signal: emptySignal,
    signalArgs: [],
    typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadId }],
    retry: {
      maximumAttempts: 8,
    },
  });
}

/** Have the upload's announcer check again whether it can be announced. */
export async function signalAnnounceUpload(uploadRecordId: string) {
  return (await client).workflow.signalWithStart(announceUploadWorkflow, {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Announce upload to followers' }),
    workflowId: makeAnnounceUploadWorkflowId(uploadRecordId),
    args: [uploadRecordId],
    signal: emptySignal,
    signalArgs: [],
    typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadRecordId }],
  });
}

/** Have the delivery workflow look at what is due. */
export async function signalDeliverNotifications() {
  return (await client).workflow.signalWithStart(deliverNotificationsWorkflow, {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Deliver notifications' }),
    workflowId: DELIVER_NOTIFICATIONS_WORKFLOW_ID,
    args: [],
    signal: emptySignal,
    signalArgs: [],
  });
}
