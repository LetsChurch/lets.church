import {
  ActivityCancellationType,
  ApplicationFailure,
  CancellationScope,
  CancelledFailure,
  executeChild,
  isCancellation,
  log,
  patched,
  proxyActivities,
  setCurrentDetails,
  startChild,
  WorkflowIdReusePolicy,
} from '@temporalio/workflow';

import type * as backgroundActivities from '../../activities/background';
import type { RescuedClips } from '../../activities/background/retranscribe-upload';
import type { TranscriptionTimings } from '../../activities/background/transcription-run';
import { BACKGROUND_QUEUE, TRANSCRIBE_QUEUE } from '../../queues';
import { stopRetranscribingSignal } from '../../refs';
import { UPLOAD_ID_KEY } from '../../search-attributes';
import type { LcLink } from '../../util/dashboard-links';
import type { Word } from '../../util/reword';
import {
  type KeepSpeakers,
  type RetranscribeMode,
  COHERE_TRANSCRIBE_2,
  type TranscriptEngine,
  WHISPER,
} from '../../util/transcript-engine';
import { inheritPriority } from '../priority';
import { indexDocumentWorkflow } from './index-document';
import {
  annotateTranscriptFlex,
  embedTranscriptParagraphsDirect,
  embedUploadDirect,
  touchUpRetranscriptionFlex,
  translateTranscriptFlex,
} from './llm-flex';
import {
  OUTAGE_RETRY,
  processMediaWorkflow,
  type RetranscribedMedia,
  type RetranscribeRunLimits,
} from './process-media';
import { summarizeUploadWorkflow } from './summarize-upload';

const STEP_OPTIONS = {
  // On cancellation, let a write finish and hear about it: what it changed has
  // to be followed up. (Left out, the SDK doesn't wait.)
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  taskQueue: BACKGROUND_QUEUE,
  retry: OUTAGE_RETRY,
} as const;

// A few queries each. One lost with its worker is soon tried again.
const {
  countTranscriptWords,
  finishRetranscription,
  prepareRetranscription,
  recordTranscriptionRun,
} = proxyActivities<typeof backgroundActivities>({
  ...STEP_OPTIONS,
  startToCloseTimeout: '2 minutes',
});

// These copy or write files, or work through the whole transcript.
const {
  backUpTranscript,
  compareTranscripts,
  keepSpeakers: keepStoredSpeakers,
  // It can put the transcript's files back.
  prepareRetranscription: prepareTouchUp,
  restoreTranscript,
  rewordTranscript,
} = proxyActivities<typeof backgroundActivities>({
  ...STEP_OPTIONS,
  startToCloseTimeout: '15 minutes',
});

// These have to happen, so they outlast a storage outage.
const {
  publishStoredTranscript,
  storeTranscriptParagraphs,
  writeTranscriptFiles,
} = proxyActivities<typeof backgroundActivities>({
  startToCloseTimeout: '15 minutes',
  scheduleToCloseTimeout: '1 day',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumInterval: '5 minutes' },
});

// Served by the Python worker (services/transcribe/src/activities.py).
type RetranscribeActivities = {
  retranscribe_words(
    uploadRecordId: string,
    s3UploadKey: string,
    storageLocation: string,
    language: string | null,
    /** Skip an upload in any other language; null for no limit. */
    languages: string[] | null,
  ): Promise<{
    /** null when it isn't clearly one Transcribe 2 knows, and then it's skipped. */
    language: string | null;
    timings?: TranscriptionTimings;
    wordsKey?: string;
    /** Why there are no words to use. */
    skipped?: string;
    /** Whisper can do it instead. An older worker doesn't say. */
    useWhisper?: boolean;
  }>;
  retranscribe_clips(
    uploadRecordId: string,
    s3UploadKey: string,
    storageLocation: string,
    language: string,
    clips: Array<[number, number]>,
  ): Promise<Word[][]>;
};

const { retranscribe_words, retranscribe_clips } =
  proxyActivities<RetranscribeActivities>({
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    // Far longer than the longest upload takes, even after a wait for the GPU. The worker stops a model that
    // hangs, and the heartbeat catches a worker that's gone.
    startToCloseTimeout: '12 hours',
    heartbeatTimeout: '10 minutes',
    taskQueue: TRANSCRIBE_QUEUE,
    retry: OUTAGE_RETRY,
  });

