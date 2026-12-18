import { proxyActivities } from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';

const { sendSiteDigest } = proxyActivities<typeof activities>({
  startToCloseTimeout: '5 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5, initialInterval: '1 minute' },
});

/**
 * Daily at 9:00 Eastern: one email to the site admin with yesterday's views,
 * sign-ups and uploads, the week's, and what processing still owes.
 */
export async function siteDigestWorkflow() {
  await sendSiteDigest();
}
