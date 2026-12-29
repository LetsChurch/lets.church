import {
  AppUser,
  Channel,
  ChannelImportSource,
  db,
  UploadRecord,
} from '@letschurch/db';
import type {
  UploadRecordCreateData,
  UploadRecordUpdateData,
} from '@letschurch/temporal/client';
import {
  BACKGROUND_QUEUE,
  GLACIER_QUEUE,
  IMPORT_QUEUE,
  PRIORITY_IMPORT,
  PRIORITY_REPROCESS,
  PRIORITY_USER,
  type Priority,
  PROBE_QUEUE,
  TRANSCODE_QUEUE,
  TRANSCRIBE_QUEUE,
} from '@letschurch/temporal/queues';
import {
  BACKFILL_ANNOTATIONS_WORKFLOW_ID,
  DELIVER_NOTIFICATIONS_WORKFLOW_ID,
  makeAnnotateTranscriptWorkflowId,
  makeAnnounceChannelWorkflowId,
  makeAnnounceUploadWorkflowId,
  makeBackupToGlacierWorkflowId,
  makeBulkMediaImportWorkflowId,
  makeCreateUploadRecordWorkflowId,
  makeDeleteStorageAuditReportWorkflowId,
  makeDeleteUploadWorkflowId,
  makeGenerateStudyGuideWorkflowId,
  makeGeocodeOrganizationWorkflowId,
  makeImportMediaWorkflowId,
  makeInvitationEmailWorkflowId,
  makeModerateCommentWorkflowId,
  makeModerateUploadWorkflowId,
  makeResearchApprovalWorkflowId,
  makePostUserRegistrationWorkflowId,
  makeProcessMediaWorkflowId,
  makeReprocessAllWorkflowId,
  makeResetPasswordWorkflowId,
  makeRestoreTranscriptWorkflowId,
  makeScheduledPublishWorkflowId,
  makeScrapeAndImportWorkflowId,
  makeStorageAuditWorkflowId,
  makeStorageMoveWorkflowId,
  makeStorageRebalanceWorkflowId,
  makeSummarizeUploadWorkflowId,
  makeSyncListmonkUserWorkflowId,
  makeUpdateUploadRecordWorkflowId,
  makeVerificationEmailWorkflowId,
  type ReprocessScope,
  RETRANSCRIBE_WORKFLOW_ID,
} from '@letschurch/temporal/workflow-ids';

export type { ReprocessScope };

import { eq } from 'drizzle-orm';

export type InvitationEmailArgs = {
  invitationId: string;
  type: 'organization' | 'channel';
};

// Type-only namespace import of every workflow export, erased at runtime so the
// SSR bundle never pulls @temporalio/workflow into web. `startBackground` /
// `signalWithStartBackground` below constrain the runtime string name to a key
// of this namespace, so renaming or removing a workflow breaks every call site
// at compile time. See https://github.com/temporalio/sdk-typescript/issues/2098.
import type * as bg from '@letschurch/temporal/workflows/background';
import type {
  BackfillAnnotationsWorkflowParams,
  BackfillFilenamesWorkflowParams,
  BackfillUploadStateSizesWorkflowParams,
  BackfillUploadStatesWorkflowParams,
  BulkBackupToGlacierWorkflowParams,
  CleanupStaleUploadStatesWorkflowParams,
  ReindexWorkflowParams,
  RetranscribeParams,
  SendVerificationEmailArgs,
} from '@letschurch/temporal/workflows/background';

export type { ReindexKind } from '@letschurch/temporal/activities/background/reindex';

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

// Runtime signal/query refs (plain { type, name } objects — no @temporalio/workflow dep).
import {
  completeResetPasswordSignal,
  emptySignal,
  getBackfillAnnotationsProgressQuery,
  getBackfillFilenamesProgressQuery,
  getBackfillProgressQuery,
  getBackfillSizesProgressQuery,
  getBulkBackupProgressQuery,
  getCleanupProgressQuery,
  getReindexProgressQuery,
  getRetranscribeProgressQuery,
  getStorageAuditProgressQuery,
  muxRenditionReadySignal,
  rebalanceCancelSignal,
  rebalancePauseSignal,
  rebalanceResumeSignal,
  updateUploadRecordSignal,
  uploadDoneReceivedQuery,
  uploadDoneSignal,
} from '@letschurch/temporal/refs';
import {
  CHANNEL_ID_KEY,
  CHANNEL_SLUG_KEY,
  IMPORT_SOURCE_ID_KEY,
  UPLOAD_ID_KEY,
  USER_ID_KEY,
  USERNAME_KEY,
} from '@letschurch/temporal/search-attributes';
// Pure (no @temporalio runtime value) — safe for the SSR bundle.
import {
  absoluteWebUrl,
  dashboardPaths,
  type LcLink,
  staticMeta,
  uploadDashboardLinks,
} from '@letschurch/temporal/util/dashboard-links';
import { xxh32 } from '@node-rs/xxhash';
import type {
  WithWorkflowArgs,
  Workflow,
  WorkflowOptions,
  WorkflowSignalWithStartOptions,
  WorkflowStartOptions,
} from '@temporalio/client';
import { withTimeout } from 'es-toolkit/promise';
import PLazy from 'p-lazy';
import waitOn from 'wait-on';
import { z } from 'zod';

import logger from '../util/logger';
import type { UploadPostProcessValue } from '../util/types';

export type {
  UploadRecordCreateData,
  UploadRecordUpdateData,
} from '@letschurch/temporal/client';

const moduleLogger = logger.child({ module: 'temporal' });

const { TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE } = z
  .object({
    TEMPORAL_ADDRESS: z.string(),
    // Unset (`default`) in production; dev worktrees each get their own.
    TEMPORAL_NAMESPACE: z.string().default('default'),
  })
  .parse(process.env);

// createRequire here is load-bearing: any static or even dynamic ESM import of
// '@temporalio/client' makes Vite/Rollup "see through" its CJS barrel and emit
// broken deep/absolute-path imports into the SSR bundle. A runtime require keeps
// the package fully opaque. See https://github.com/temporalio/sdk-typescript/issues/2098.
const requireFromHere = createRequire(import.meta.url);

export const client = PLazy.from(async () => {
  await waitOnTemporal();
  const { Client, Connection } = requireFromHere(
    '@temporalio/client',
  ) as typeof import('@temporalio/client');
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

// Names of every workflow function exported from @letschurch/temporal/workflows/background.
// `K extends BackgroundWorkflowName` binds the string name to the workflow's
// type — rename a workflow and every call site fails to compile.
export type BackgroundWorkflowName = {
  [K in keyof typeof bg]: (typeof bg)[K] extends Workflow ? K : never;
}[keyof typeof bg];

// Callers must name a priority (see PRIORITY_* in @letschurch/temporal/queues):
// Temporal's default would queue the work behind every retry.
export async function startBackground<K extends BackgroundWorkflowName>(
  name: K,
  options: WorkflowStartOptions<(typeof bg)[K]> & { priority: Priority },
) {
  // oxlint-disable-next-line temporal/require-priority -- the options type requires it
  return (await client).workflow.start<(typeof bg)[K]>(name, options);
}

export async function signalWithStartBackground<
  K extends BackgroundWorkflowName,
  SignalArgs extends unknown[] = [],
>(
  name: K,
  options: WithWorkflowArgs<
    (typeof bg)[K],
    WorkflowSignalWithStartOptions<SignalArgs>
  > & { priority: Priority },
) {
  return (await client).workflow.signalWithStart<(typeof bg)[K], SignalArgs>(
    name,
    // oxlint-disable-next-line temporal/require-priority -- the options type requires it
    options,
  );
}

// Re-export workflow ID helpers from shared package
export {
  makeBackupToGlacierWorkflowId,
  makeCreateUploadRecordWorkflowId,
  makeDeleteUploadWorkflowId,
  makeGeocodeOrganizationWorkflowId,
  makeImportMediaWorkflowId,
  makeInvitationEmailWorkflowId,
  makeModerateCommentWorkflowId,
  makeModerateUploadWorkflowId,
  makeResearchApprovalWorkflowId,
  makePostUserRegistrationWorkflowId,
  makeAnnotateTranscriptWorkflowId,
  makeProcessMediaWorkflowId,
  makeResetPasswordWorkflowId,
  makeScrapeAndImportWorkflowId,
  makeSummarizeUploadWorkflowId,
  makeUpdateUploadRecordWorkflowId,
  makeVerificationEmailWorkflowId,
};

// Storage Audit Workflow
export async function startStorageAudit(params: {
  auditId: string;
  triggeredById: string;
  shardHexLen?: number;
}) {
  return startBackground('storageAuditWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: 'Storage audit' }),
    workflowId: makeStorageAuditWorkflowId(params.auditId),
    args: [params],
  });
}

// Storage location moves (admin). Each storage_move row is created by the
// caller before starting so the admin UI shows it immediately.
export async function startMoveUploadRecord(params: {
  storageMoveId: string;
  uploadRecordId: string;
  graceSeconds?: number;
}) {
  return startBackground('moveUploadRecordWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: 'Move upload to another storage location' }),
    workflowId: makeStorageMoveWorkflowId(params.storageMoveId),
    args: [params],
  });
}

