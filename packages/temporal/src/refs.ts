// Plain-data signal and query refs that can be imported by both worker code
// (workflow files) and host code (web SSR) without dragging @temporalio/workflow
// into the host bundle. `defineSignal(name)` and `defineQuery(name)` in the SDK
// literally return `{ type, name }` at runtime — the type brand is virtual and
// erased by TypeScript — so we can construct equivalent objects ourselves.
//
// See https://github.com/temporalio/sdk-typescript/issues/2098 for the
// underlying bundler regression that motivated this split.

import type { QueryDefinition, SignalDefinition } from '@temporalio/client';

import type { UploadRecordUpdateData } from './client';

// The argsBrand/retBrand fields on SignalDefinition/QueryDefinition are virtual
// type-only fields (never present at runtime), so we cast through `unknown` to
// produce the runtime-equivalent objects defineSignal/defineQuery would return.
function signal<Args extends unknown[], Name extends string>(
  name: Name,
): SignalDefinition<Args, Name> {
  return { type: 'signal', name } as unknown as SignalDefinition<Args, Name>;
}

function query<Ret, Args extends unknown[], Name extends string>(
  name: Name,
): QueryDefinition<Ret, Args, Name> {
  return {
    type: 'query',
    name,
  } as unknown as QueryDefinition<Ret, Args, Name>;
}

// ====== Signals ======

export const emptySignal = signal<[], 'empty'>('empty');

// `requestedAt` (ISO) is when the uploader finished, stamped by the web
// server; a custom upload thumbnail is discarded if an editor made a later
// thumbnail choice. Absent from signals sent before it existed.
export const uploadDoneSignal = signal<
  [partETags: Array<string>, userId: string, requestedAt?: string],
  'uploadDone'
>('uploadDone');

// Whether a multipart upload workflow has started completing its upload after
// `uploadDone`: cancelling it from then on would strand the stored object.
// There's no worker versioning, so once a worker with this handler is deployed
// every run (in flight or closed) replays with it and answers.
export const uploadDoneReceivedQuery = query<boolean, [], 'uploadDoneReceived'>(
  'uploadDoneReceived',
);

export const updateUploadRecordSignal = signal<
  [UploadRecordUpdateData, boolean?],
  'updateRecord'
>('updateRecord');

export const completeResetPasswordSignal = signal<
  [string],
  'completeResetPassword'
>('completeResetPassword');

// Sent to muxImportRecordingWorkflow when a broadcast's downloadable MP4
// rendition is ready, so it imports immediately instead of waiting out its
// fallback timer.
export const muxRenditionReadySignal = signal<[], 'muxRenditionReady'>(
  'muxRenditionReady',
);

// ====== Queries ======

export type BackfillProgress = {
  totalCreated: number;
  remaining: number;
  batchesCompleted: number;
};

export const getBackfillProgressQuery = query<
  BackfillProgress,
  [],
  'getBackfillProgress'
>('getBackfillProgress');

export type ReindexProgress = {
  totalIndexed: number;
  /**
   * Shards still walking their keyset cursor. Replaces the old single `offset`:
   * the reindex fans out across disjoint uuid ranges that advance
   * independently, so there's no one scan position to report.
   */
  activeShards: number;
  total: number;
};

export const getReindexProgressQuery = query<
  ReindexProgress,
  [],
  'getReindexProgress'
>('getReindexProgress');

export type BackfillScriptureRefsProgress = {
  processed: number;
  changed: number;
  /** Shards still walking their keyset cursor. */
  activeShards: number;
  total: number;
  /** OpenSearch disk usage at the last check, in percent (null before it). */
  diskPercent: number | null;
  /** Waiting for merges to bring the disk back under `maxDiskPercent`. */
  paused: boolean;
};

export const getBackfillScriptureRefsProgressQuery = query<
  BackfillScriptureRefsProgress,
  [],
  'getBackfillScriptureRefsProgress'
>('getBackfillScriptureRefsProgress');

export type BackfillTranscriptLanguageProgress = {
  processed: number;
  /** Uploads whose language was recorded from transcript.json. */
  updated: number;
  /** Uploads reindexed with the language field. */
  reindexed: number;
  /** Uploads whose transcript.json was missing or unreadable, or whose
   * reindex failed. */
  failed: number;
  /** Shards still walking their keyset cursor. */
  activeShards: number;
  total: number;
  /** OpenSearch disk usage at the last check, in percent (null before it). */
  diskPercent: number | null;
  /** Waiting for merges to bring the disk back under `maxDiskPercent`. */
  paused: boolean;
};

