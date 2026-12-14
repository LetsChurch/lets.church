import {
  condition,
  log,
  proxyActivities,
  setCurrentDetails,
} from '@temporalio/workflow';

import type * as backgroundActivities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';
import { judgeCommentModerationFlex } from './llm-flex';
import { pageModerationFailure } from './moderation-pagerduty';

// One short Jev call. Retries cover provider blips for a few hours, after
// which the comment stays unscreened until `just backfill-comment-moderation`
// is run.
const { screenCommentModeration } = proxyActivities<
  typeof backgroundActivities
>({
  taskQueue: BACKGROUND_QUEUE,
  startToCloseTimeout: '5 minutes',
  scheduleToCloseTimeout: '6 hours',
  heartbeatTimeout: '2 minutes',
  retry: {
    initialInterval: '30 seconds',
    backoffCoefficient: 2,
    maximumInterval: '10 minutes',
    nonRetryableErrorTypes: [
      'JevRequestRejected',
      'JevAuthRejected',
      'JevInputTooLarge',
      'JevBadResponse',
    ],
  },
});

const { buildCommentModerationAlertEmail, sendEmail } = proxyActivities<
  typeof backgroundActivities
>({
  taskQueue: BACKGROUND_QUEUE,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 8 },
});

// See ALERT_WAITS_FOR_JUDGEMENT in moderate-upload.
const ALERT_WAITS_FOR_JUDGEMENT = '1 hour';

export type ModerateCommentOptions = {
  /**
   * Screen again from scratch, replacing the stored screen, the second
   * opinion and any admin review. Set by the admin "Re-screen" action.
   */
  force?: boolean;
  /**
   * Email the site admin when this screen puts the comment in the queue.
   * Set when a comment is posted; not by a re-screen or the backfill.
   */
  notify?: boolean;
};

/**
 * Moderation screen for one comment, like moderateUploadWorkflow:
 *
 *   Jev screen → Luna second opinion on OpenAI Flex (flagged only)
 *
 * Flagged comments wait in the admin moderation queue; nothing is hidden
 * automatically. Started detached when a comment is posted, and by the
 * admin re-screen action.
 */
export async function moderateCommentWorkflow(
  commentId: string,
  { force = false, notify = false }: ModerateCommentOptions = {},
) {
  setCurrentDetails('Screening with Jev');
  let screen;
  try {
    screen = await screenCommentModeration(commentId, { force });
  } catch (error) {
    await pageModerationFailure({
      step: 'screen-comment',
      error,
      details: { commentId },
    });
    throw error;
  }
  const needsJudgement =
    (screen.outcome === 'screened' || screen.outcome === 'unchanged') &&
    screen.needsJudgement;
  if (!needsJudgement) {
    setCurrentDetails(
      screen.outcome === 'skipped' ? `Skipped: ${screen.reason}` : 'Clear',
    );
    return { screen, judgement: null };
  }
  setCurrentDetails('Flagged: asking Luna (Flex) for a second opinion');
  let judged = false;
  const judging = judgeCommentModerationFlex(commentId, { force }).finally(
    () => {
      judged = true;
    },
  );
  // Handled here so a failed second opinion isn't an unhandled rejection
  // while the email goes out; awaiting `judging` below still throws it.
  judging.catch(() => undefined);
  // Also when the screen found its own earlier write (a retried activity) or
  // the backfill's: alertedAt keeps it to one email per admin decision.
  if (notify) {
    await condition(() => judged, ALERT_WAITS_FOR_JUDGEMENT);
    try {
      const email = await buildCommentModerationAlertEmail(commentId);
      if (email) {
        await sendEmail({ kind: 'plaintext', email });
      }
    } catch (err) {
      log.warn('Could not send the comment moderation alert', {
        commentId,
        error: err instanceof Error ? err.message : String(err),
      });
      await pageModerationFailure({
        step: 'alert-email',
        error: err,
        severity: 'warning',
        details: { commentId },
      });
    }
  }
  let judgement;
  try {
    judgement = await judging;
  } catch (error) {
    await pageModerationFailure({
      step: 'judge-comment',
      error,
      details: { commentId },
    });
    throw error;
  }
  setCurrentDetails('Flagged: waiting for an admin');
  return { screen, judgement };
}