export async function startMoveOwnerImages(params: bg.MoveOwnerImagesParams) {
  return startBackground('moveOwnerImagesWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: 'Move images to another storage location' }),
    workflowId: makeStorageMoveWorkflowId(params.storageMoveId),
    args: [params],
  });
}

export async function startRebalanceStorage(
  params: Omit<bg.RebalanceStorageParams, 'state'>,
) {
  return startBackground('rebalanceStorageWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({
      summary: `Rebalance storage off ${params.sourceLocation}`,
    }),
    workflowId: makeStorageRebalanceWorkflowId(params.storageMoveId),
    args: [params],
  });
}

export async function signalRebalance(
  storageMoveId: string,
  action: 'pause' | 'resume' | 'cancel',
) {
  const handle = (await client).workflow.getHandle(
    makeStorageRebalanceWorkflowId(storageMoveId),
  );
  await handle.signal(
    action === 'pause'
      ? rebalancePauseSignal
      : action === 'resume'
        ? rebalanceResumeSignal
        : rebalanceCancelSignal,
  );
}

// Fire-and-forget S3 cleanup for a deleted audit. The DB row is removed
// synchronously by the caller; this offloads the credentialed S3 purge to the
// background worker so web never imports the S3 clients (or their env).
export async function startDeleteStorageAuditReport(params: {
  auditId: string;
}) {
  return startBackground('deleteStorageAuditReportWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: 'Delete storage audit report' }),
    workflowId: makeDeleteStorageAuditReportWorkflowId(params.auditId),
    args: [params],
  });
}

export async function getStorageAuditProgress(auditId: string) {
  try {
    const handle = (await client).workflow.getHandle(
      makeStorageAuditWorkflowId(auditId),
    );
    const description = await handle.describe();
    if (description.status.name === 'RUNNING') {
      const progress = await handle.query(getStorageAuditProgressQuery);
      return { status: 'running' as const, ...progress };
    }
    // Not running: the database row already carries the terminal status; the
    // live progress query only matters mid-flight.
    return null;
  } catch {
    // Workflow doesn't exist or is past its retention window.
    return null;
  }
}

// Web-specific workflow ID helper
function makeMultipartMediaUploadWorkflowId(
  uploadRecordId: string,
  key: string,
) {
  return `handleMultipartMediaUpload:${xxh32(uploadRecordId)}:${key}`;
}

export async function handleMultipartMediaUpload(
  uploadRecordId: string,
  storageLocation: string,
  s3UploadId: string,
  s3UploadKey: string,
  postProcess: UploadPostProcessValue,
) {
  const meta =
    postProcess === 'media' || postProcess === 'thumbnail'
      ? await db
          .select({
            channelId: UploadRecord.channelId,
            channelSlug: Channel.slug,
            userId: UploadRecord.appUserId,
            username: AppUser.username,
          })
          .from(UploadRecord)
          .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
          .innerJoin(AppUser, eq(AppUser.id, UploadRecord.appUserId))
          .where(eq(UploadRecord.id, uploadRecordId))
          .then((r) => r[0] ?? null)
      : null;

  // Resolve the dashboard deep-links once and forward them down the
  // processing tree (handleMultipart → processMedia → index/annotate/
  // summarize) so every child's User Metadata carries the same links. The
  // children run in the workflow sandbox and can't read WEB_URL themselves.
  const dashboardLinks = uploadDashboardLinks(meta?.channelId, uploadRecordId);

  return startBackground('handleMultipartMediaUploadWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    workflowId: makeMultipartMediaUploadWorkflowId(s3UploadId, s3UploadKey),
    ...staticMeta({
      summary: `Upload (${postProcess})${meta ? ` — @${meta.username}` : ''}`,
      links: dashboardLinks,
      detailLines: [
        `Upload \`${uploadRecordId}\``,
        ...(meta ? [`Channel \`${meta.channelSlug}\``] : []),
      ],
    }),
    args: [
      uploadRecordId,
      storageLocation,
      s3UploadId,
      s3UploadKey,
      postProcess,
      meta,
      dashboardLinks,
    ],
    typedSearchAttributes: [
      { key: UPLOAD_ID_KEY, value: uploadRecordId },
      ...(meta
        ? [
            { key: CHANNEL_ID_KEY, value: meta.channelId },
            { key: CHANNEL_SLUG_KEY, value: meta.channelSlug },
            { key: USER_ID_KEY, value: meta.userId },
            { key: USERNAME_KEY, value: meta.username },
          ]
        : []),
    ],
  });
}

export async function completeMultipartMediaUpload(
  s3UploadId: string,
  s3UploadKey: string,
  partETags: Array<string>,
  userId: string,
) {
  // Stamped by the web server like the dashboard's thumbnail choices
  // (`thumbnailChosenAt`), which a custom upload thumbnail is ordered against.
  // Pods' clocks are NTP-synced, so only choices within clock skew of each
  // other can be misordered. Returned so the uploader can tell whether a
  // later choice superseded their image.
  const requestedAt = new Date().toISOString();
  await (
    await client
  ).workflow
    .getHandle(makeMultipartMediaUploadWorkflowId(s3UploadId, s3UploadKey))
    .signal(uploadDoneSignal, partETags, userId, requestedAt);
  return { requestedAt };
}

/**
 * Whether a multipart upload workflow started completing its upload, or null
 * when it can't say: no worker answered in time (a query needs one, and it may
 * be down, deploying or busy), or the worker predates the query. Callers keep
 * their old behavior on null, so a missing worker never blocks them.
 */
const UPLOAD_DONE_QUERY_TIMEOUT_MS = 3_000;

async function uploadDoneReceived(handle: {
  query: (def: typeof uploadDoneReceivedQuery) => Promise<boolean>;
}): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      handle.query(uploadDoneReceivedQuery),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), UPLOAD_DONE_QUERY_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A workflow that failed, was terminated or timed out after starting to
 * complete stored nothing, though a replay still answers the query with true.
 * Only a running or successfully completed one can be completing.
 */
function mayBeCompleting(status: string) {
  return status === 'RUNNING' || status === 'COMPLETED';
}

/**
 * Whether the multipart upload workflow for this handle, which must belong to
 * `expectedUploadId`, has started completing (and hasn't failed). False when
 * it hasn't or can't say, or the workflow is missing or someone else's.
 */
export async function multipartUploadDoneReceived(
  s3UploadId: string,
  s3UploadKey: string,
  expectedUploadId: string,
): Promise<boolean> {
  const handle = (await client).workflow.getHandle(
    makeMultipartMediaUploadWorkflowId(s3UploadId, s3UploadKey),
  );
  try {
    const description = await handle.describe();
    if (
      description.typedSearchAttributes.get(UPLOAD_ID_KEY) !==
        expectedUploadId ||
      !mayBeCompleting(description.status.name)
    ) {
      return false;
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'WorkflowNotFoundError') {
      return false;
    }
    throw err;
  }
  return (await uploadDoneReceived(handle)) === true;
}

/**
 * Stop the workflow waiting on a multipart upload that the client gave up on,
 * so it doesn't sit for its day-long timeout and then abort an upload the
 * caller already aborted.
 *
 * The handle must name a workflow for this `(s3UploadId, s3UploadKey)` whose
 * `UploadId` search attribute is `expectedUploadId`:
 *
 * - `'cancelled'`: it was running and is now terminated.
 * - `'closed'`: it already ended (timed out and aborted the S3 upload, or a
 *   previous abort terminated it). Nothing is left to stop; callers may still
 *   clean up the pending record, so a retried or late abort succeeds.
 * - `'completing'`: it already started completing the upload, so it was left
 *   alone; callers must not treat it as cancelled. (A completion that lands
 *   between this check and the terminate can still be cut short; the window
 *   is the length of one round trip to Temporal.)
 * - `'missing'`: no workflow has this id. Either the handle is wrong, or the
 *   workflow ended long enough ago to pass Temporal's retention. Only the
 *   caller can tell those apart (by the record's age); until it has, this
 *   is not success.
 * - `'not_found'`: the workflow belongs to another upload. Callers that
 *   delete the upload record must not treat this as success.
 */