export const getBackfillTranscriptLanguageProgressQuery = query<
  BackfillTranscriptLanguageProgress,
  [],
  'getBackfillTranscriptLanguageProgress'
>('getBackfillTranscriptLanguageProgress');

export type BackfillTranscriptTranslationsProgress = {
  processed: number;
  /** Uploads translated and reindexed. */
  translated: number;
  /** Uploads with nothing to do: already translated, no paragraphs,
   * re-transcribed as English, or deleted since they were listed. */
  skipped: number;
  /** Uploads whose translation or reindex failed for good. */
  failed: number;
  total: number;
  /** OpenSearch disk usage at the last check, in percent (null before it). */
  diskPercent: number | null;
  /** Waiting for merges to bring the disk back under `maxDiskPercent`. */
  paused: boolean;
};

export const getBackfillTranscriptTranslationsProgressQuery = query<
  BackfillTranscriptTranslationsProgress,
  [],
  'getBackfillTranscriptTranslationsProgress'
>('getBackfillTranscriptTranslationsProgress');

export type BackfillUploadTranslationsProgress = {
  processed: number;
  /** Uploads whose English metadata was saved and reindexed. */
  translated: number;
  /** Uploads with nothing to do: already translated, re-transcribed as
   * English, edited mid-translation, or deleted since they were listed. */
  skipped: number;
  /** Uploads whose translation, re-embed or reindex failed for good. */
  failed: number;
  total: number;
  /** OpenSearch disk usage at the last check, in percent (null before it). */
  diskPercent: number | null;
  /** Waiting for merges to bring the disk back under `maxDiskPercent`. */
  paused: boolean;
};

export const getBackfillUploadTranslationsProgressQuery = query<
  BackfillUploadTranslationsProgress,
  [],
  'getBackfillUploadTranslationsProgress'
>('getBackfillUploadTranslationsProgress');

export type BackfillSizesProgress = {
  totalUpdated: number;
  totalSkipped: number;
  remaining: number;
  batchesCompleted: number;
};

export const getBackfillSizesProgressQuery = query<
  BackfillSizesProgress,
  [],
  'getBackfillSizesProgress'
>('getBackfillSizesProgress');

export type BackfillOriginalImagesProgress = {
  totalCreated: number;
  batchesCompleted: number;
};

export const getBackfillOriginalImagesProgressQuery = query<
  BackfillOriginalImagesProgress,
  [],
  'getBackfillOriginalImagesProgress'
>('getBackfillOriginalImagesProgress');

export type BackfillFilenamesProgress = {
  totalProcessed: number;
  totalUpdated: number;
  remaining: number;
  batchesCompleted: number;
};

export const getBackfillFilenamesProgressQuery = query<
  BackfillFilenamesProgress,
  [],
  'getBackfillFilenamesProgress'
>('getBackfillFilenamesProgress');

export type CleanupProgress = {
  totalDeleted: number;
  remaining: number;
  batchesCompleted: number;
};

export const getCleanupProgressQuery = query<
  CleanupProgress,
  [],
  'getCleanupProgress'
>('getCleanupProgress');

export type BulkBackupProgress = {
  totalStarted: number;
  batchesCompleted: number;
  remaining: number;
};

export const getBulkBackupProgressQuery = query<
  BulkBackupProgress,
  [],
  'getBulkBackupProgress'
>('getBulkBackupProgress');

export type DeleteChannelProgressState = {
  currentStep:
    | 'marking_deleted'
    | 'deleting_uploads'
    | 'deleting_channel_files'
    | 'deleting_associations'
    | 'deleting_channel_db'
    | 'completed';
  totalUploads: number;
  uploadsStarted: number;
  channelFilesDeleted: boolean;
  associationsDeleted: boolean;
  channelDeleted: boolean;
};

export const getDeleteChannelProgressQuery = query<
  DeleteChannelProgressState,
  [],
  'getDeleteChannelProgress'
>('getDeleteChannelProgress');

export type StorageAuditProgress = {
  phase: 'scanning' | 'reporting' | 'emailing' | 'done';
  shardsComplete: number;
  totalShards: number;
  orphans: number;
  missing: number;
};

export const getStorageAuditProgressQuery = query<
  StorageAuditProgress,
  [],
  'getStorageAuditProgress'
>('getStorageAuditProgress');

// Admin controls for a running storage rebalance.
export const rebalancePauseSignal = signal<[], 'rebalancePause'>(
  'rebalancePause',
);
export const rebalanceResumeSignal = signal<[], 'rebalanceResume'>(
  'rebalanceResume',
);
export const rebalanceCancelSignal = signal<[], 'rebalanceCancel'>(
  'rebalanceCancel',
);
