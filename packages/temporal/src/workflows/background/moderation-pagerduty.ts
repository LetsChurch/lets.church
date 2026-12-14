import {
  ApplicationFailure,
  ContinueAsNew,
  isCancellation,
  log,
  patched,
  proxyActivities,
  workflowInfo,
} from '@temporalio/workflow';

import type * as backgroundActivities from '../../activities/background';
import type { PagerDutySeverity } from '../../activities/background/trigger-pagerduty-alert';
import { BACKGROUND_QUEUE } from '../../queues';

const { triggerPagerDutyAlert } = proxyActivities<typeof backgroundActivities>({
  startToCloseTimeout: '1 minute',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 3 },
});

/**
 * Failures specific to one item (Jev refuses or can't read this upload or
 * comment, the LLM's answer for it won't parse): worth knowing about, but a
 * user can cause them at will, so they page as warnings. Outages, exhausted
 * retries and a refused key keep the caller's severity.
 */
const ITEM_FAILURE_TYPES = new Set([
  'JevRequestRejected',
  'JevInputTooLarge',
  'JevBadResponse',
  'ModerationJudgementUnparseable',
]);

/** The innermost application failure's type, or the error's name. */
function failureType(error: unknown): string {
  let e: unknown = error;
  while (e instanceof Error) {
    if (e instanceof ApplicationFailure && e.type) return e.type;
    e = e.cause;
  }
  return error instanceof Error ? error.name : 'Error';
}

/** The innermost message: an activity failure's own is only "Activity task failed". */
function failureMessage(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  let e: unknown = error instanceof Error ? error.cause : undefined;
  while (e instanceof Error) {
    message = e.message;
    e = e.cause;
  }
  return message;
}

/**
 * Page on-call (PagerDuty) that a moderation step failed for good: an
 * activity used up its retry budget or failed in a way retrying can't fix.
 * Incidents are keyed by step and failure type, so a provider outage that
 * fails hundreds of screens is one incident, not hundreds. Cancellation and
 * continue-as-new are not failures. Best-effort: a failed page is logged and
 * never replaces the original error.
 */
export async function pageModerationFailure({
  step,
  error,
  severity = 'error',
  uploadId,
  details = {},
}: {
  /** e.g. 'screen-upload', 'judge-comment', 'backfill-uploads'. */
  step: string;
  error: unknown;
  severity?: PagerDutySeverity;
  uploadId?: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  if (isCancellation(error) || error instanceof ContinueAsNew) return;
  // Runs started before paging existed replay without this activity in their
  // history; scheduling it there would be a nondeterminism error.
  if (!patched('moderation-pagerduty')) return;
  const type = failureType(error);
  const message = failureMessage(error);
  try {
    await triggerPagerDutyAlert({
      dedupKey: `moderation:${step}:${type}`,
      summary: `Moderation ${step} failed (${type}): ${message}`,
      severity: ITEM_FAILURE_TYPES.has(type) ? 'warning' : severity,
      component: 'moderation',
      uploadId,
      customDetails: {
        ...details,
        workflowId: workflowInfo().workflowId,
        errorType: type,
        error: message,
      },
    });
  } catch (pageError) {
    log.warn('Could not page for a moderation failure', {
      step,
      error: failureMessage(pageError),
    });
  }
}