export async function cancelMultipartMediaUpload(
  s3UploadId: string,
  s3UploadKey: string,
  expectedUploadId: string,
): Promise<'cancelled' | 'closed' | 'completing' | 'missing' | 'not_found'> {
  const handle = (await client).workflow.getHandle(
    makeMultipartMediaUploadWorkflowId(s3UploadId, s3UploadKey),
  );

  try {
    const description = await handle.describe();
    const workflowUploadId =
      description.typedSearchAttributes.get(UPLOAD_ID_KEY);
    if (workflowUploadId !== expectedUploadId) {
      return 'not_found';
    }
    // Once `uploadDone` landed the workflow is completing the upload (or has):
    // stopping it now would leave the stored object with no record of it.
    if (
      mayBeCompleting(description.status.name) &&
      (await uploadDoneReceived(handle)) === true
    ) {
      return 'completing';
    }
    if (description.status.name !== 'RUNNING') {
      return 'closed';
    }
  } catch (err) {
    // Match by name: a value import of Temporal's error classes breaks the
    // SSR bundle (see CLAUDE.md / AGENTS.md).
    if (err instanceof Error && err.name === 'WorkflowNotFoundError') {
      return 'missing';
    }
    throw err;
  }

  // Ends between describe and here (it timed out, or a concurrent abort got
  // there first): the same as finding it closed.
  try {
    await handle.terminate('Multipart upload cancelled by client');
  } catch (err) {
    if (err instanceof Error && err.name === 'WorkflowNotFoundError') {
      return 'closed';
    }
    throw err;
  }
  return 'cancelled';
}

export async function createUploadRecord(
  data: UploadRecordCreateData,
  creationOperationId: string,
) {
  const res = await startBackground('createUploadRecordWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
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
) {
  return signalWithStartBackground<
    'updateUploadRecordWorkflow',
    [UploadRecordUpdateData, boolean?]
  >('updateUploadRecordWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Update upload record' }),
    workflowId: makeUpdateUploadRecordWorkflowId(uploadRecordId),
    args: [uploadRecordId],
    signal: updateUploadRecordSignal,
    signalArgs: [data],
    typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadRecordId }],
    retry: {
      maximumAttempts: 8,
    },
  });
}

// Have the upload's announcer check again whether followers can be told.
export async function signalAnnounceUpload(uploadRecordId: string) {
  return signalWithStartBackground('announceUploadWorkflow', {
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

// Announce a channel's uploads: all may have become announceable at once.
export async function startAnnounceChannel(channelId: string) {
  return startBackground('announceChannelWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Announce uploads after a channel change' }),
    workflowId: makeAnnounceChannelWorkflowId(channelId),
    args: [channelId],
    typedSearchAttributes: [{ key: CHANNEL_ID_KEY, value: channelId }],
  });
}

// Have the delivery workflow look at what is due.
export async function signalDeliverNotifications() {
  return signalWithStartBackground('deliverNotificationsWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Deliver notifications' }),
    workflowId: DELIVER_NOTIFICATIONS_WORKFLOW_ID,
    args: [],
    signal: emptySignal,
    signalArgs: [],
  });
}

// Arm, move, or cancel an upload's scheduled publish. The schedule lives in
// upload_record.scheduled_publish_at; this starts the per-upload timer
// workflow, or wakes the running one so it re-reads the column (and exits if
// the schedule was cleared).
export async function syncScheduledPublish(
  uploadRecordId: string,
  channelId: string,
) {
  return signalWithStartBackground('scheduledPublishUploadWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({
      summary: 'Scheduled publish',
      links: uploadDashboardLinks(channelId, uploadRecordId),
    }),
    workflowId: makeScheduledPublishWorkflowId(uploadRecordId),
    args: [uploadRecordId],
    signal: emptySignal,
    signalArgs: [],
    typedSearchAttributes: [
      { key: UPLOAD_ID_KEY, value: uploadRecordId },
      { key: CHANNEL_ID_KEY, value: channelId },
    ],
  });
}

export async function sendEmail(
  id: string,
  ...args: Parameters<typeof bg.sendEmailWorkflow>
) {
  return startBackground('sendEmailWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Send email' }),
    args,
    workflowId: id,
  });
}

export async function sendInvitationEmail(args: InvitationEmailArgs) {
  return startBackground('sendInvitationEmailWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: `Invitation email (${args.type})` }),
    args: [args],
    workflowId: makeInvitationEmailWorkflowId(args.type, args.invitationId),
  });
}

export async function sendVerificationEmail(args: SendVerificationEmailArgs) {
  return startBackground('sendVerificationEmailWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Verification email' }),
    args: [args],
    workflowId: makeVerificationEmailWorkflowId(args.userId),
  });
}

export async function resetPassword(
  id: string,
  ...args: Parameters<typeof bg.resetPasswordWorkflow>
) {
  const [userId] = args;
  return startBackground('resetPasswordWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Password reset' }),
    args,
    workflowId: makeResetPasswordWorkflowId(id),
    typedSearchAttributes: [{ key: USER_ID_KEY, value: userId }],
  });
}

export async function completeResetPassword(id: string, hash: string) {
  return (await client).workflow
    .getHandle(makeResetPasswordWorkflowId(id))
    .signal(completeResetPasswordSignal, hash);
}

export async function geocodeOrganization(id: string) {
  return startBackground('geocodeOrganizationWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Geocode organization' }),
    args: [id],
    workflowId: makeGeocodeOrganizationWorkflowId(id),
  });
}

export async function postUserRegistration(
  userId: string,
  ...args: Parameters<typeof bg.postUserRegistrationWorkflow>
) {
  const { username } = args[0];
  return startBackground('postUserRegistrationWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: `Post-registration — @${username}` }),
    args,
    workflowId: makePostUserRegistrationWorkflowId(userId),
    typedSearchAttributes: [
      { key: USER_ID_KEY, value: userId },
      { key: USERNAME_KEY, value: username },
    ],
  });
}

// Bring the listmonk Users list in line with an account. A sync already running
// is signalled to run once more, so the last pass reads the latest data.
export async function signalSyncListmonkUser(userId: string) {
  return signalWithStartBackground('syncListmonkUserWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: 'Sync account to the listmonk Users list' }),
    workflowId: makeSyncListmonkUserWorkflowId(userId),
    args: [userId],
    signal: emptySignal,
    signalArgs: [],
    typedSearchAttributes: [{ key: USER_ID_KEY, value: userId }],
  });
}

export async function deleteUpload(uploadRecordId: string) {
  // Cancelling the upload's processMedia/backupToGlacier runs happens inside
  // deleteUploadWorkflow, after it tombstones the upload and before it deletes
  // files. Cancelling here instead raced a processMedia that started just
  // after the delete request.
  const meta = await db
    .select({
      channelId: UploadRecord.channelId,
      channelSlug: Channel.slug,
      userId: UploadRecord.appUserId,
    })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadRecord.id, uploadRecordId))
    .then((r) => r[0] ?? null);

  return startBackground('deleteUploadWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({
      summary: `Delete upload${meta ? ` — ${meta.channelSlug}` : ''}`,
      links: uploadDashboardLinks(meta?.channelId, uploadRecordId),
    }),
    args: [uploadRecordId],
    workflowId: makeDeleteUploadWorkflowId(uploadRecordId),
    typedSearchAttributes: [
      { key: UPLOAD_ID_KEY, value: uploadRecordId },
      ...(meta
        ? [
            { key: CHANNEL_ID_KEY, value: meta.channelId },
            { key: CHANNEL_SLUG_KEY, value: meta.channelSlug },
            { key: USER_ID_KEY, value: meta.userId },
          ]
        : []),
    ],
  });
}