export type RetranscribeUploadParams = {
  runId: string;
  uploadRecordId: string;
  mode: RetranscribeMode;
  dryRun: boolean;
  /** In `full`, keep the speakers of these uploads. */
  keepSpeakers?: KeepSpeakers;
  /** Leave the upload alone if it turns out to be in another language. */
  languages?: string[];
  links?: LcLink[];
};

export type RetranscribeUploadStatus =
  | 'done'
  | 'checked'
  | 'held_back'
  | 'failed';

/** The type of a failure that left the transcript as it was. */
const UNCHANGED = 'TranscriptUnchanged';

/**
 * Replace one upload's transcript with Transcribe 2's, in one of three ways, or
 * correct the one it has
 * (docs/cohere-transcribe-2-migration.md):
 *
 *   reconcile — new words in the same paragraphs, with every annotation moved
 *     onto them. Leaves the upload alone if any annotation would be lost.
 *   whole-sermon — new words in the same paragraphs, then annotations and
 *     summary made again with the cheapest strategy.
 *   full — the whole transcription pipeline, as for a new upload: with
 *     Whisper if Transcribe 2 can't do the language. With
 *     `keepSpeakers`, the speakers stay the old transcript's.
 *   touch-up — Whisper's transcript with its punctuation and misheard words
 *     corrected, then annotations and summary made again. No GPU.
 *
 * Never throws for one upload's failure: the run goes on, and the outcome is
 * in the `retranscription` row.
 */
export async function retranscribeUploadWorkflow(
  params: RetranscribeUploadParams,
): Promise<{ status: RetranscribeUploadStatus }> {
  const { runId, uploadRecordId } = params;
  const row = { runId, uploadRecordId };
  let replaced = false;
  try {
    const status = await retranscribe(params, () => {
      replaced = true;
    });
    return { status };
  } catch (err) {
    const cause = innermost(err);
    const reason = isCancellation(err) ? 'cancelled' : cause.message;
    await CancellationScope.nonCancellable(() =>
      finishRetranscription(row, {
        status: 'failed',
        reason: replaced
          ? `The transcript was replaced, but a later step failed: ${reason}`
          : reason,
        // Backed up, but still what the upload has.
        ...((cause as { type?: unknown }).type === UNCHANGED
          ? { stats: { restorable: false } }
          : {}),
      }),
    );
    // Not when only the reprocess was cancelled (deleting the upload does that).
    if (CancellationScope.current().consideredCancelled) throw err;
    return { status: 'failed' };
  }
}

const whisperNote = (reason: string) => ({
  reason: `Whisper transcribed it: ${reason}`,
});

/** The error that started it, inside Temporal's wrappers. */
function innermost(err: unknown): Error {
  let current = err;
  while (current instanceof Error && current.cause instanceof Error) {
    current = current.cause;
  }
  return current instanceof Error ? current : new Error(String(current));
}

