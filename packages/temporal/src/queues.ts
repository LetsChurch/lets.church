export const BACKGROUND_QUEUE = 'background';
export const GLACIER_QUEUE = 'glacier';
export const IMPORT_QUEUE = 'import';
export const PROBE_QUEUE = 'probe';
// Long-running cross-location object copies (storage moves/rebalances), kept
// off BACKGROUND_QUEUE so they can't starve its small activity-slot budget.
export const STORAGE_QUEUE = 'storage';
export const TRANSCODE_QUEUE = 'transcode';
export const TRANSCRIBE_QUEUE = 'transcribe';

// This is the current version of the media processing pipeline
export const CURRENT_PIPELINE_VERSION = 2;

// Priority keys for every workflow start (1 = highest, 5 = lowest). Temporal
// dispatches a task queue's backlog in priority order, so a start that leaves
// priority out runs at Temporal's default (3) behind every retry: a
// user-initiated delete once waited an hour behind 3,000 retried uploads.
// Every workflow start, child workflow and schedule names one of these (lint
// rules `temporal/require-priority` and `temporal/priority-constant`).
// Activities, and children started with `inheritPriority()`, run at their
// workflow's priority.

/** A person is waiting on it: uploads, dashboard edits, deletes, emails. */
export const PRIORITY_USER = 1;
/** An operator retrying failed work. */
export const PRIORITY_RETRY = 2;
/** Scheduled jobs and other system work nobody is waiting on. */
export const PRIORITY_SYSTEM = 3;
/** Imports from feeds, scrapes and other platforms. */
export const PRIORITY_IMPORT = 4;
/** Bulk reprocessing, backfills and maintenance. */
export const PRIORITY_REPROCESS = 5;

export type PriorityKey =
  | typeof PRIORITY_USER
  | typeof PRIORITY_RETRY
  | typeof PRIORITY_SYSTEM
  | typeof PRIORITY_IMPORT
  | typeof PRIORITY_REPROCESS;

/** Assignable to Temporal's `Priority`, but only with one of our keys. */
export type Priority = { readonly priorityKey: PriorityKey };

const PRIORITY_KEYS: ReadonlySet<number> = new Set([
  PRIORITY_USER,
  PRIORITY_RETRY,
  PRIORITY_SYSTEM,
  PRIORITY_IMPORT,
  PRIORITY_REPROCESS,
]);

/**
 * Narrow a priority Temporal reports (a workflow's or activity's own) to ours.
 * Runs that predate explicit priorities have none, and ran at Temporal's
 * default, which is PRIORITY_SYSTEM.
 */
export function toPriority(
  priority: { priorityKey?: number } | undefined,
): Priority {
  const key = priority?.priorityKey;
  return {
    priorityKey:
      key !== undefined && PRIORITY_KEYS.has(key)
        ? (key as PriorityKey)
        : PRIORITY_SYSTEM,
  };
}