export async function importMedia(
  ...args: Parameters<typeof bg.importMediaWorkflow>
) {
  const { url, username, channelSlug, importSourceId } = args[0];

  // Resolve the channel id from its slug and capture WEB_URL here (the
  // workflow sandbox can read neither) so importMediaWorkflow can deep-link
  // its processing children to the upload's dashboard page once the upload
  // record is created.
  const channelId = await db.query.Channel.findFirst({
    columns: { id: true },
    where: (t, { eq }) => eq(t.slug, channelSlug),
  }).then((c) => c?.id ?? null);
  const enrichedArgs: typeof args = [
    { ...args[0], channelId, webUrl: process.env.WEB_URL },
  ];

  return startBackground('importMediaWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_IMPORT },
    ...staticMeta({
      summary: `Import media — @${username}/${channelSlug}`,
      links: [{ href: url, text: 'Source media' }],
    }),
    args: enrichedArgs,
    workflowId: makeImportMediaWorkflowId(url),
    typedSearchAttributes: [
      { key: USERNAME_KEY, value: username },
      { key: CHANNEL_SLUG_KEY, value: channelSlug },
      ...(importSourceId
        ? [{ key: IMPORT_SOURCE_ID_KEY, value: importSourceId }]
        : []),
    ],
  });
}

type MuxImportRecordingParams = Parameters<
  typeof bg.muxImportRecordingWorkflow
>[0];

function makeMuxImportRecordingWorkflowId(uploadRecordId: string) {
  return `muxImportRecording:${uploadRecordId}`;
}

function muxImportSearchAttributes({
  uploadRecordId,
  channelSlug,
}: MuxImportRecordingParams) {
  return [
    { key: UPLOAD_ID_KEY, value: uploadRecordId },
    ...(channelSlug ? [{ key: CHANNEL_SLUG_KEY, value: channelSlug }] : []),
  ];
}

// Start the import workflow for a finished broadcast (called when the live
// stream goes idle). The workflow then waits for the rendition-ready signal
// before downloading. Workflow id is keyed on the upload record, so this and
// the signal below converge on a single execution.
export async function startMuxImportRecording(
  params: MuxImportRecordingParams,
) {
  return startBackground('muxImportRecordingWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_IMPORT },
    args: [params],
    workflowId: makeMuxImportRecordingWorkflowId(params.uploadRecordId),
    typedSearchAttributes: muxImportSearchAttributes(params),
  });
}

// Signal the import workflow that the downloadable MP4 is ready (called when
// the static-rendition-ready webhook fires). signalWithStart so it also starts
// the workflow if the idle event was somehow missed.
export async function signalMuxRenditionReady(
  params: MuxImportRecordingParams,
) {
  return signalWithStartBackground<'muxImportRecordingWorkflow', []>(
    'muxImportRecordingWorkflow',
    {
      ...retryOps,
      taskQueue: BACKGROUND_QUEUE,
      priority: { priorityKey: PRIORITY_IMPORT },
      args: [params],
      workflowId: makeMuxImportRecordingWorkflowId(params.uploadRecordId),
      signal: muxRenditionReadySignal,
      signalArgs: [],
      typedSearchAttributes: muxImportSearchAttributes(params),
    },
  );
}

export async function waitOnTemporal() {
  moduleLogger.info('Waiting for Temporal');

  await waitOn({
    resources: [`tcp:${TEMPORAL_ADDRESS}`],
  });

  moduleLogger.info('Temporal is available!');
}

const MIGRATE_VIEW_RANGES_WORKFLOW_ID = 'migrateViewRanges';

export async function cancelMigrateViewRanges() {
  const handle = (await client).workflow.getHandle(
    MIGRATE_VIEW_RANGES_WORKFLOW_ID,
  );
  await handle.cancel();
}

// Backfill Upload States Workflow
const BACKFILL_UPLOAD_STATES_WORKFLOW_ID = 'backfillUploadStates';

export async function startBackfillUploadStates(
  params: BackfillUploadStatesWorkflowParams,
) {
  return startBackground('backfillUploadStatesWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: 'Backfill upload states' }),
    workflowId: BACKFILL_UPLOAD_STATES_WORKFLOW_ID,
    args: [params],
  });
}

export async function getBackfillUploadStatesProgress() {
  try {
    const handle = (await client).workflow.getHandle(
      BACKFILL_UPLOAD_STATES_WORKFLOW_ID,
    );
    const description = await handle.describe();

    if (description.status.name === 'RUNNING') {
      const progress = await handle.query(getBackfillProgressQuery);
      return {
        status: 'running' as const,
        ...progress,
      };
    }

    if (description.status.name === 'COMPLETED') {
      return {
        status: 'completed' as const,
        totalCreated: 0,
        remaining: 0,
        batchesCompleted: 0,
      };
    }

    return {
      status: description.status.name.toLowerCase() as
        | 'failed'
        | 'cancelled'
        | 'terminated'
        | 'timed_out',
      totalCreated: 0,
      remaining: 0,
      batchesCompleted: 0,
    };
  } catch {
    // Workflow doesn't exist
    return null;
  }
}

export async function cancelBackfillUploadStates() {
  const handle = (await client).workflow.getHandle(
    BACKFILL_UPLOAD_STATES_WORKFLOW_ID,
  );
  await handle.cancel();
}

// Cleanup Stale Upload States Workflow
const CLEANUP_STALE_UPLOAD_STATES_WORKFLOW_ID = 'cleanupStaleUploadStates';

export async function startCleanupStaleUploadStates(
  params: CleanupStaleUploadStatesWorkflowParams,
) {
  return startBackground('cleanupStaleUploadStatesWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: 'Cleanup stale upload states' }),
    workflowId: CLEANUP_STALE_UPLOAD_STATES_WORKFLOW_ID,
    args: [params],
  });
}

export async function getCleanupStaleUploadStatesProgress() {
  try {
    const handle = (await client).workflow.getHandle(
      CLEANUP_STALE_UPLOAD_STATES_WORKFLOW_ID,
    );
    const description = await handle.describe();

    if (description.status.name === 'RUNNING') {
      const progress = await handle.query(getCleanupProgressQuery);
      return {
        status: 'running' as const,
        ...progress,
      };
    }

    if (description.status.name === 'COMPLETED') {
      return {
        status: 'completed' as const,
        totalDeleted: 0,
        remaining: 0,
        batchesCompleted: 0,
      };
    }

    return {
      status: description.status.name.toLowerCase() as
        | 'failed'
        | 'cancelled'
        | 'terminated',
      totalDeleted: 0,
      remaining: 0,
      batchesCompleted: 0,
    };
  } catch (_error) {
    return null;
  }
}

export async function cancelCleanupStaleUploadStates() {
  const handle = (await client).workflow.getHandle(
    CLEANUP_STALE_UPLOAD_STATES_WORKFLOW_ID,
  );
  await handle.cancel();
}

// Bulk Backup to Glacier Workflow
const BULK_BACKUP_WORKFLOW_ID = 'bulkBackupToGlacier';

export async function startBulkBackupToGlacier(
  params: BulkBackupToGlacierWorkflowParams,
) {
  return startBackground('bulkBackupToGlacierWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: 'Bulk backup to Glacier' }),
    workflowId: BULK_BACKUP_WORKFLOW_ID,
    args: [params],
  });
}

export async function getBulkBackupToGlacierProgress() {
  try {
    const handle = (await client).workflow.getHandle(BULK_BACKUP_WORKFLOW_ID);
    const description = await handle.describe();

    if (description.status.name === 'RUNNING') {
      const progress = await handle.query(getBulkBackupProgressQuery);
      return {
        status: 'running' as const,
        ...progress,
      };
    }

    if (description.status.name === 'COMPLETED') {
      return {
        status: 'completed' as const,
        totalStarted: 0,
        batchesCompleted: 0,
        remaining: 0,
      };
    }

    return {
      status: description.status.name.toLowerCase() as
        | 'failed'
        | 'cancelled'
        | 'terminated'
        | 'timed_out',
      totalStarted: 0,
      batchesCompleted: 0,
      remaining: 0,
    };
  } catch {
    // Workflow doesn't exist
    return null;
  }
}

export async function cancelBulkBackupToGlacier() {
  const handle = (await client).workflow.getHandle(BULK_BACKUP_WORKFLOW_ID);
  await handle.cancel();
}

// Backfill Upload State Sizes Workflow
const BACKFILL_SIZES_WORKFLOW_ID = 'backfillUploadStateSizes';