async function retranscribe(
  {
    runId,
    uploadRecordId,
    mode,
    dryRun,
    keepSpeakers,
    languages,
    links = [],
  }: RetranscribeUploadParams,
  onReplaced: () => void,
): Promise<RetranscribeUploadStatus> {
  const row = { runId, uploadRecordId };
  const holdBack = async (reason: string) => {
    await finishRetranscription(row, { status: 'held_back', reason });
    return 'held_back' as const;
  };
  const child = {
    taskQueue: BACKGROUND_QUEUE,
    typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadRecordId }],
  };

  const prepare = mode === 'touch-up' ? prepareTouchUp : prepareRetranscription;
  const upload = await prepare(row, mode);
  if (!upload.ok) return holdBack(upload.reason);
  const source = [
    uploadRecordId,
    upload.s3UploadKey,
    upload.storageLocation,
  ] as const;

  const refreshSearch = () =>
    CancellationScope.nonCancellable(async () => {
      setCurrentDetails('Indexing');
      await embedTranscriptParagraphsDirect(uploadRecordId);
      await executeChild(indexDocumentWorkflow, {
        ...child,
        priority: inheritPriority(),
        workflowId: `media:retranscribe:${uploadRecordId}`,
        args: ['media', uploadRecordId],
        // Later runs pass over the upload, so outlast a search outage.
        workflowExecutionTimeout: '1 day',
        retry: { maximumInterval: '5 minutes' },
      });
    });
  /** Returns why the upload must be left alone, or null. */
  const backUp = async (stats: Record<string, number>) => {
    const changed = await backUpTranscript(row, upload.s3UploadKey, stats);
    // A cancellation that came during the backup hasn't thrown yet, and what
    // follows is shielded from it. Nothing is replaced so far, so stop here.
    if (!changed && CancellationScope.current().consideredCancelled) {
      throw new CancelledFailure('Cancelled');
    }
    return changed;
  };

  /** Run the whole pipeline on it again, once it's backed up. */
  const reprocess = async (
    stats: Record<string, number>,
    engine: TranscriptEngine,
    // Missing from a run that transcribed first, and has checked these.
    limits?: RetranscribeRunLimits,
    note: { reason?: string } = {},
  ): Promise<'done' | 'held_back'> => {
    const changed = await backUp(stats);
    if (changed) return holdBack(changed);
    let media: RetranscribedMedia | undefined;
    const { cancelRequested } = CancellationScope.current();
    setCurrentDetails('Reprocessing');
    // Sees it through even when the run is cancelled: stopping between storing
    // the new paragraphs and annotating them would leave the upload bare, and
    // later runs pass over it. Deleting the upload cancels the child itself.
    await CancellationScope.nonCancellable(async () => {
      try {
        const job = await startChild(processMediaWorkflow, {
          ...child,
          priority: inheritPriority(),
          // The id a bulk reprocess uses for the upload, so the two can't overlap.
          workflowId: `reprocessUpload:${uploadRecordId}`,
          args: [
            uploadRecordId,
            'transcribe',
            true,
            links,
            engine,
            keepSpeakers,
            true,
            limits,
          ],
          retry: { maximumAttempts: 2 },
        });
        // Until there's a new transcript, there's nothing to see through.
        if (limits) {
          cancelRequested
            .catch(() => job.signal(stopRetranscribingSignal))
            // It's over already.
            .catch(() => undefined);
        }
        media = await job.result();
      } catch (err) {
        // Another job is reprocessing the upload; the files are its to write.
        if (
          err instanceof Error &&
          err.name === 'WorkflowExecutionAlreadyStartedError'
        ) {
          throw err;
        }
        await publishStoredTranscript(uploadRecordId, upload.s3UploadKey, row);
        await refreshSearch();
        throw err;
      }
      if (media?.stopped || media?.leftOut) {
        // An attempt may have published new files before.
        await publishStoredTranscript(uploadRecordId, upload.s3UploadKey, row, {
          ifReplaced: true,
        });
      }
      if (media?.stopped) throw new CancelledFailure('Cancelled');
      if (media?.leftOut) {
        await finishRetranscription(row, {
          status: 'held_back',
          reason: media.leftOut,
          // Backed up, but still what the upload has.
          stats: { restorable: false },
        });
        return;
      }
      await finishRetranscription(row, {
        status: 'done',
        ...(media?.whisperReason ? whisperNote(media.whisperReason) : note),
        ...(media?.words === undefined
          ? {}
          : { stats: { newWords: media.words } }),
      });
    });
    return media?.leftOut ? 'held_back' : 'done';
  };

  if (mode === 'touch-up') {
    if (dryRun) {
      await finishRetranscription(row, { status: 'checked' });
      return 'checked';
    }
    const changed = await backUp({});
    if (changed) return holdBack(changed);
    setCurrentDetails('Touching up');
    // Shielded, with the id of a reprocess, as `full` does and why.
    await CancellationScope.nonCancellable(async () => {
      try {
        await executeChild(touchUpUploadWorkflow, {
          ...child,
          priority: inheritPriority(),
          workflowId: `reprocessUpload:${uploadRecordId}`,
          args: [uploadRecordId, upload.s3UploadKey, row.runId],
        });
      } catch (err) {
        if (
          !(err instanceof Error) ||
          err.name !== 'WorkflowExecutionAlreadyStartedError'
        ) {
          await refreshSearch();
          throw err;
        }
        throw ApplicationFailure.nonRetryable(err.message, UNCHANGED);
      }
      await finishRetranscription(row, { status: 'done' });
    });
    return 'done';
  }

  // In one job, so the original is downloaded once. Runs from before this
  // transcribed in a job of its own first, like a dry run.
  if (mode === 'full' && !dryRun && patched('retranscribe-full-one-job-v1')) {
    // Only for the page to show.
    const oldWords = await countTranscriptWords(uploadRecordId);
    return reprocess({ oldWords }, COHERE_TRANSCRIBE_2, {
      runId: row.runId,
      languages,
    });
  }

  // The rest start with just the words. A dry run of `full` counts them, and the
  // real run uses them again.
  setCurrentDetails('Transcribing with Transcribe 2');
  const words = await retranscribe_words(
    ...source,
    upload.language,
    languages ?? null,
  );
  if (words.timings) {
    await recordTranscriptionRun(
      uploadRecordId,
      // The words are kept and used again, so one row for each source file.
      `reword:${upload.s3UploadKey}`,
      {
        kind: 'reword',
        engine: COHERE_TRANSCRIBE_2,
        language: words.language,
        timings: words.timings,
      },
    );
  }
  let note: { reason?: string } = {};
  if (!words.wordsKey) {
    const reason = words.skipped ?? 'Transcribe 2 gave no words';
    // As for a new upload, Whisper does what Transcribe 2 can't. The other
    // modes only bring in Transcribe 2's words.
    if (mode !== 'full' || !words.useWhisper) return holdBack(reason);
    note = whisperNote(reason);
  }

  if (mode === 'full') {
    const { stats } = words.wordsKey
      ? await compareTranscripts(uploadRecordId, words.wordsKey)
      : { stats: {} };
    if (dryRun) {
      await finishRetranscription(row, { status: 'checked', stats, ...note });
      return 'checked';
    }
    return reprocess(
      stats,
      words.wordsKey ? COHERE_TRANSCRIBE_2 : WHISPER,
      undefined,
      note,
    );
  }

  // There are only words when the language is known.
  const language = words.language as string;
  setCurrentDetails('Fitting the new words to the paragraphs');
  const reword = (rescued?: RescuedClips) =>
    rewordTranscript(row, {
      s3UploadKey: upload.s3UploadKey,
      wordsKey: words.wordsKey as string,
      language,
      mode,
      dryRun,
      rescued,
    });
  let outcome = await reword();
  if (outcome.status === 'listen') {
    const { clips } = outcome;
    setCurrentDetails(`Listening again to ${clips.length} missing passage(s)`);
    const heard = await retranscribe_clips(
      ...source,
      language,
      clips.map((c): [number, number] => [c.start, c.end]),
    );
    outcome = await reword({ clips, heard });
  }
  if (outcome.status === 'listen') {
    return holdBack('passages are still missing after listening again');
  }
  if (outcome.status === 'held_back') return holdBack(outcome.reason);
  if (outcome.status === 'checked') {
    await finishRetranscription(row, { status: 'checked' });
    return 'checked';
  }
  onReplaced();

  // The page has the new words from here on, so whatever happens next, even
  // being cancelled, the files and the search index must follow.
  let filesError: unknown = null;
  let current = true;
  await CancellationScope.nonCancellable(async () => {
    try {
      current = await writeTranscriptFiles(uploadRecordId, upload.s3UploadKey);
    } catch (err) {
      filesError = err;
    }
  });
  if (!current) {
    // Deleting an upload or replacing its file cancels the steps that have
    // started by then, so don't start the rest.
    throw new Error('the upload was deleted, or its file replaced');
  }
  if (mode === 'whole-sermon') {
    try {
      // Seen through when the run is cancelled, for the same reason as `full`.
      await CancellationScope.nonCancellable(() =>
        executeChild(annotateRetranscriptionWorkflow, {
          ...child,
          priority: inheritPriority(),
          workflowId: `annotateRetranscription:${uploadRecordId}`,
          args: [uploadRecordId],
        }),
      );
    } catch (err) {
      await refreshSearch();
      throw err;
    }
  } else {
    await refreshSearch();
  }
  if (filesError) throw filesError;
  // Not left to a cancellation that arrives now that everything is done.
  await CancellationScope.nonCancellable(() =>
    finishRetranscription(row, { status: 'done' }),
  );
  return 'done';
}

