import { proxyActivities } from '@temporalio/workflow';

import type * as backgroundActivities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';

// Flex may return 429 Resource Unavailable without charging. A 75-minute
// activity ceiling accommodates the one-hour HTTP timeout plus prompt/DB work;
// Temporal then retries durably for three days. The capped interval avoids
// multi-hour gaps while still backing off to modest API load.
const FLEX_ACTIVITY_OPTIONS = {
  startToCloseTimeout: '75 minutes',
  scheduleToCloseTimeout: '3 days',
  taskQueue: BACKGROUND_QUEUE,
  retry: {
    initialInterval: '1 minute',
    backoffCoefficient: 2,
    maximumInterval: '30 minutes',
  },
} as const;

export const {
  annotateTranscript: annotateTranscriptFlex,
  summarizeUpload: summarizeUploadFlex,
} = proxyActivities<typeof backgroundActivities>(FLEX_ACTIVITY_OPTIONS);

// Translation runs between annotation and indexing, and a failure is only
// logged, so it gets six hours rather than three days: indexing and the
// summary shouldn't wait days on an optional English version. That's still
// about a dozen attempts, enough to outlast a Flex 429 spell. It heartbeats
// while it waits on the model, so a worker that dies mid-call is noticed in
// minutes.
export const { translateTranscript: translateTranscriptFlex } = proxyActivities<
  typeof backgroundActivities
>({
  startToCloseTimeout: '75 minutes',
  scheduleToCloseTimeout: '6 hours',
  heartbeatTimeout: '5 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: {
    initialInterval: '1 minute',
    backoffCoefficient: 2,
    maximumInterval: '30 minutes',
  },
});

// Embeddings share the retry policy during the direct-API cutover, but remain
// on the standard tier because OpenAI Flex only supports Responses and Chat
// Completions. They heartbeat while they run, so a worker that dies mid-call
// (a deploy replacing its pod) is noticed within minutes.
export const {
  embedUpload: embedUploadDirect,
  embedTranscriptParagraphs: embedTranscriptParagraphsDirect,
} = proxyActivities<typeof backgroundActivities>({
  ...FLEX_ACTIVITY_OPTIONS,
  heartbeatTimeout: '5 minutes',
});