export async function startBackfillUploadStateSizes(
  params: BackfillUploadStateSizesWorkflowParams,
) {
  return startBackground('backfillUploadStateSizesWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: 'Backfill upload-state sizes' }),
    workflowId: BACKFILL_SIZES_WORKFLOW_ID,
    args: [params],
  });
}

export async function getBackfillUploadStateSizesProgress() {
  try {
    const handle = (await client).workflow.getHandle(
      BACKFILL_SIZES_WORKFLOW_ID,
    );
    const description = await handle.describe();

    if (description.status.name === 'RUNNING') {
      const progress = await handle.query(getBackfillSizesProgressQuery);
      return {
        status: 'running' as const,
        ...progress,
      };
    }

    if (description.status.name === 'COMPLETED') {
      return {
        status: 'completed' as const,
        totalUpdated: 0,
        totalSkipped: 0,
        remaining: 0,
        batchesCompleted: 0,
      };
    }

    return {
      status: description.status.name.toLowerCase() as
        | 'failed'
        | 'cancelled'
        | 'terminated'
        | 'timed_out',
      totalUpdated: 0,
      totalSkipped: 0,
      remaining: 0,
      batchesCompleted: 0,
    };
  } catch {
    // Workflow doesn't exist
    return null;
  }
}

export async function cancelBackfillUploadStateSizes() {
  const handle = (await client).workflow.getHandle(BACKFILL_SIZES_WORKFLOW_ID);
  await handle.cancel();
}

const BACKFILL_FILENAMES_WORKFLOW_ID = 'backfillOriginalFilenames';

export async function startBackfillFilenames(
  params: BackfillFilenamesWorkflowParams,
) {
  return startBackground('backfillFilenamesWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: 'Backfill original filenames' }),
    workflowId: BACKFILL_FILENAMES_WORKFLOW_ID,
    args: [params],
  });
}

export async function getBackfillFilenamesProgress() {
  try {
    const handle = (await client).workflow.getHandle(
      BACKFILL_FILENAMES_WORKFLOW_ID,
    );
    const description = await handle.describe();

    if (description.status.name === 'RUNNING') {
      const progress = await handle.query(getBackfillFilenamesProgressQuery);
      return { status: 'running' as const, ...progress };
    }

    if (description.status.name === 'COMPLETED') {
      return { status: 'completed' as const };
    }

    if (description.status.name === 'CANCELLED') {
      return { status: 'cancelled' as const };
    }

    return { status: 'failed' as const };
  } catch {
    // Workflow doesn't exist
    return null;
  }
}

export async function cancelBackfillFilenames() {
  const handle = (await client).workflow.getHandle(
    BACKFILL_FILENAMES_WORKFLOW_ID,
  );
  await handle.cancel();
}

// Import Source Scheduler Workflows

/**
 * Start a Temporal Schedule for an import source.
 * One schedule per import source.
 */
export async function startImportSourceScheduler(importSourceId: string) {
  // Fetch import source details
  const importSource = await db.query.ChannelImportSource.findFirst({
    where: (t, { eq }) => eq(t.id, importSourceId),
    columns: {
      url: true,
      cronSchedule: true,
      timezone: true,
    },
    with: {
      channel: { columns: { id: true, slug: true, name: true } },
      createdBy: { columns: { id: true, username: true } },
    },
  });

  if (!importSource) {
    throw new Error(`Import source ${importSourceId} not found`);
  }

  const scheduleId = `import:${importSource.channel.slug}:${importSourceId}`;

  const temporalClient = await client;
  const schedule = await (async () => {
    const existing = temporalClient.schedule.getHandle(scheduleId);
    try {
      const description = await existing.describe();
      if (description.state.paused) {
        await existing.unpause('Import source enabled by an administrator');
      }
      return existing;
    } catch {
      return temporalClient.schedule.create({
        scheduleId,
        spec: {
          cronExpressions: [
            `CRON_TZ=${importSource.timezone} ${importSource.cronSchedule}`,
          ],
        },
        action: {
          type: 'startWorkflow',
          workflowType:
            'scrapeAndImportWorkflow' satisfies BackgroundWorkflowName,
          args: [importSourceId, undefined, process.env.WEB_URL],
          taskQueue: BACKGROUND_QUEUE,
          workflowId: makeScrapeAndImportWorkflowId(
            importSource.channel.slug,
            importSourceId,
            'scheduled',
          ),
          typedSearchAttributes: [
            { key: IMPORT_SOURCE_ID_KEY, value: importSourceId },
            { key: CHANNEL_ID_KEY, value: importSource.channel.id },
            { key: CHANNEL_SLUG_KEY, value: importSource.channel.slug },
            ...(importSource.createdBy
              ? [
                  { key: USER_ID_KEY, value: importSource.createdBy.id },
                  {
                    key: USERNAME_KEY,
                    value: importSource.createdBy.username,
                  },
                ]
              : []),
          ],
        },
        memo: {
          channelName: importSource.channel.name,
          channelSlug: importSource.channel.slug,
          sourceUrl: importSource.url,
          description: `Import schedule for ${importSource.channel.name} from ${new URL(importSource.url).hostname}`,
        },
      });
    }
  })();

  // Update database status to RUNNING
  await db
    .update(ChannelImportSource)
    .set({
      workflowStatus: 'RUNNING',
      workflowId: scheduleId,
      lastErrorAt: null,
      lastErrorMessage: null,
      updatedAt: new Date(),
    })
    .where(eq(ChannelImportSource.id, importSourceId));

  return schedule;
}

/**
 * Pause an import source schedule and update database status.
 */
export async function cancelImportSourceScheduler(importSourceId: string) {
  // Fetch channel slug to construct schedule ID
  const importSource = await db.query.ChannelImportSource.findFirst({
    where: (t, { eq }) => eq(t.id, importSourceId),
    columns: {},
    with: {
      channel: {
        columns: { slug: true },
      },
    },
  });

  if (!importSource) {
    throw new Error(`Import source ${importSourceId} not found`);
  }

  const scheduleId = `import:${importSource.channel.slug}:${importSourceId}`;

  // Pause the schedule
  const handle = (await client).schedule.getHandle(scheduleId);
  await handle.pause();

  await db
    .update(ChannelImportSource)
    .set({ workflowStatus: 'PAUSED', workflowId: null, updatedAt: new Date() })
    .where(eq(ChannelImportSource.id, importSourceId));
}

/**
 * Delete an import source schedule completely.
 */
export async function deleteImportSourceScheduler(importSourceId: string) {
  // Fetch channel slug to construct schedule ID
  const importSource = await db.query.ChannelImportSource.findFirst({
    where: (t, { eq }) => eq(t.id, importSourceId),
    columns: {},
    with: {
      channel: {
        columns: { slug: true },
      },
    },
  });

  if (!importSource) {
    throw new Error(`Import source ${importSourceId} not found`);
  }

  const scheduleId = `import:${importSource.channel.slug}:${importSourceId}`;

  // Delete the schedule
  const handle = (await client).schedule.getHandle(scheduleId);
  await handle.delete();
}

// Responder-facing links for an import-source-scoped workflow: the channel's
// dashboard and the admin import-sources page (mirrors the scrape-and-import
// PagerDuty alert links).
function importSourceLinks(channelId: string): LcLink[] {
  const links: LcLink[] = [];
  const channelHref = absoluteWebUrl(dashboardPaths.channel(channelId));
  if (channelHref) {
    links.push({ href: channelHref, text: 'Channel dashboard' });
  }
  const adminHref = absoluteWebUrl(dashboardPaths.adminImportSources());
  if (adminHref) {
    links.push({ href: adminHref, text: 'Import sources (admin)' });
  }
  return links;
}

/**
 * Trigger a manual scrape and import for an import source.
 * This is a one-time operation, separate from the scheduled workflow.
 */
