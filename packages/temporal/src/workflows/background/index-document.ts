import {
  ActivityCancellationType,
  CancellationScope,
  condition,
  isCancellation,
  log,
  patched,
  proxyActivities,
  setHandler,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import type { DocumentKind } from '../../activities/background/index-document';
import { BACKGROUND_QUEUE } from '../../queues';
import { emptySignal } from '../../refs';
import { FLEX_ACTIVITY_OPTIONS } from './llm-flex';

const { indexDocument: indexDocumentActivity } = proxyActivities<
  typeof activities
>({
  // Indexing large vector documents can take several minutes while OpenSearch
  // is merging. The old one-minute timeout caused Temporal retries to overlap
  // with requests that OpenSearch was still processing, amplifying overload.
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '5 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

// The upload pipeline waits on its media reindex, so the translation after it
// gives Flex only half an hour; the metadata backfill picks up an upload it
// gave up on. A cancelled translation (an edit arrived) is waited out: the
// activity aborts its call at the next heartbeat, and until then it could
// still save, after the edit's reindex had already run without it.
const { translateUploadMetadata: translateUploadMetadataOnReindex } =
  proxyActivities<typeof activities>({
    ...FLEX_ACTIVITY_OPTIONS,
    scheduleToCloseTimeout: '30 minutes',
    heartbeatTimeout: '5 minutes',
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  });

export type IndexDocumentWorkflowOptions = {
  /**
   * After indexing a media doc, bring its English title, description and
   * summary up to date (a no-op unless the upload isn't in English and its
   * text changed), then index again if they changed. Default true, so every
   * edit is translated. The annotate workflow turns it off: the summary
   * isn't written yet, and the summarize workflow's reindex translates.
   */
  translateMetadata?: boolean;
};

export async function indexDocumentWorkflow(
  kind: DocumentKind,
  uploadRecordId: string,
  { translateMetadata = true }: IndexDocumentWorkflowOptions = {},
) {
  let receivedUpdate = false;

  setHandler(emptySignal, () => {
    receivedUpdate = true;
  });

  do {
    receivedUpdate = false;
    await indexDocumentActivity(kind, uploadRecordId);
    if (
      kind === 'media' &&
      translateMetadata &&
      !receivedUpdate &&
      patched('index-document-translate-metadata-v1') &&
      (await translateMetadataUnlessEdited(
        uploadRecordId,
        () => receivedUpdate,
      ))
    ) {
      // Index the new English text.
      receivedUpdate = true;
    }
  } while (receivedUpdate);
}

/**
 * Translate the upload's metadata, giving up if another edit arrives first:
 * Flex can take a while to answer, and the edit's reindex shouldn't wait on it.
 * The loop indexes the edit and translates its text instead. Returns whether a
 * translation was saved. A failure is logged, not thrown: the doc is already
 * indexed, and the metadata backfill picks the upload up later.
 */
async function translateMetadataUnlessEdited(
  uploadRecordId: string,
  edited: () => boolean,
): Promise<boolean> {
  const scope = new CancellationScope();
  const translation = scope.run(() =>
    translateUploadMetadataOnReindex(uploadRecordId),
  );
  try {
    const edit = condition(edited).then(() => null);
    // Left pending when the translation wins; a later workflow cancellation
    // rejects it, and that must not surface as an unhandled rejection.
    edit.catch(() => undefined);
    const result = await Promise.race([translation, edit]);
    if (result === null) {
      scope.cancel();
      await translation.catch(() => undefined);
      return false;
    }
    return result.translated;
  } catch (error) {
    // The workflow itself was cancelled (this scope's own cancel is handled
    // above).
    if (isCancellation(error)) throw error;
    log.warn('Metadata translation failed; indexed without it', {
      uploadRecordId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
