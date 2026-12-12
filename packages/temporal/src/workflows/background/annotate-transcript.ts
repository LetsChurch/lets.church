import {
  ApplicationFailure,
  executeChild,
  isCancellation,
  log,
  patched,
  setCurrentDetails,
} from '@temporalio/workflow';

import { BACKGROUND_QUEUE } from '../../queues';
import { UPLOAD_ID_KEY } from '../../search-attributes';
import {
  DETERMINISTIC_LLM_FALLBACK_FAILURE,
  isDeterministicLlmFallbackFailure,
} from '../../util/llm-completion-guards';
import { inheritPriority } from '../priority';
import { indexDocumentWorkflow } from './index-document';
import { annotateTranscriptFlex, translateTranscriptFlex } from './llm-flex';

export type AnnotateTranscriptOptions = {
  /**
   * When true, recompute annotations even when rows already exist. Default
   * false lets activity retries skip persisted work. Admin "Regenerate
   * Annotations" passes `force: true`.
   */
  force?: boolean;
};

/**
 * Annotation pipeline.
 *
 *   OpenAI Flex annotation → English translation (non-English transcripts
 *   only) → media indexer (lc_media_v1)
 *
 * Translation runs here, after annotation, because it carries the fresh
 * annotation rows into the English text; an annotation rewrite replaces
 * every row, so it has to be followed by a new translation.
 *
 * Called before `summarizeUploadWorkflow` on processMedia's transcribe path so
 * its OUTLINE rows are available to the summary prompt, and as a top-level
 * workflow from the admin `regenerateUploadAnnotations` mutation. It remains
 * independent so an admin can regenerate annotations without paying for a
 * new summary.
 *
 * The downstream media reindex is the same `indexDocumentWorkflow` the
 * summary path triggers — racing two reindexes for the same upload is fine,
 * lc_media_v1 reads the current row state from the DB.
 */
export async function annotateTranscriptWorkflow(
  uploadRecordId: string,
  { force = false }: AnnotateTranscriptOptions = {},
) {
  setCurrentDetails('Annotating transcript via OpenAI Flex');
  let annotation: Awaited<ReturnType<typeof annotateTranscriptFlex>>;
  try {
    annotation = await annotateTranscriptFlex(uploadRecordId, { force });
  } catch (error) {
    if (isDeterministicLlmFallbackFailure(error)) {
      throw ApplicationFailure.nonRetryable(
        error instanceof Error ? error.message : String(error),
        DETERMINISTIC_LLM_FALLBACK_FAILURE,
      );
    }
    throw error;
  }

  if (patched('annotate-transcript-translate-v1')) {
    setCurrentDetails('Translating transcript');
    // No-op for English transcripts. Rewritten annotations have new ids, so
    // the translation must follow them even when one exists (force); when
    // annotation was skipped, an existing translation still matches.
    try {
      await translateTranscriptFlex(uploadRecordId, {
        force: force || !('reused' in annotation && annotation.reused),
      });
    } catch (error) {
      if (isCancellation(error)) throw error;
      // The annotations are saved; index the upload without a translation
      // rather than failing (and re-billing) the annotation run.
      log.warn('Transcript translation failed; indexing without it', {
        uploadRecordId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  setCurrentDetails('Indexing media');
  await executeChild(indexDocumentWorkflow, {
    workflowId: `media:${uploadRecordId}:${Date.now()}`,
    // Its summary isn't written yet; the summarize workflow's reindex
    // translates the metadata once it is.
    args: ['media', uploadRecordId, { translateMetadata: false }],
    taskQueue: BACKGROUND_QUEUE,
    priority: inheritPriority(),
    // Propagate UploadId so the grandchild media indexer is filterable by
    // upload in the Temporal UI, same as the rest of the tree.
    typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadRecordId }],
    retry: { maximumAttempts: 2 },
  });
}
