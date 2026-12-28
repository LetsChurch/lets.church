import {
  ActivityCancellationType,
  proxyActivities,
} from '@temporalio/workflow';

import type * as backgroundActivities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';

// Flex may return 429 Resource Unavailable without charging. A 75-minute
// activity ceiling accommodates the one-hour HTTP timeout plus prompt/DB work;
// Temporal then retries durably for three days. The capped interval avoids
// multi-hour gaps while still backing off to modest API load. Except in bulk
// work over the archive, an upload's calls move to the standard tier once Flex
// has refused it for half an hour (`hasWaitedForFlex` in util/llm.ts), which
// with these intervals is the sixth attempt.
export const FLEX_ACTIVITY_OPTIONS = {
  startToCloseTimeout: '75 minutes',
  scheduleToCloseTimeout: '3 days',
  taskQueue: BACKGROUND_QUEUE,
  retry: {
    initialInterval: '1 minute',
    backoffCoefficient: 2,
    maximumInterval: '30 minutes',
  },
} as const;

// The LLM activities heartbeat while they wait on the model, so a worker that
// dies mid-call (a deploy replacing its pod) is noticed within minutes rather
// than after the 75-minute ceiling.
export const { summarizeUpload: summarizeUploadFlex } = proxyActivities<
  typeof backgroundActivities
>({
  ...FLEX_ACTIVITY_OPTIONS,
  heartbeatTimeout: '5 minutes',
});

// Annotating a long transcript makes several rounds of calls, each of which
// Flex may take up to an hour over. Calls in flight at the ceiling are lost.
export const { annotateTranscript: annotateTranscriptFlex } = proxyActivities<
  typeof backgroundActivities
>({
  ...FLEX_ACTIVITY_OPTIONS,
  startToCloseTimeout: '4 hours',
  heartbeatTimeout: '5 minutes',
});

// Translation runs between annotation and indexing, and a failure is only
// logged, so it gets six hours rather than three days: indexing and the
// summary shouldn't wait days on an optional English version. That's still
// about a dozen attempts, enough to outlast a Flex 429 spell.
export const { translateTranscript: translateTranscriptFlex } = proxyActivities<
  typeof backgroundActivities
>({
  ...FLEX_ACTIVITY_OPTIONS,
  scheduleToCloseTimeout: '6 hours',
  heartbeatTimeout: '5 minutes',
});

const TOUCH_UP_OPTIONS = {
  ...FLEX_ACTIVITY_OPTIONS,
  // Several rounds of calls, as when annotating.
  startToCloseTimeout: '4 hours',
  // It writes files: see TRANSCODE_ACTIVITY_OPTIONS in process-media.ts.
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  heartbeatTimeout: '5 minutes',
} as const;

// A new upload's annotations and summary wait for this, and it's fine without.
export const { touchUpTranscript: touchUpTranscriptFlex } = proxyActivities<
  typeof backgroundActivities
>({ ...TOUCH_UP_OPTIONS, scheduleToCloseTimeout: '3 hours' });

// Retranscribing, the old transcript is up meanwhile, and no later run would
// correct one that was stored without this. So it gets the usual three days.
export const { touchUpTranscript: touchUpRetranscriptionFlex } =
  proxyActivities<typeof backgroundActivities>(TOUCH_UP_OPTIONS);

// Embeddings share the retry policy during the direct-API cutover, but remain
// on the standard tier because OpenAI Flex only supports Responses and Chat
// Completions. They heartbeat while they run, like the LLM activities above.
export const {
  embedUpload: embedUploadDirect,
  embedTranscriptParagraphs: embedTranscriptParagraphsDirect,
} = proxyActivities<typeof backgroundActivities>({
  ...FLEX_ACTIVITY_OPTIONS,
  heartbeatTimeout: '5 minutes',
});

// The moderation second opinion is advisory and only for flagged uploads, so
// a day of Flex retries is plenty; the upload is already in the admin queue.
export const { judgeUploadModeration: judgeUploadModerationFlex } =
  proxyActivities<typeof backgroundActivities>({
    ...FLEX_ACTIVITY_OPTIONS,
    scheduleToCloseTimeout: '1 day',
    heartbeatTimeout: '5 minutes',
  });

// Same for comments: advisory, and the comment is already in the queue.
export const { judgeCommentModeration: judgeCommentModerationFlex } =
  proxyActivities<typeof backgroundActivities>({
    ...FLEX_ACTIVITY_OPTIONS,
    scheduleToCloseTimeout: '1 day',
    heartbeatTimeout: '5 minutes',
  });