export async function triggerManualImport(importSourceId: string) {
  // Fetch channel info for friendly workflow ID and search attributes
  const importSource = await db.query.ChannelImportSource.findFirst({
    where: (t, { eq }) => eq(t.id, importSourceId),
    columns: {},
    with: {
      channel: { columns: { id: true, slug: true } },
      createdBy: { columns: { id: true, username: true } },
    },
  });

  if (!importSource) {
    throw new Error(`Import source ${importSourceId} not found`);
  }

  return startBackground('scrapeAndImportWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_IMPORT },
    ...staticMeta({
      summary: `Manual scrape & import — ${importSource.channel.slug}`,
      links: importSourceLinks(importSource.channel.id),
    }),
    workflowId: makeScrapeAndImportWorkflowId(
      importSource.channel.slug,
      importSourceId,
      'manual',
    ),
    // 2nd arg (importHistory) omitted for a live scrape; 3rd is WEB_URL so
    // imported uploads' processing children get dashboard deep-links.
    args: [importSourceId, undefined, process.env.WEB_URL],
    typedSearchAttributes: [
      { key: IMPORT_SOURCE_ID_KEY, value: importSourceId },
      { key: CHANNEL_ID_KEY, value: importSource.channel.id },
      { key: CHANNEL_SLUG_KEY, value: importSource.channel.slug },
      ...(importSource.createdBy
        ? [
            { key: USER_ID_KEY, value: importSource.createdBy.id },
            { key: USERNAME_KEY, value: importSource.createdBy.username },
          ]
        : []),
    ],
  });
}

/**
 * Trigger a one-time import from media items parsed from an uploaded CSV.
 * Each item becomes its own importMediaWorkflow, using the same channel
 * defaults as the single-URL import. Recurring import sources are not used.
 */
export async function triggerBulkMediaImport(
  channelId: string,
  userId: string,
  filename: string,
  items: Array<{
    url: string;
    title: string;
    description?: string;
    publishedAt?: string;
    thumbnailUrl?: string;
  }>,
  // Place item N in this series at rank `firstRank + N` (see
  // `resolveImportSeries`).
  series?: { id: string; firstRank: number },
) {
  const [channel, user] = await Promise.all([
    db.query.Channel.findFirst({
      where: (t, { eq }) => eq(t.id, channelId),
      columns: {
        id: true,
        slug: true,
        defaultUploadLicense: true,
        defaultUploadVisibility: true,
        defaultUploadCommentsEnabled: true,
      },
    }),
    db.query.AppUser.findFirst({
      where: (t, { eq }) => eq(t.id, userId),
      columns: { id: true, username: true },
    }),
  ]);

  if (!channel) {
    throw new Error(`Channel ${channelId} not found`);
  }
  if (!user) {
    throw new Error(`User ${userId} not found`);
  }

  // Internal coordinator workflows keep Temporal payloads and event histories
  // bounded. They are not an import limit: every CSV item is dispatched as an
  // independent importMediaWorkflow.
  const batchSize = 250;
  const batches = Array.from(
    { length: Math.ceil(items.length / batchSize) },
    (_, index) => items.slice(index * batchSize, (index + 1) * batchSize),
  );
  const bulkImportId = randomUUID();
  const displayFilename = filename.replaceAll(/[\r\n`]/g, ' ');
  const channelHref = absoluteWebUrl(dashboardPaths.channel(channel.id));
  const channelLinks: LcLink[] = channelHref
    ? [{ href: channelHref, text: 'Channel dashboard' }]
    : [];
  const typedSearchAttributes = [
    { key: CHANNEL_ID_KEY, value: channel.id },
    { key: CHANNEL_SLUG_KEY, value: channel.slug },
    { key: USER_ID_KEY, value: user.id },
    { key: USERNAME_KEY, value: user.username },
  ];

  let nextBatchIndex = 0;
  const startNextBatch = async () => {
    while (nextBatchIndex < batches.length) {
      const batchIndex = nextBatchIndex++;
      const batch = batches[batchIndex]!;
      await startBackground('bulkImportMediaWorkflow', {
        ...retryOps,
        taskQueue: BACKGROUND_QUEUE,
        priority: { priorityKey: PRIORITY_IMPORT },
        ...staticMeta({
          summary: `Bulk import — ${channel.slug}`,
          detailLines: [
            `File \`${displayFilename}\``,
            `${items.length.toLocaleString()} total media items`,
            `${batch.length.toLocaleString()} items dispatched by this coordinator`,
          ],
          links: channelLinks,
        }),
        workflowId: makeBulkMediaImportWorkflowId(
          channel.slug,
          bulkImportId,
          batchIndex,
        ),
        args: [
          {
            bulkImportId,
            firstItemIndex: batchIndex * batchSize,
            channelId: channel.id,
            channelSlug: channel.slug,
            userId: user.id,
            username: user.username,
            license: channel.defaultUploadLicense ?? 'STANDARD',
            visibility: channel.defaultUploadVisibility ?? 'PUBLIC',
            userCommentsEnabled: channel.defaultUploadCommentsEnabled ?? true,
            webUrl: process.env.WEB_URL,
            series,
            items: batch,
          },
        ],
        typedSearchAttributes,
      });
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(10, batches.length) }, async () =>
      startNextBatch(),
    ),
  );
  return { bulkImportId, workflowCount: batches.length };
}

/**
 * Trigger a one-time import of every media item in an RSS/podcast feed. The
 * worker fetches and orders the feed (the web app never fetches the
 * user-supplied URL), then fans out through the same per-item import workflows
 * as a CSV bulk import.
 */
export async function triggerFeedImport(
  channelId: string,
  userId: string,
  feedUrl: string,
  {
    license,
    series,
  }: { license?: string; series?: { id: string; firstRank: number } } = {},
) {
  const [channel, user] = await Promise.all([
    db.query.Channel.findFirst({
      where: (t, { eq }) => eq(t.id, channelId),
      columns: {
        id: true,
        slug: true,
        defaultUploadLicense: true,
        defaultUploadVisibility: true,
        defaultUploadCommentsEnabled: true,
      },
    }),
    db.query.AppUser.findFirst({
      where: (t, { eq }) => eq(t.id, userId),
      columns: { id: true, username: true },
    }),
  ]);

  if (!channel) {
    throw new Error(`Channel ${channelId} not found`);
  }
  if (!user) {
    throw new Error(`User ${userId} not found`);
  }

  const feedImportId = randomUUID();
  const channelHref = absoluteWebUrl(dashboardPaths.channel(channel.id));

  await startBackground('importFeedWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_IMPORT },
    ...staticMeta({
      summary: `Feed import — ${channel.slug}`,
      detailLines: [`Feed \`${feedUrl.replaceAll(/[\r\n`]/g, ' ')}\``],
      links: [
        { href: feedUrl, text: 'Source feed' },
        ...(channelHref
          ? [{ href: channelHref, text: 'Channel dashboard' }]
          : []),
      ],
    }),
    workflowId: `importFeed:${channel.slug}:${feedImportId}`,
    args: [
      {
        feedImportId,
        feedUrl,
        channelId: channel.id,
        channelSlug: channel.slug,
        userId: user.id,
        username: user.username,
        ...(license ? { license } : {}),
        defaultLicense: channel.defaultUploadLicense ?? 'STANDARD',
        visibility: channel.defaultUploadVisibility ?? 'PUBLIC',
        userCommentsEnabled: channel.defaultUploadCommentsEnabled ?? true,
        webUrl: process.env.WEB_URL,
        series,
      },
    ],
    typedSearchAttributes: [
      { key: CHANNEL_ID_KEY, value: channel.id },
      { key: CHANNEL_SLUG_KEY, value: channel.slug },
      { key: USER_ID_KEY, value: user.id },
      { key: USERNAME_KEY, value: user.username },
    ],
  });

  return { feedImportId };
}

/**
 * Trigger a historical import from a durable staged batch. Workflow history
 * receives identifiers only; item payloads stay in PostgreSQL.
 */
export async function triggerHistoricalImport(
  importSourceId: string,
  batchId: string,
) {
  const importSource = await db.query.ChannelImportSource.findFirst({
    where: (t, { eq }) => eq(t.id, importSourceId),
    columns: {},
    with: {
      channel: { columns: { id: true, slug: true } },
      createdBy: { columns: { id: true, username: true } },
    },
  });

  if (!importSource) {
    throw new Error(`Import source ${importSourceId} not found`);
  }

  return startBackground('scrapeAndImportWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_IMPORT },
    ...staticMeta({
      summary: `Historical import — ${importSource.channel.slug}`,
      links: importSourceLinks(importSource.channel.id),
    }),
    workflowId: makeScrapeAndImportWorkflowId(
      importSource.channel.slug,
      importSourceId,
      'historical',
      batchId,
    ),
    workflowIdReusePolicy: 'ALLOW_DUPLICATE_FAILED_ONLY',
    workflowIdConflictPolicy: 'USE_EXISTING',
    args: [importSourceId, batchId, process.env.WEB_URL],
    typedSearchAttributes: [
      { key: IMPORT_SOURCE_ID_KEY, value: importSourceId },
      { key: CHANNEL_ID_KEY, value: importSource.channel.id },
      { key: CHANNEL_SLUG_KEY, value: importSource.channel.slug },
      ...(importSource.createdBy
        ? [
            { key: USER_ID_KEY, value: importSource.createdBy.id },
            { key: USERNAME_KEY, value: importSource.createdBy.username },
          ]
        : []),
    ],
  });
}