/**
 * The `whole-sermon` mode's annotations and summary. A workflow of its own so
 * that deleting the upload can cancel it while cancelling the run doesn't.
 */
export async function annotateRetranscriptionWorkflow(
  uploadRecordId: string,
): Promise<void> {
  await annotateAgain(uploadRecordId, 'whole-sermon');
}

/**
 * The `touch-up` mode's work: the pipeline's touch-up on the transcript the
 * upload has, then annotations and summary for the paragraphs it makes. If the
 * paragraphs can't be stored, the files go back to what they were.
 */
export async function touchUpUploadWorkflow(
  uploadRecordId: string,
  s3UploadKey: string,
  runId: string,
): Promise<void> {
  const transcriptJsonKey = `${uploadRecordId}/transcript.json`;
  let problem: string | undefined;
  try {
    // Before the touch-up, which joins a speaker's paragraphs: one that someone
    // gave to another speaker has to stay apart.
    const kept = await keepStoredSpeakers(
      uploadRecordId,
      transcriptJsonKey,
      s3UploadKey,
      'all',
    );
    setCurrentDetails('Correcting punctuation and misheard words');
    const result = await touchUpRetranscriptionFlex(
      uploadRecordId,
      transcriptJsonKey,
      s3UploadKey,
    );
    if (result.gone) {
      throw ApplicationFailure.nonRetryable(
        'The upload was deleted or its file replaced',
      );
    }
    problem = result.problem;
    // Not to be cancelled between publishing the files and this.
    await CancellationScope.nonCancellable(() =>
      storeTranscriptParagraphs(
        uploadRecordId,
        transcriptJsonKey,
        // There may have been no speakers to keep, and labels given since.
        {
          ...(kept ? { keepSpeakers: true } : { keepParagraphLabels: true }),
          runId,
        },
      ),
    );
  } catch (err) {
    await CancellationScope.nonCancellable(() =>
      publishStoredTranscript(uploadRecordId, s3UploadKey),
    );
    if (isCancellation(err)) throw err;
    throw ApplicationFailure.nonRetryable(innermost(err).message, UNCHANGED);
  }
  try {
    await annotateAgain(uploadRecordId);
  } catch (err) {
    if (isCancellation(err)) throw err;
    throw ApplicationFailure.nonRetryable(
      `The transcript was touched up, but a later step failed: ${innermost(err).message}`,
    );
  }
  if (problem) {
    throw ApplicationFailure.nonRetryable(
      `The transcript was replaced, but is mostly uncorrected: ${problem}`,
    );
  }
}

