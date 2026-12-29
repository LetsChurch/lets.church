import { log, proxyActivities, setCurrentDetails } from '@temporalio/workflow';

import type * as backgroundActivities from '../../activities/background';
import type { ModerationImage } from '../../activities/background/moderate-image';
import { BACKGROUND_QUEUE } from '../../queues';
import { pageModerationFailure } from './moderation-pagerduty';

// Same budget as the comment screen: a few hours of provider trouble, then
// the workflow fails and pages, and the image stays unscreened.
const { screenImageModeration } = proxyActivities<typeof backgroundActivities>({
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

const { buildImageModerationAlertEmail, sendEmail } = proxyActivities<
  typeof backgroundActivities
>({
  taskQueue: BACKGROUND_QUEUE,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 8 },
});

/**
 * Moderation screen for one uploaded image, started detached once the image
 * is live (processImageWorkflow). A flagged image waits in the admin
 * moderation queue and the site admin is emailed; nothing is taken down
 * automatically. There is no LLM second opinion: an admin can judge a
 * picture at a glance.
 */
export async function moderateImageWorkflow(image: ModerationImage) {
  const details = { path: image.path, imageType: image.imageType };
  setCurrentDetails('Screening with Jev');
  let screen;
  try {
    screen = await screenImageModeration(image);
  } catch (error) {
    await pageModerationFailure({ step: 'screen-image', error, details });
    throw error;
  }
  if (screen.outcome === 'skipped') {
    setCurrentDetails(`Skipped: ${screen.reason}`);
    return screen;
  }
  if (!screen.flagged) {
    setCurrentDetails('Clear');
    return screen;
  }
  setCurrentDetails('Flagged: waiting for an admin');
  try {
    const email = await buildImageModerationAlertEmail(image.path);
    if (email) await sendEmail({ kind: 'plaintext', email });
  } catch (error) {
    log.warn('Could not send the image moderation alert', {
      path: image.path,
      error: error instanceof Error ? error.message : String(error),
    });
    await pageModerationFailure({
      step: 'alert-email',
      error,
      severity: 'warning',
      details,
    });
  }
  return screen;
}