// (Re-)index one search document — an upload's lc_media_v1 doc, or an
// lc_organizations / lc_channels doc. Signal-with-start on a stable id: if an
// index run for the same document is already in flight, it's signalled and
// runs once more, so the final pass always reads the row as of this call
// (a plain start would either fail on the duplicate id or let the in-flight run
// finish with pre-edit data).
export async function startIndexDocument(
  kind: 'media' | 'organization' | 'channel',
  id: string,
) {
  return signalWithStartBackground('indexDocumentWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    workflowId: `indexDocument:${kind}:${id}`,
    args: [kind, id],
    signal: emptySignal,
    signalArgs: [],
  });
}

export async function startIndexMediaDocument(uploadRecordId: string) {
  return startIndexDocument('media', uploadRecordId);
}

// Sync a channel's lc_channels doc and the channel fields denormalized onto its
// uploads' lc_media_v1 docs (name, visibility, approval). Same signal-with-start
// coalescing as startIndexDocument.
export async function startSyncChannelDocuments(channelId: string) {
  return signalWithStartBackground('syncChannelDocumentsWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    workflowId: `syncChannelDocuments:${channelId}`,
    args: [channelId],
    signal: emptySignal,
    signalArgs: [],
  });
}

// Remove a standalone channel/organization search doc after its row is gone.
export async function startDeleteSearchDocument(
  kind: 'channel' | 'organization',
  id: string,
) {
  return startBackground('deleteSearchDocumentWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    workflowId: `deleteSearchDocument:${kind}:${id}:${randomUUID()}`,
    args: [kind, id],
  });
}

// Reindex Workflow

function makeReindexWorkflowId(kind: ReindexWorkflowParams['kind']) {
  return `reindex:${kind}`;
}

export async function startReindex(params: ReindexWorkflowParams) {
  return startBackground('reindexWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: `Reindex (${params.kind})` }),
    workflowId: makeReindexWorkflowId(params.kind),
    args: [params],
  });
}

export async function getReindexProgress(kind: ReindexWorkflowParams['kind']) {
  try {
    const handle = (await client).workflow.getHandle(
      makeReindexWorkflowId(kind),
    );
    const description = await handle.describe();

    if (description.status.name === 'RUNNING') {
      const progress = await handle.query(getReindexProgressQuery);
      return { status: 'running' as const, ...progress };
    }

    if (description.status.name === 'COMPLETED') {
      return {
        status: 'completed' as const,
        totalIndexed: 0,
        activeShards: 0,
        total: 0,
      };
    }

    return {
      status: description.status.name.toLowerCase() as
        | 'failed'
        | 'cancelled'
        | 'terminated'
        | 'timed_out',
      totalIndexed: 0,
      activeShards: 0,
      total: 0,
    };
  } catch {
    return null;
  }
}

export async function cancelReindex(kind: ReindexWorkflowParams['kind']) {
  const handle = (await client).workflow.getHandle(makeReindexWorkflowId(kind));
  await handle.cancel();
}

// Reprocess Workflows

// Resolve channel slug from id for typedSearchAttributes on channel-scoped
// reprocess workflows. Returns null for non-channel scopes or missing
// channels — both are silently dropped from the attribute list.
async function lookupChannelScopeSlug(
  scope: ReprocessScope,
): Promise<string | null> {
  if (scope.kind !== 'channel') return null;
  const channel = await db.query.Channel.findFirst({
    columns: { slug: true },
    where: (t, { eq }) => eq(t.id, scope.channelId),
  });
  return channel?.slug ?? null;
}

export async function startReprocess(
  scope: ReprocessScope,
  processingScope: 'transcode' | 'transcribe' | 'everything' = 'transcode',
  options: {
    skipProbe?: boolean;
    dateStart?: string;
    dateEnd?: string;
    videoOnly?: boolean;
    olderTranscriptOnly?: boolean;
  } = {},
) {
  const channelSlug = await lookupChannelScopeSlug(scope);
  return startBackground('reprocessAllWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({
      summary: `Reprocess all (${processingScope})${channelSlug ? ` — ${channelSlug}` : ''}`,
    }),
    workflowId: makeReprocessAllWorkflowId(scope),
    args: [
      scope,
      processingScope,
      null,
      {
        skipProbe: options.skipProbe ?? true,
        dateStart: options.dateStart,
        dateEnd: options.dateEnd,
        videoOnly: options.videoOnly ?? false,
        olderTranscriptOnly: options.olderTranscriptOnly ?? false,
        // Captured here (where WEB_URL is readable) so each per-upload
        // processMedia child can carry dashboard deep-links — the workflow
        // sandbox can't read process.env itself.
        webUrl: process.env.WEB_URL,
      },
    ],
    typedSearchAttributes:
      scope.kind === 'channel'
        ? [
            { key: CHANNEL_ID_KEY, value: scope.channelId },
            ...(channelSlug
              ? [{ key: CHANNEL_SLUG_KEY, value: channelSlug }]
              : []),
          ]
        : [],
  });
}

export async function getReprocessWorkflowStatus(scope: ReprocessScope) {
  try {
    const handle = (await client).workflow.getHandle(
      makeReprocessAllWorkflowId(scope),
    );
    const description = await handle.describe();
    return description.status.name.toLowerCase() as
      | 'running'
      | 'completed'
      | 'failed'
      | 'canceled'
      | 'terminated'
      | 'timed_out';
  } catch {
    return null;
  }
}

export async function cancelReprocess(scope: ReprocessScope) {
  const handle = (await client).workflow.getHandle(
    makeReprocessAllWorkflowId(scope),
  );
  await handle.cancel();
}

// Annotation backfill (docs/annotation-evaluation.md)

// Kept with the run, so its page can offer to resume it without a worker.
const backfillAnnotationsMemoSchema = z.object({
  since: z.string(),
  strategy: z.string(),
  limit: z.number().nullable(),
});

const backfillAnnotationsHandle = async () =>
  (await client).workflow.getHandle(BACKFILL_ANNOTATIONS_WORKFLOW_ID);

export async function startBackfillAnnotations({
  since,
  strategy,
  limit,
}: Required<Pick<BackfillAnnotationsWorkflowParams, 'since' | 'strategy'>> &
  Pick<BackfillAnnotationsWorkflowParams, 'limit'>) {
  // No workflow retry: its activities already wait out an outage, and a retry
  // would start counting toward `limit` again.
  return startBackground('backfillAnnotationsWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({ summary: `Backfill annotations (${strategy})` }),
    workflowId: BACKFILL_ANNOTATIONS_WORKFLOW_ID,
    memo: { since, strategy, limit: limit ?? null },
    args: [{ since, strategy, limit }],
  });
}

/** The latest run, or null when there is none that Temporal remembers. */
export async function getBackfillAnnotationsRun() {
  const handle = await backfillAnnotationsHandle();
  try {
    const { status, memo } = await handle.describe();
    return {
      status: status.name.toLowerCase(),
      // Missing when the run was started by hand.
      options: backfillAnnotationsMemoSchema.safeParse(memo).data ?? null,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'WorkflowNotFoundError') {
      return null;
    }
    throw err;
  }
}

/** Why the latest run failed as a whole, once it has. */
export async function getBackfillAnnotationsFailure() {
  const handle = await backfillAnnotationsHandle();
  try {
    await withTimeout(() => handle.result(), 5000);
    return null;
  } catch (err) {
    let cause = err;
    while (cause instanceof Error && cause.cause instanceof Error) {
      cause = cause.cause;
    }
    return cause instanceof Error ? cause.message : String(cause);
  }
}

/**
 * How far the latest run is, or got. Null when no worker answers in time: only
 * a worker can, and Temporal waits a long time for one that is restarting.
 */
export async function getBackfillAnnotationsProgress() {
  const handle = await backfillAnnotationsHandle();
  return withTimeout(
    () => handle.query(getBackfillAnnotationsProgressQuery),
    5000,
  ).catch(() => null);
}

export async function cancelBackfillAnnotations() {
  await (await backfillAnnotationsHandle()).cancel();
}