/** Annotations, translation and summary for changed paragraphs. */
async function annotateAgain(
  uploadRecordId: string,
  strategy?: 'whole-sermon',
): Promise<void> {
  setCurrentDetails('Annotating');
  await annotateTranscriptFlex(uploadRecordId, { force: true, strategy });
  try {
    await translateTranscriptFlex(uploadRecordId, { force: true });
  } catch (err) {
    if (isCancellation(err)) throw err;
    // As in annotateTranscriptWorkflow: not worth annotating again for.
    log.warn('Transcript translation failed; going on without it', {
      uploadRecordId,
      error: innermost(err).message,
    });
  }
  // Embeds the changed paragraphs and indexes the upload too.
  await executeChild(summarizeUploadWorkflow, {
    taskQueue: BACKGROUND_QUEUE,
    typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadRecordId }],
    priority: inheritPriority(),
    workflowId: `summarizeUpload:retranscribe:${uploadRecordId}`,
    args: [uploadRecordId, { embedParagraphs: true, force: true }],
  });
}

/**
 * Undo a retranscription: the Whisper transcript, annotations and summary the
 * upload had before (`just restore-transcript <id>`).
 */
export async function restoreTranscriptWorkflow(
  uploadRecordId: string,
): Promise<void> {
  const s3UploadKey = await restoreTranscript(uploadRecordId);
  await publishStoredTranscript(uploadRecordId, s3UploadKey);
  await embedTranscriptParagraphsDirect(uploadRecordId);
  await embedUploadDirect(uploadRecordId);
  await executeChild(indexDocumentWorkflow, {
    workflowId: `media:restore:${uploadRecordId}`,
    workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
    workflowExecutionTimeout: '1 day',
    retry: { maximumInterval: '5 minutes' },
    args: ['media', uploadRecordId],
    taskQueue: BACKGROUND_QUEUE,
    priority: inheritPriority(),
    typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: uploadRecordId }],
  });
}
