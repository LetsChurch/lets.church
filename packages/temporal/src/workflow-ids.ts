import { xxh32 } from '@node-rs/xxhash';

import type { DocumentKind } from './activities/background/index-document';

/**
 * Centralized workflow ID generators for consistent naming across the application.
 * These functions ensure all workflow IDs follow the same format, making them
 * easier to find, debug, and manage.
 */

// Upload and Media Processing
export function makeMultipartMediaUploadWorkflowId(
  uploadRecordId: string,
  key: string,
) {
  return `handleMultipartMediaUpload:${xxh32(uploadRecordId)}:${key}`;
}

export function makeProcessMediaWorkflowId(uploadKey: string) {
  return `processMedia:${uploadKey}`;
}

export function makeProcessImageWorkflowId(uploadKey: string) {
  return `processImage:${uploadKey}`;
}

export function makeBackupToGlacierWorkflowId(uploadKey: string) {
  return `backupToGlacier:${uploadKey}`;
}

export function makeGenerateStoryboardWorkflowId(uploadRecordId: string) {
  return `generateStoryboard:${uploadRecordId}`;
}

export function makeDeleteUploadWorkflowId(uploadRecordId: string) {
  return `deleteUpload:${uploadRecordId}:${Date.now()}`;
}

export function makeCreateUploadRecordWorkflowId(creationOperationId: string) {
  return `createUploadRecord:${creationOperationId}`;
}

export function makeUpdateUploadRecordWorkflowId(uploadRecordId: string) {
  return `updateUploadRecord:${uploadRecordId}`;
}

// One durable scheduled-publish timer per upload (no timestamp suffix), so
// signal-with-start wakes the existing run instead of starting a second.
export function makeScheduledPublishWorkflowId(uploadRecordId: string) {
  return `scheduledPublish:${uploadRecordId}`;
}

// Waits for one upload to be ready, then tells its followers. Signal-with-start
// wakes a waiting run, or starts one.
export function makeAnnounceUploadWorkflowId(uploadRecordId: string) {
  return `announceUpload:${uploadRecordId}`;
}

// The single run that sends due push and email. One at a time, so two runs
// can't send the same email.
export const DELIVER_NOTIFICATIONS_WORKFLOW_ID = 'deliverNotifications';

export function makeAnnounceChannelWorkflowId(channelId: string) {
  return `announceChannel:${channelId}:${Date.now()}`;
}

// Per-upload run of the LLM summary + embeddings + lc_media_v1 indexer
// pipeline (`summarizeUploadWorkflow`). No timestamp suffix: we want
// Temporal to refuse a second concurrent run for the same upload (the admin
// procedure also catches RUNNING and surfaces a clean error, but
// ID-uniqueness is the belt to the procedure's braces).
export function makeSummarizeUploadWorkflowId(uploadRecordId: string) {
  return `summarizeUpload:${uploadRecordId}`;
}

export function makeGenerateStudyGuideWorkflowId(uploadRecordId: string) {
  return `generateStudyGuide:${uploadRecordId}`;
}

// Per-upload run of the annotation pipeline (`annotateTranscriptWorkflow`):
// outline + scripture + keyword annotations, then a media-doc reindex so the
// new annotations land in lc_media_v1. Independent of the summary workflow
// — admins regenerate either one on its own. Same no-timestamp / refuse-
// concurrent rationale as the summary id.
export function makeAnnotateTranscriptWorkflowId(uploadRecordId: string) {
  return `annotateTranscript:${uploadRecordId}`;
}

// Admin re-screen of one comment (`moderateCommentWorkflow`); one at a time
// per comment. The screen on posting uses its own prefix
// (`moderateComment:post:<id>`) so a run waiting on the Flex second opinion
// doesn't block a re-screen.
export function makeModerateCommentWorkflowId(commentId: string) {
  return `moderateComment:${commentId}`;
}

// Per-upload moderation screen (`moderateUploadWorkflow`). No timestamp
// suffix, so a second concurrent screen of the same upload is refused.
export function makeModerateUploadWorkflowId(uploadRecordId: string) {
  return `moderateUpload:${uploadRecordId}`;
}

// Research on one channel or organization awaiting approval; one at a time.
export function makeResearchApprovalWorkflowId(
  kind: 'channel' | 'organization',
  id: string,
) {
  return `researchApproval:${kind}:${id}`;
}

export function makeUploadWorkflowId(s3UploadKey: string) {
  return `upload:${s3UploadKey}`;
}

// Transcript workflows
export function makeTranscriptWorkflowId(s3UploadKey: string) {
  return `transcript:${s3UploadKey}`;
}

// Document indexing
export function makeIndexDocumentWorkflowId(
  kind: DocumentKind,
  uploadId: string,
) {
  return `${kind}:${uploadId}`;
}

// Email workflows
export function makeInvitationEmailWorkflowId(
  type: 'organization' | 'channel',
  invitationId: string,
) {
  return `${type}-invitation:${invitationId}:${Date.now()}`;
}

