import { proxyActivities } from '@temporalio/workflow';

import type * as backgroundActivities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';

// One Jev request: well under a second. Retries cover provider blips for a
// few hours, after which the upload simply gets no suggestion.
const { suggestUploadSeries } = proxyActivities<typeof backgroundActivities>({
  taskQueue: BACKGROUND_QUEUE,
  startToCloseTimeout: '2 minutes',
  scheduleToCloseTimeout: '6 hours',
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

/**
 * Suggest which of its channel's series an upload continues
 * (docs/series-suggestion-eval.md). Started detached by
 * `processMediaWorkflow` once the transcript is annotated, so the cited
 * passages and outline are there to compare.
 */
export async function suggestUploadSeriesWorkflow(uploadRecordId: string) {
  return suggestUploadSeries(uploadRecordId);
}