// Retranscription (docs/cohere-transcribe-2-migration.md)

export async function startRetranscribe(
  params: Omit<RetranscribeParams, 'webUrl' | 'runId' | 'picked' | 'total'>,
) {
  // No workflow retry: its activities already wait out an outage, and a retry
  // would start counting toward `limit` again.
  return startBackground('retranscribeWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_REPROCESS },
    ...staticMeta({
      summary: `Retranscribe (${params.mode}${params.dryRun ? ', dry run' : ''})`,
    }),
    workflowId: RETRANSCRIBE_WORKFLOW_ID,
    args: [{ ...params, webUrl: process.env.WEB_URL }],
  });
}

/** Null when no run has ever started, or Temporal has forgotten it. */
export async function getRetranscribeStatus() {
  const handle = (await client).workflow.getHandle(RETRANSCRIBE_WORKFLOW_ID);
  try {
    return (await handle.describe()).status.name.toLowerCase();
  } catch (err) {
    if (err instanceof Error && err.name === 'WorkflowNotFoundError') {
      return null;
    }
    throw err;
  }
}

/** Why the latest run failed as a whole, once it has. */
export async function getRetranscribeFailure() {
  const handle = (await client).workflow.getHandle(RETRANSCRIBE_WORKFLOW_ID);
  try {
    await withTimeout(() => handle.result(), 5000);
    return 'unknown';
  } catch (err) {
    let cause = err;
    while (cause instanceof Error && cause.cause instanceof Error) {
      cause = cause.cause;
    }
    return cause instanceof Error ? cause.message : String(cause);
  }
}

/**
 * Null when no worker answers in time: only a worker can, and Temporal waits a
 * long time for one that is busy or restarting.
 */
export async function getRetranscribeProgress() {
  const handle = (await client).workflow.getHandle(RETRANSCRIBE_WORKFLOW_ID);
  return withTimeout(
    () => handle.query(getRetranscribeProgressQuery),
    5000,
  ).catch(() => null);
}

export async function cancelRetranscribe() {
  await (await client).workflow.getHandle(RETRANSCRIBE_WORKFLOW_ID).cancel();
}

export async function startRestoreTranscript(uploadRecordId: string) {
  return startBackground('restoreTranscriptWorkflow', {
    ...retryOps,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    ...staticMeta({ summary: `Restore the transcript of ${uploadRecordId}` }),
    workflowId: makeRestoreTranscriptWorkflowId(uploadRecordId),
    args: [uploadRecordId],
    typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadRecordId }],
  });
}

// Task queues we surface stats for on the admin dashboard, in rough
// upstream-to-downstream pipeline order.
const STATS_QUEUES: ReadonlyArray<{ name: string; label: string }> = [
  { name: BACKGROUND_QUEUE, label: 'Background' },
  { name: IMPORT_QUEUE, label: 'Import' },
  { name: PROBE_QUEUE, label: 'Probe' },
  { name: TRANSCODE_QUEUE, label: 'Transcode' },
  { name: TRANSCRIBE_QUEUE, label: 'Transcribe' },
  { name: GLACIER_QUEUE, label: 'Glacier Backup' },
];

// TaskQueueType enum values (temporal.api.enums.v1.TaskQueueType).
const TASK_QUEUE_TYPE_WORKFLOW = 1;
const TASK_QUEUE_TYPE_ACTIVITY = 2;

// protobufjs may hand back a Long, a number, or null/undefined for int64 fields.
function toNumber(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'object' && 'toNumber' in value) {
    return (value as { toNumber: () => number }).toNumber();
  }
  return Number(value) || 0;
}

export type QueueStat = {
  name: string;
  label: string;
  /** Approximate number of backlogged workflow + activity tasks. */
  backlogCount: number;
  /** Age (seconds) of the oldest backlogged task, if any. */
  backlogAgeSeconds: number | null;
  /** Estimated seconds to drain the backlog, if a dispatch rate is known. */
  etaSeconds: number | null;
};

async function describeQueueType(
  service: Awaited<typeof client>['workflowService'],
  namespace: string,
  name: string,
  taskQueueType: number,
) {
  const res = await service.describeTaskQueue({
    namespace,
    taskQueue: { name },
    taskQueueType,
    reportStats: true,
  });
  const stats = res.stats;
  const backlogCount = toNumber(stats?.approximateBacklogCount);
  const backlogAgeSeconds = stats?.approximateBacklogAge
    ? toNumber(stats.approximateBacklogAge.seconds)
    : null;
  const dispatchRate = stats?.tasksDispatchRate ?? 0;
  const etaSeconds =
    backlogCount > 0 && dispatchRate > 0 ? backlogCount / dispatchRate : null;
  return { backlogCount, backlogAgeSeconds, etaSeconds };
}

/**
 * Fetch backlog/throughput stats for each pipeline task queue via the Temporal
 * `DescribeTaskQueue` API (enhanced reporting). Workflow and activity task
 * types are combined per queue. Queues that error or are unknown report zeros.
 */
export async function getQueueStats(): Promise<QueueStat[]> {
  const c = await client;
  const namespace = c.options.namespace ?? 'default';

  return Promise.all(
    STATS_QUEUES.map(async ({ name, label }) => {
      try {
        const [wf, act] = await Promise.all([
          describeQueueType(
            c.workflowService,
            namespace,
            name,
            TASK_QUEUE_TYPE_WORKFLOW,
          ),
          describeQueueType(
            c.workflowService,
            namespace,
            name,
            TASK_QUEUE_TYPE_ACTIVITY,
          ),
        ]);

        const backlogAges = [
          wf.backlogAgeSeconds,
          act.backlogAgeSeconds,
        ].filter((v): v is number => v != null && v > 0);
        const etas = [wf.etaSeconds, act.etaSeconds].filter(
          (v): v is number => v != null,
        );

        return {
          name,
          label,
          backlogCount: wf.backlogCount + act.backlogCount,
          backlogAgeSeconds: backlogAges.length
            ? Math.max(...backlogAges)
            : null,
          // The queue is clear once the slowest-draining type finishes.
          etaSeconds: etas.length ? Math.max(...etas) : null,
        } satisfies QueueStat;
      } catch (error) {
        moduleLogger.warn(
          {
            context: {
              queue: name,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to describe task queue',
        );
        return {
          name,
          label,
          backlogCount: 0,
          backlogAgeSeconds: null,
          etaSeconds: null,
        } satisfies QueueStat;
      }
    }),
  );
}

/**
 * Count workflow executions currently running across the namespace. Unlike the
 * task-queue backlog, this reflects in-progress work — pipelines a worker has
 * already picked up and is actively executing.
 */
export async function getRunningWorkflowCount(): Promise<{
  total: number;
  processing: number;
  imports: number;
}> {
  const c = await client;
  const running = async (type?: string) =>
    (
      await c.workflow.count(
        type
          ? `ExecutionStatus = 'Running' AND WorkflowType = '${type}'`
          : "ExecutionStatus = 'Running'",
      )
    ).count;
  const [total, processing, imports] = await Promise.all([
    running(),
    running('processMediaWorkflow'),
    running('importMediaWorkflow'),
  ]);
  return { total, processing, imports };
}

export type StudyGuideWorkflowState = 'running' | 'failed' | 'none';

/**
 * Start generating an upload's study guide. One workflow per upload: a
 * request while one is running joins it, and a failed one may be retried.
 */
export async function startGenerateStudyGuide(uploadRecordId: string) {
  return startBackground('generateStudyGuideWorkflow', {
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    workflowId: makeGenerateStudyGuideWorkflowId(uploadRecordId),
    workflowIdReusePolicy: 'ALLOW_DUPLICATE',
    workflowIdConflictPolicy: 'USE_EXISTING',
    args: [uploadRecordId],
    typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadRecordId }],
  });
}

/** Where an upload's study-guide workflow stands, for a viewer waiting on it. */
export async function getStudyGuideWorkflowState(
  uploadRecordId: string,
): Promise<StudyGuideWorkflowState> {
  try {
    const description = await (
      await client
    ).workflow
      .getHandle(makeGenerateStudyGuideWorkflowId(uploadRecordId))
      .describe();
    const status = description.status.name;
    if (status === 'RUNNING') return 'running';
    return status === 'COMPLETED' ? 'none' : 'failed';
  } catch (err) {
    if (err instanceof Error && err.name === 'WorkflowNotFoundError') {
      return 'none';
    }
    throw err;
  }
}