export function makeVerificationEmailWorkflowId(userId: string) {
  return `verification-email:${userId}:${Date.now()}`;
}

export function makeSignupEmailWorkflowId(email: string) {
  return `signup-email:${email}:${Date.now()}`;
}

// User workflows
export function makeResetPasswordWorkflowId(id: string) {
  return `resetPassword:${id}`;
}

export function makePostUserRegistrationWorkflowId(userId: string) {
  return `postUserRegistration:${userId}`;
}

export function makeSyncListmonkUserWorkflowId(userId: string) {
  return `syncListmonkUser:${userId}`;
}

// Organization workflows
export function makeGeocodeOrganizationWorkflowId(id: string) {
  return `geocodeOrganization:${id}:${Date.now()}`;
}

export function makeOrganizationWorkflowId(organizationId: string) {
  return `organization:${organizationId}`;
}

// Reprocessing workflows
export type { ReprocessScope } from './reprocess-scope';

import type { ReprocessScope } from './reprocess-scope';

export function makeReprocessAllWorkflowId(scope: ReprocessScope): string {
  if (scope.kind === 'channel')
    return `reprocessAll:channel:${scope.channelId}`;
  // `no_paragraphs` is the post-rename version of the prior `legacy`
  // pipeline-migration scope; same workflow shape, different selection
  // criterion. The `kind` value goes verbatim into the workflow id.
  return `reprocessAll:${scope.kind}`;
}

export function makeReprocessUploadWorkflowId(uploadRecordId: string) {
  return `reprocessUpload:${uploadRecordId}`;
}

// One retranscription at a time: two could pick the same upload.
export const RETRANSCRIBE_WORKFLOW_ID = 'retranscribe';

export function makeRetranscribeUploadWorkflowId(uploadRecordId: string) {
  return `retranscribeUpload:${uploadRecordId}`;
}

/** The annotating child of a `whole-sermon` retranscription. */
export function makeAnnotateRetranscriptionWorkflowId(uploadRecordId: string) {
  return `annotateRetranscription:${uploadRecordId}`;
}

export function makeRestoreTranscriptWorkflowId(uploadRecordId: string) {
  return `restoreTranscript:${uploadRecordId}`;
}

// Storage audit workflows
// `INGEST:<location>` / `PUBLIC:<location>` per storage location, plus the
// single backup bucket. Bare 'INGEST' / 'PUBLIC' only appear in audits started
// before storage locations existed (they mean the legacy location).
export type StorageAuditBucket =
  | `INGEST:${string}`
  | `PUBLIC:${string}`
  | 'INGEST'
  | 'PUBLIC'
  | 'BACKUP';

export function makeStorageAuditWorkflowId(auditId: string) {
  return `storageAudit:${auditId}`;
}

export function makeStorageAuditShardWorkflowId(
  auditId: string,
  bucket: StorageAuditBucket,
  shardPrefix: string,
) {
  return `storageAuditShard:${auditId}:${bucket}:${shardPrefix}`;
}

export function makeDeleteStorageAuditReportWorkflowId(auditId: string) {
  return `deleteStorageAuditReport:${auditId}`;
}

// Import workflows
export function makeImportMediaWorkflowId(url: string) {
  return `importMedia:${xxh32(url)}:${Date.now()}`;
}

export function makeImportMediaWithHashWorkflowId(
  importSourceId: string,
  urlHash: string,
) {
  return `importMedia:${importSourceId}:${urlHash}:${Date.now()}`;
}

export function makeScrapeAndImportWorkflowId(
  channelSlug: string,
  importSourceId: string,
  type: 'scheduled' | 'manual' | 'historical',
  historicalBatchId?: string,
) {
  if (type === 'historical' && !historicalBatchId) {
    throw new Error('Historical imports require a stable batch ID');
  }

  const suffix =
    type === 'scheduled'
      ? type
      : type === 'historical'
        ? `${type}:${historicalBatchId}`
        : `${type}:${Date.now()}`;
  return `scrapeAndImport:${channelSlug}:${importSourceId}:${suffix}`;
}

export function makeBulkMediaImportWorkflowId(
  channelSlug: string,
  bulkImportId: string,
  batchIndex: number,
) {
  return `bulkImportMedia:${channelSlug}:${bulkImportId}:${batchIndex}`;
}

// Storage locations
export function makeStorageMoveWorkflowId(storageMoveId: string) {
  return `storageMove:${storageMoveId}`;
}

export function makeStorageMoveCleanupWorkflowId(storageMoveId: string) {
  return `storageMoveCleanup:${storageMoveId}`;
}

export function makeStorageRebalanceWorkflowId(storageMoveId: string) {
  return `storageRebalance:${storageMoveId}`;
}

// Fixed, so only one backfill runs at a time and the admin page can find it.
export const BACKFILL_ANNOTATIONS_WORKFLOW_ID = 'backfill-annotations';
