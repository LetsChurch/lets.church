import {
  condition,
  log,
  proxyActivities,
  setCurrentDetails,
} from '@temporalio/workflow';

import type * as backgroundActivities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';
import { judgeUploadModerationFlex } from './llm-flex';
import { pageModerationFailure } from './moderation-pagerduty';

// Jev answers in well under a second per chunk; even a long upload split into
// several chunks finishes in a minute or two. Retries cover provider blips
// for a few hours, after which the upload simply stays unscreened.
const { screenUploadModeration } = proxyActivities<typeof backgroundActivities>(
  {
    taskQueue: BACKGROUND_QUEUE,
    startToCloseTimeout: '15 minutes',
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
  },
);

const { buildModerationAlertEmail, sendEmail } = proxyActivities<
  typeof backgroundActivities
>({
  taskQueue: BACKGROUND_QUEUE,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 8 },
});

/**
 * How long the alert email waits for the LLM's second opinion. Flex usually
 * answers in minutes but can take hours; past this the email goes out
 * without it rather than leave a flagged upload unannounced.
 */
const ALERT_WAITS_FOR_JUDGEMENT = '1 hour';

export type ModerateUploadOptions = {
  /**
   * Re-screen even when the current policy already screened the latest
   * transcript, replacing any LLM judgement and admin review. Set by the
   * admin "Re-screen" action.
   */
  force?: boolean;
  /**
   * Screen even when a site admin excluded the upload's channel from
   * moderation. Set by the library backfill, which covers every channel.
   */
  includeExcludedChannels?: boolean;
  /** Skip the "already current" shortcut; see ScreenUploadOptions.refresh. */
  refresh?: boolean;
  /**
   * Email the site admin (ADMIN_EMAIL) when this screen puts the upload in
   * the review queue. Set by the automatic screens (new transcript, no-audio
   * upload, metadata edit); not by an admin's re-screen or the library
   * backfill, which sends one summary instead.
   */
  notify?: boolean;
};

/**
 * Moderation screen for one upload:
 *
 *   Jev screen (every upload) → Luna second opinion on OpenAI Flex (flagged only)
 *
 * Flagged uploads wait in the admin moderation queue; nothing is hidden or
 * unpublished automatically. Started detached by `processMediaWorkflow` after
 * the post-transcribe LLM steps, and by the admin re-screen action.
 */
export async function moderateUploadWorkflow(
  uploadRecordId: string,
  {
    force = false,
    includeExcludedChannels = false,
    refresh = false,
    notify = false,
  }: ModerateUploadOptions = {},
) {
  setCurrentDetails('Screening with Jev');
  let screen;
  try {
    screen = await screenUploadModeration(uploadRecordId, {
      force,
      includeExcludedChannels,
      refresh,
    });
  } catch (error) {
    await pageModerationFailure({
      step: 'screen-upload',
      error,
      uploadId: uploadRecordId,
      details: { uploadRecordId },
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
  const judging = judgeUploadModerationFlex(uploadRecordId, { force }).finally(
    () => {
      judged = true;
    },
  );
  // Handled here so a failed second opinion isn't an unhandled rejection
  // while the email goes out; awaiting `judging` below still throws it.
  judging.catch(() => undefined);
  // Only a screen that just put the upload in the queue announces it (not
  // one that found an earlier screen still current).
  if (notify && screen.outcome === 'screened') {
    await condition(() => judged, ALERT_WAITS_FOR_JUDGEMENT);
    // Built when sent, so an upload an admin already resolved isn't
    // announced, and the email carries the second opinion if it landed.
    // The upload is in the queue either way: a failed alert must not fail
    // the workflow and cancel the second opinion still running.
    try {
      const email = await buildModerationAlertEmail(uploadRecordId);
      if (email) {
        await sendEmail({ kind: 'plaintext', email });
      }
    } catch (err) {
      log.warn('Could not send the moderation alert', {
        uploadRecordId,
        error: err instanceof Error ? err.message : String(err),
      });
      await pageModerationFailure({
        step: 'alert-email',
        error: err,
        severity: 'warning',
        uploadId: uploadRecordId,
        details: { uploadRecordId },
      });
    }
  }
  let judgement;
  try {
    judgement = await judging;
  } catch (error) {
    await pageModerationFailure({
      step: 'judge-upload',
      error,
      uploadId: uploadRecordId,
      details: { uploadRecordId },
    });
    throw error;
  }
  setCurrentDetails('Flagged: waiting for an admin');
  return { screen, judgement };
}
