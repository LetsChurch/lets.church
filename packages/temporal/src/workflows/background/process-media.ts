import {
  ActivityCancellationType,
  ApplicationFailure,
  CancellationScope,
  executeChild,
  getExternalWorkflowHandle,
  isCancellation,
  log,
  ParentClosePolicy,
  patched,
  proxyActivities,
  setCurrentDetails,
  setHandler,
  sleep,
  startChild,
  WorkflowIdReusePolicy,
  workflowInfo,
} from '@temporalio/workflow';
import { invariant } from 'es-toolkit';

import type * as backgroundActivities from '../../activities/background';
import type { TranscriptionTimings } from '../../activities/background/transcription-run';
import type * as probeActivities from '../../activities/probe';
import type * as transcodeActivities from '../../activities/transcode';
import {
  BACKGROUND_QUEUE,
  PRIORITY_REPROCESS,
  PRIORITY_USER,
  PROBE_QUEUE,
  TRANSCODE_QUEUE,
  TRANSCRIBE_QUEUE,
} from '../../queues';
import { stopRetranscribingSignal } from '../../refs';
import { UPLOAD_ID_KEY } from '../../search-attributes';
import { type LcLink, staticMeta } from '../../util/dashboard-links';
import {
  DETERMINISTIC_LLM_FALLBACK_FAILURE,
  isDeterministicLlmFallbackFailure,
} from '../../util/llm-completion-guards';
import {
  COHERE_TRANSCRIBE_2,
  getsTouchUp,
  WHISPER,
  type KeepSpeakers,
  type TranscriptEngine,
} from '../../util/transcript-engine';
import {
  type Probe,
  probeHasAudio,
  probeIs4k,
  probeIsVideoFile,
  probePrimaryFrameRate,
} from '../../util/zod';
import { inheritPriority } from '../priority';
import { annotateTranscriptWorkflow } from './annotate-transcript';
import { generateStoryboardWorkflow } from './generate-storyboard';
import { indexDocumentWorkflow } from './index-document';
import { touchUpRetranscriptionFlex, touchUpTranscriptFlex } from './llm-flex';
import { moderateUploadWorkflow } from './moderate-upload';
import { moveUploadRecordWorkflow } from './storage-move';
import { suggestUploadSeriesWorkflow } from './suggest-upload-series';
import { summarizeUploadWorkflow } from './summarize-upload';
import { isUploadDeletedFailure, uploadIsDeleted } from './upload-deleted';

// Probe, transcode and transcribe run for hours, and a deploy that replaces
// their worker cancels a job still running at the end of its drain
// (TEMPORAL_SHUTDOWN_GRACE_TIME), which uses up an attempt. Four attempts let
// a long job outlast a few deploys before this workflow fails (and is retried
// as a whole, per its caller's retry policy).
export const WORKER_ACTIVITY_ATTEMPTS = 4;

// For retranscribing: about 15 minutes, for a database, storage or model outage to end: an upload
// that fails isn't tried again in the same run.
export const OUTAGE_RETRY = {
  initialInterval: '30 seconds',
  maximumAttempts: 6,
} as const;

const { probe } = proxyActivities<typeof probeActivities>({
  // Probe downloads the whole source first. A 4K service recording is 7-9 GB
  // and ingest downloads can run at 2-3 MB/s under load, so 20 minutes failed
  // every attempt for large files. The heartbeat (per 100 MB part) still
  // catches a stuck download within 10 minutes.
  startToCloseTimeout: '3 hours',
  heartbeatTimeout: '10 minutes',
  taskQueue: PROBE_QUEUE,
  retry: { maximumAttempts: WORKER_ACTIVITY_ATTEMPTS },
});

// These write files. On cancel, wait for them to actually stop before this
// workflow closes, so a delete that waits for it to close (see
// cancelUploadProcessing) doesn't race files still being uploaded.
const TRANSCODE_ACTIVITY_OPTIONS = {
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  heartbeatTimeout: '10 minutes',
  taskQueue: TRANSCODE_QUEUE,
  retry: { maximumAttempts: WORKER_ACTIVITY_ATTEMPTS },
} as const;

/**
 * Transcode/transcribe time limit, scaled to the media's length: a flat 180
 * minutes timed out a 5.7-hour video on every attempt on slower (software)
 * encoders. The heartbeat timeout still catches hung work quickly.
 */
export function mediaTimeoutMinutes(probeRes: Probe) {
  const seconds = Number(probeRes.format.duration);
  if (!Number.isFinite(seconds) || seconds <= 0) return 180;
  return Math.max(180, Math.ceil((seconds / 60) * 1.5) + 60);
}

/**
 * Time limit for transcode and createThumbnails, which run at the same time on
 * the same worker. A 4K source encodes its whole ladder (4K, 1080p, 720p,
 * 480p), and on the software (non-AMA) workers a 30fps 4K sermon took about
 * 3.5x its length (53 minutes of media needed ~180). The queue can't say which
 * kind of worker takes the job, so every 4K source gets the software budget:
 * 5x the length plus an hour at 30fps, scaled up to 2x for 60fps (an unknown
 * rate counts as 60fps). Other sources keep mediaTimeoutMinutes.
 *
 * transcode heartbeats while ffmpeg is running, not when it makes progress, so
 * this limit is also what stops a stalled 4K encode.
 */
export function transcodeTimeoutMinutes(probeRes: Probe) {
  const base = mediaTimeoutMinutes(probeRes);
  if (!probeIs4k(probeRes)) return base;
  const fps = probePrimaryFrameRate(probeRes) ?? 60;
  const factor = 5 * Math.min(2, Math.max(1, fps / 30));
  const seconds = Number(probeRes.format.duration);
  if (!Number.isFinite(seconds) || seconds <= 0) return Math.max(base, 360);
  return Math.max(base, Math.ceil((seconds / 60) * factor) + 60);
}

/** transcode and createThumbnails (which decodes the whole video too). */
function transcodeActivitiesFor(probeRes: Probe) {
  return proxyActivities<typeof transcodeActivities>({
    ...TRANSCODE_ACTIVITY_OPTIONS,
    startToCloseTimeout: `${transcodeTimeoutMinutes(probeRes)} minutes`,
  });
}

// Served by the Python worker (services/transcribe), so there's no TS module to
// derive the type from; this mirrors its `transcribe` activity signature.
// Pass `language` and `engine` only when set, so a worker from before they
// existed still serves uploads without them.
type TranscribeActivities = {
  transcribe(
    uploadRecordId: string,
    s3UploadKey: string,
    storageLocation?: string,
    // ISO 639-1 code to force; detected when left out.
    language?: string | null,
    // The worker chooses by language when left out.
    engine?: TranscriptEngine,
    run?: RetranscribeRunLimits,
  ): Promise<
    | {
        leftOut?: undefined;
        transcriptKey: string;
        transcriptJsonKey: string;
        additionalKeys: string[];
        // Absent from a worker that predates them.
        engine?: string;
        language?: string;
        whisperReason?: string | null;
        words?: number;
        timings?: TranscriptionTimings;
      }
    | { leftOut: string }
  >;
};

// A worker takes a job or two ahead of its GPU, and the time limit runs while they
// wait for the ones before them, which can be all-day recordings.
const GPU_WAIT_MINUTES = 6 * 60;

function transcribeFor(probeRes: Probe, inRun: boolean) {
  return proxyActivities<TranscribeActivities>({
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    startToCloseTimeout: `${mediaTimeoutMinutes(probeRes) + GPU_WAIT_MINUTES} minutes`,
    heartbeatTimeout: '10 minutes',
    taskQueue: TRANSCRIBE_QUEUE,
    retry: inRun ? OUTAGE_RETRY : { maximumAttempts: WORKER_ACTIVITY_ATTEMPTS },
  }).transcribe;
}

// Cancelling a run depends on it, during an outage too.
const { isTranscriptReplaced } = proxyActivities<typeof backgroundActivities>({
  startToCloseTimeout: '1 minute',
  taskQueue: BACKGROUND_QUEUE,
  retry: OUTAGE_RETRY,
});

const {
  getFinalizedUploadKey,
  getStoredProbe,
  getTranscribeOptions,
  getUploadLanguageOverride,
  keepSpeakers,
  recordTranscriptionRun,
  storeTranscriptParagraphs,
  clearTranscriptParagraphs,
  recordTranscriptPipelineVersion,
  updateUploadRecord,
  ensureStorageCapacity,
  getUploadStorageLocation,
  createRecordMove,
  markStoryboardGenerated,
} = proxyActivities<typeof backgroundActivities>({
  startToCloseTimeout: '10 minute',
  heartbeatTimeout: '1 minute',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

// Listing a record's public prefix can take a while for long HLS ladders.
const { measurePublicUsage } = proxyActivities<typeof backgroundActivities>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '5 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

/**
 * Ask a running generateStoryboardWorkflow for the upload to stop. Its
 * activity sees the cancellation at its next heartbeat. Nothing running (the
 * usual case) is fine.
 */
async function cancelStoryboardWorkflow(targetId: string) {
  try {
    // Matches makeGenerateStoryboardWorkflowId (workflow-ids.ts isn't
    // workflow-safe).
    await getExternalWorkflowHandle(`generateStoryboard:${targetId}`).cancel();
  } catch (err) {
    if (CancellationScope.current().consideredCancelled) throw err;
  }
}

// How often a parked upload re-checks for storage capacity.
const STORAGE_RECHECK_INTERVAL = '10 minutes';

/**
 * Make sure the record's location can hold the processed output before any
 * artifact is written: proceed, relocate the record (cheap before transcode;
 * a full move if it already has artifacts), or park and re-check until
 * capacity frees up. Returns the location processing should use.
 */
async function waitForStorageCapacity(
  targetId: string,
  probe: Probe,
): Promise<string> {
  for (;;) {
    const decision = await ensureStorageCapacity(targetId, probe);
    if (decision.action === 'proceed') {
      return decision.storageLocation;
    }
    if (decision.action === 'relocate') {
      setCurrentDetails(
        `Relocating to ${decision.targetLocation} for storage capacity`,
      );
      const storageMoveId = await createRecordMove({
        uploadRecordId: targetId,
        targetLocation: decision.targetLocation,
        reason: 'capacity',
      });
      const moved = await executeChild(moveUploadRecordWorkflow, {
        args: [{ storageMoveId, uploadRecordId: targetId }],
        workflowId: `storageMove:${storageMoveId}`,
        taskQueue: BACKGROUND_QUEUE,
        priority: inheritPriority(),
      });
      if (!moved.ok) {
        // e.g. the target filled up meanwhile; back off before re-deciding.
        setCurrentDetails(`Relocation failed: ${moved.reason}`);
        await sleep(STORAGE_RECHECK_INTERVAL);
      }
      continue;
    }
    setCurrentDetails(
      decision.action === 'moving'
        ? 'Waiting for a storage move to finish'
        : 'Waiting for storage capacity',
    );
    await sleep(
      decision.action === 'moving' ? '1 minute' : STORAGE_RECHECK_INTERVAL,
    );
  }
}

const { sendUploadErrorNotification, triggerPagerDutyAlert } = proxyActivities<
  typeof backgroundActivities
>({
  startToCloseTimeout: '1 minute',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 3 },
});

export type RetranscribeRunLimits = {
  runId: string;
  /** Leave the upload as it is when its language isn't one of these. */
  languages?: string[];
};

/** For the retranscription that started it. */
export type RetranscribedMedia = {
  /** Why the upload was left as it was. */
  leftOut?: string;
  /** It was told to stop before there was a new transcript. */
  stopped?: boolean;
  /** How many words the new transcript has. */
  words?: number;
  /** Why Whisper transcribed it instead of Transcribe 2. */
  whisperReason?: string;
};

const STOPPED = 'stopped';
type Transcribed = ReturnType<TranscribeActivities['transcribe']>;

export async function processMediaWorkflow(
  targetId: string,
  scope: 'transcode' | 'transcribe' | 'everything' = 'everything',
  // When true, reuse the probe metadata persisted on the initial run
  // (via `getStoredProbe`) instead of paying for a fresh download +
  // ffprobe. Defaults to false so fresh uploads, imports, and retries
  // always probe live; reprocess flows opt in (and default it to true).
  skipProbe = false,
  // Resolved dashboard deep-links (upload + channel pages) forwarded by
  // the starter so every child workflow's User Metadata tab carries the
  // same links. Empty when the starter couldn't resolve them (e.g. no
  // channel, or WEB_URL unset). Built outside the workflow sandbox — never
  // call `uploadDashboardLinks`/`absoluteWebUrl` here (they read process.env).
  links: Array<LcLink> = [],
  // Force a speech model (retranscribing). Left out, the channel's setting
  // and then the worker decide.
  forcedEngine?: TranscriptEngine,
  // Retranscribing only: give the new transcript the old one's speakers.
  keep?: KeepSpeakers,
  // An old upload done again with many others: skip the moderation screen if
  // this file has had one.
  onlyUnscreened = false,
  // Set by a retranscription run.
  limits?: RetranscribeRunLimits,
): Promise<RetranscribedMedia | undefined> {
  const inheritChildPriority = patched(
    'inherit-process-media-child-priority-v1',
  );
  const storageLocationsV1 = patched('storage-locations-v1');
  const stopQuietlyWhenDeleted = patched('process-media-stop-when-deleted-v1');
  let retranscribeProblem: string | null = null;
  const retranscribed: RetranscribedMedia = {};
  const stoppable = new CancellationScope();
  // An earlier attempt may have replaced the transcript, and failed after that.
  // Then this one has to finish the job, whatever it finds.
  const run =
    limits &&
    workflowInfo().attempt > 1 &&
    (await isTranscriptReplaced({
      runId: limits.runId,
      uploadRecordId: targetId,
    }))
      ? undefined
      : limits;
  if (run) setHandler(stopRetranscribingSignal, () => stoppable.cancel());
  const transcribeInRun = async (transcribe: () => Transcribed) => {
    if (!run) return transcribe();
    try {
      return await stoppable.run(transcribe);
    } catch (err) {
      if (!isCancellation(err)) {
        // It has been retried for as long as an outage may last. Doing this
        // workflow again would download the original as often once more.
        throw ApplicationFailure.create({
          message: 'Transcribing failed',
          nonRetryable: true,
          cause: err instanceof Error ? err : undefined,
        });
      }
      if (CancellationScope.current().consideredCancelled) throw err;
      return STOPPED;
    }
  };
  const annotateFailureNonFatal = patched('process-media-annotate-nonfatal-v1');
  const storyboardInThumbnails = patched('storyboard-in-thumbnails-v1');
  const skipTranscribeWithoutAudio = patched(
    'skip-transcribe-without-audio-v1',
  );
  const transcribeLanguageOverride = patched('transcribe-language-override-v1');
  // The channel's choice of speech model, and a record of each run's timing.
  const transcribeEngines = patched('transcribe-engines-v1');
  // An audio recording with metadata `data` streams is audio, not video: no
  // thumbnails or storyboard, which have no picture to take.
  const ignoreDataStreams = patched('audio-file-ignores-data-streams-v1');
  // Screen each newly transcribed upload against the moderation policy.
  const moderateAfterTranscribe = patched(
    'moderate-upload-after-transcribe-v1',
  );
  // Correct the punctuation of Transcribe 2's transcripts before using them.
  const touchUp = patched('touch-up-transcript-v1');
  // Suggest a series for each newly annotated upload.
  const suggestSeriesAfterAnnotate = patched(
    'suggest-series-after-annotate-v1',
  );
  // Propagate UploadId to every child / grandchild so the whole tree is
  // searchable in the Temporal UI by upload. Temporal does NOT inherit
  // search attributes automatically — see handle-multipart-media-upload.ts
  // for the same pattern. Other keys (channel, user) aren't readily
  // available here without an extra DB lookup; UploadId alone is enough to
  // navigate the tree.
  const childSearchAttrs = [{ key: UPLOAD_ID_KEY, value: targetId }];
  // Set while the transcript is processed during the transcode.
  let stopEarlyTranscript: (() => Promise<void>) | undefined;

  try {
    // Reflect the live stage in the Temporal UI's User Metadata tab so an
    // operator can see where a long media run is without reading the event
    // history. `setCurrentDetails` is overwrite-only single-line markdown.
    setCurrentDetails('Probing media');
    const s3UploadKey = await getFinalizedUploadKey(targetId);
    // Probe/transcode/transcribe workers have no DB access; they're told
    // which location holds the record.
    let storageLocation = storageLocationsV1
      ? await getUploadStorageLocation(targetId)
      : undefined;

    // Skip-probe reuses the stored probe.json; a null result (missing or
    // unparseable) transparently falls back to a live probe so no upload
    // is silently left unprocessed.
    const probeRes =
      (skipProbe ? await getStoredProbe(targetId) : null) ??
      (await probe(targetId, s3UploadKey, storageLocation));
    invariant(probeRes !== null, 'Probe is null!');

    // Capacity is re-checked with a precise estimate before transcoding writes
    // anything to public (and may relocate the record). Transcribe-only runs
    // write a few small transcript files, so they skip the check.
    if (storageLocationsV1 && scope !== 'transcribe') {
      setCurrentDetails('Checking storage capacity');
      storageLocation = await waitForStorageCapacity(targetId, probeRes);
    }

    setCurrentDetails(
      scope === 'transcode'
        ? 'Transcoding'
        : scope === 'transcribe'
          ? 'Transcribing'
          : 'Transcoding & transcribing',
    );

    // The thumbnail pass rewrites the storyboard (and prunes sheets it didn't
    // write), so stop any generateStoryboardWorkflow still writing this
    // upload's (a backfill child, or one an earlier attempt started) rather
    // than let the two interleave.
    if (
      storyboardInThumbnails &&
      (scope === 'everything' || scope === 'transcode') &&
      probeIsVideoFile(probeRes, { ignoreDataStreams })
    ) {
      await cancelStoryboardWorkflow(targetId);
    }

    const wantsTranscript = scope === 'everything' || scope === 'transcribe';
    // A video with no audio track has nothing to transcribe: the transcribe
    // worker's audio extraction fails on every attempt.
    const hasNoAudio = skipTranscribeWithoutAudio && !probeHasAudio(probeRes);
    const willTranscribe = wantsTranscript && !hasNoAudio;
    let language: string | null = null;
    let engine = forcedEngine ?? null;
    let processesTranscriptEarly = false;
    if (willTranscribe && transcribeEngines) {
      const chosen = await getTranscribeOptions(targetId);
      language = chosen.language;
      engine ??= chosen.engine;
      // Transcoding can take an hour longer than transcribing, so don't wait
      // for it. But until a replaced file is transcoded the page plays the old
      // one, which needs its own transcript. (An older worker doesn't say.)
      processesTranscriptEarly =
        scope === 'everything' &&
        chosen.playable === false &&
        patched('process-transcript-while-transcoding-v1');
    } else if (willTranscribe && transcribeLanguageOverride) {
      language = await getUploadLanguageOverride(targetId);
    }
    let speech: [
      language?: string | null,
      engine?: TranscriptEngine,
      run?: RetranscribeRunLimits,
    ] = [];
    if (engine) {
      speech = run ? [language, engine, run] : [language, engine];
    } else if (language) {
      speech = [language];
    }
    const transcribePromise = willTranscribe
      ? transcribeInRun(() =>
          transcribeFor(probeRes, Boolean(run))(
            targetId,
            s3UploadKey,
            storageLocation,
            ...speech,
          ),
        )
      : null;

    const transcodePromise =
      scope === 'everything' || scope === 'transcode'
        ? transcodeActivitiesFor(probeRes).transcode(
            targetId,
            s3UploadKey,
            probeRes,
            storageLocation,
          )
        : null;
    const thumbnailsPromise =
      (scope === 'everything' || scope === 'transcode') &&
      probeIsVideoFile(probeRes, { ignoreDataStreams })
        ? storyboardInThumbnails
          ? transcodeActivitiesFor(probeRes).createThumbnails(
              targetId,
              s3UploadKey,
              probeRes,
              storageLocation,
              { storyboard: true },
            )
          : transcodeActivitiesFor(probeRes).createThumbnails(
              targetId,
              s3UploadKey,
              probeRes,
              storageLocation,
            )
        : null;
    // The transcript's steps can run while the media is still transcoding.
    let stage: string | null = null;
    let transcoding = processesTranscriptEarly;
    const showStage = (text: string) => {
      stage = text;
      setCurrentDetails(transcoding ? `${text} (still transcoding)` : text);
    };

    // Detached: Jev screens in seconds, but a flagged upload's second opinion
    // runs on Flex and can wait hours for capacity. Moderation only queues
    // uploads for admins, so it must never hold up or fail processing.
    const startModerationScreen = async (
      trigger: 'on-transcribe' | 'on-no-audio',
    ) => {
      try {
        await startChild(moderateUploadWorkflow, {
          // One per processing run (stable across this run's retries, new
          // for every reprocess): an earlier run's second opinion can hold
          // its id for up to a day on Flex, and a re-transcription of the
          // same file (a language override, a retry) still has to be
          // screened. Concurrent screens are safe: a second opinion only
          // attaches to the screen it was made for.
          workflowId: `moderateUpload:${trigger}:${workflowInfo().firstExecutionRunId}`,
          // The content was just written, so screen it even if an earlier
          // screen looks current, and tell the site admin if it's flagged.
          args: [
            targetId,
            {
              refresh: true,
              processed: true,
              notify: true,
              ...(onlyUnscreened && { onlyUnscreened }),
            },
          ],
          taskQueue: BACKGROUND_QUEUE,
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
          parentClosePolicy: ParentClosePolicy.ABANDON,
          priority: inheritChildPriority
            ? inheritPriority()
            : { priorityKey: PRIORITY_USER },
          typedSearchAttributes: childSearchAttrs,
          ...staticMeta({ summary: 'Moderation screen', links }),
        });
      } catch (err) {
        if (CancellationScope.current().consideredCancelled) throw err;
        if (
          !(err instanceof Error) ||
          err.name !== 'WorkflowExecutionAlreadyStartedError'
        ) {
          log.warn('Could not start moderation screen', {
            uploadRecordId: targetId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };

    const recordTranscriptVersion = async () => {
      if (!patched('record-transcript-pipeline-version-v1')) return;
      try {
        await recordTranscriptPipelineVersion(targetId, s3UploadKey);
      } catch (err) {
        if (isCancellation(err)) throw err;
        // Only means a later reprocess of older uploads includes this one.
        log.warn('Could not record the transcript pipeline version', {
          targetId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    // Not when a step failed that the run could go on without.
    let transcriptComplete = true;
    // Everything made from the transcript. False when there's nothing left to
    // process: the upload was deleted or its file replaced.
    const processTranscript = async (
      transcribing: NonNullable<typeof transcribePromise>,
    ): Promise<boolean> => {
      const res = await transcribing;
      if (res === STOPPED) {
        retranscribed.stopped = true;
        return false;
      }
      if (res.leftOut !== undefined) {
        retranscribed.leftOut = res.leftOut;
        return false;
      }
      if (res.whisperReason) retranscribed.whisperReason = res.whisperReason;
      if (res.words !== undefined) retranscribed.words = res.words;

      // Before the touch-up, which cuts paragraphs where the speaker changes.
      const kept =
        forcedEngine && keep
          ? await keepSpeakers(
              targetId,
              res.transcriptJsonKey,
              s3UploadKey,
              keep,
            )
          : false;

      // The languages it was for before it was for every one.
      const isEarlier =
        res.engine === COHERE_TRANSCRIBE_2
          ? res.language === 'en'
          : res.engine === WHISPER && res.language === 'sv';
      const correct =
        touchUp &&
        getsTouchUp(res.engine, res.language) &&
        (isEarlier || patched('touch-up-every-language-v1'));
      if (correct) {
        // The worker has already marked the upload as transcribed, and this
        // can wait hours for capacity: meanwhile, show the transcript as it
        // is. Not over a finished one of the same file, whose annotations
        // would go with it; retranscribing, there always is one.
        if (!forcedEngine) {
          await storeTranscriptParagraphs(targetId, res.transcriptJsonKey, {
            provisional: true,
          });
        }
        showStage('Correcting punctuation');
        let isGone = false;
        try {
          const { problem, gone = false } = await (
            forcedEngine ? touchUpRetranscriptionFlex : touchUpTranscriptFlex
          )(targetId, res.transcriptJsonKey, s3UploadKey);
          isGone = gone;
          if (problem) transcriptComplete = false;
          if (problem && forcedEngine) {
            retranscribeProblem = `The transcript was replaced, but its punctuation is mostly uncorrected: ${problem}`;
          }
        } catch (err) {
          if (isCancellation(err)) throw err;
          transcriptComplete = false;
          const error = err instanceof Error ? err.message : String(err);
          log.warn('Correcting punctuation failed; going on without it', {
            targetId,
            error,
          });
          if (forcedEngine) {
            retranscribeProblem = `The transcript was replaced, but correcting its punctuation failed: ${error}`;
          }
        }
        if (isGone) {
          // Deleted, or its file replaced, which has a run of its own: the
          // transcript is that one's by now.
          showStage('Upload deleted or replaced — stopped');
          if (!forcedEngine) return false;
          throw ApplicationFailure.nonRetryable(
            'The upload was deleted or its file replaced',
          );
        }
      }

      const stored = await storeTranscriptParagraphs(
        targetId,
        res.transcriptJsonKey,
        ...(forcedEngine
          ? [
              {
                ...(kept
                  ? { keepSpeakers: true }
                  : { forgetSpeakerNames: true }),
                ...(limits && { runId: limits.runId }),
              },
            ]
          : correct
            ? // Someone may have labelled paragraphs of the uncorrected one.
              [{ keepParagraphLabels: true }]
            : []),
      );
      const force = !stored.changed && stored.outdated === true;
      if (transcribeEngines && res.engine) {
        await recordTranscriptionRun(targetId, workflowInfo().runId, {
          kind: 'pipeline',
          engine: res.engine,
          language: res.language,
          timings: res.timings ?? {},
        });
      }

      // LLM post-processing. Summary and annotation pipelines run as
      // independent child workflows so admins can regenerate either one
      // from the dashboard without paying for the other (~$0.02 / call
      // each). They run **sequentially** — annotate first, then
      // summarize — because the summarize prompt consumes the OUTLINE
      // annotations written by annotate to produce per-section
      // descriptions (YouTube-style chapters). Without outlines on
      // disk first, summarize falls back to a flat summary with no
      // sections.
      //
      // These always run on the transcribe path (no skip option). A changed
      // transcript atomically replaces paragraphs, cascade-deletes annotations,
      // and invalidates summary state; an identical activity retry is a no-op.
      // (Retrying this whole workflow isn't, for a touched-up transcript: the
      // model may punctuate it differently the second time.)
      // The Batch submission checks below then skip any work that is already
      // present, preserving retry idempotency without retaining stale output.
      //
      // `embedParagraphs: true` because changed paragraphs need embedding (the
      // admin regen path defaults this to false since paragraph text is stable
      // across prompt changes). `force` only when the transcript came out the same
      // but an earlier pipeline version made the rest. Otherwise submission skips
      // persisted results, so a parent retry does not submit duplicate work. The
      // admin "Regenerate" mutations pass `force: true` too.
      //
      // Graceful degradation: if annotate fails, still attempt summarize, then
      // finish the run and page ops (below). Runs from before that patch
      // instead fail: retryably for a transient annotation failure, or
      // non-retryably for a deterministic fallback failure.
      let annotateError: unknown = null;
      try {
        showStage('Annotating transcript');
        await executeChild(annotateTranscriptWorkflow, {
          workflowId: `annotateTranscript:on-transcribe:${s3UploadKey}`,
          args: [targetId, { force }],
          taskQueue: BACKGROUND_QUEUE,
          priority: inheritChildPriority
            ? inheritPriority()
            : { priorityKey: PRIORITY_USER },
          typedSearchAttributes: childSearchAttrs,
          ...staticMeta({ summary: 'Annotate transcript', links }),
        });
      } catch (err) {
        annotateError = err;
        transcriptComplete = false;
      }

      if (suggestSeriesAfterAnnotate && annotateError === null) {
        // Detached, after annotate (it reads the cited passages and outline),
        // and only a suggestion: it must never hold up or fail processing.
        // Not when annotate failed: without passages and outline the pick is
        // unreliable, and a "none" would clear an earlier, better one.
        try {
          await startChild(suggestUploadSeriesWorkflow, {
            // One per processing run, like the moderation screen: a
            // re-transcription is asked again.
            workflowId: `suggestUploadSeries:${workflowInfo().firstExecutionRunId}`,
            args: [targetId],
            taskQueue: BACKGROUND_QUEUE,
            workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
            parentClosePolicy: ParentClosePolicy.ABANDON,
            priority: inheritChildPriority
              ? inheritPriority()
              : { priorityKey: PRIORITY_USER },
            typedSearchAttributes: childSearchAttrs,
            ...staticMeta({ summary: 'Suggest series', links }),
          });
        } catch (err) {
          if (CancellationScope.current().consideredCancelled) throw err;
          if (
            !(err instanceof Error) ||
            err.name !== 'WorkflowExecutionAlreadyStartedError'
          ) {
            log.warn('Could not start series suggestion', {
              uploadRecordId: targetId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      showStage('Summarizing');
      if (moderateAfterTranscribe) {
        // Started after annotate (which writes the English translation of
        // non-English transcripts that the screen reads) and before
        // summarize, so a summarize failure can't skip it.
        await startModerationScreen('on-transcribe');
      }

      await executeChild(summarizeUploadWorkflow, {
        workflowId: `summarizeUpload:on-transcribe:${s3UploadKey}`,
        args: [targetId, { embedParagraphs: true, force }],
        taskQueue: BACKGROUND_QUEUE,
        priority: inheritChildPriority
          ? inheritPriority()
          : { priorityKey: PRIORITY_USER },
        typedSearchAttributes: childSearchAttrs,
        ...staticMeta({ summary: 'Summarize', links }),
      });

      if (annotateError !== null && annotateFailureNonFatal) {
        // Annotations (outline/chapters) are an enhancement: the media is
        // transcoded, transcribed and summarized, so don't fail the run. A
        // parent retry would redo hours of transcode/transcribe for nothing
        // (annotate already retries its own LLM calls for up to 3 days), and
        // the uploader would be emailed about a working upload. Page ops so
        // an admin can regenerate annotations once the cause is fixed.
        const message =
          annotateError instanceof Error
            ? annotateError.message
            : String(annotateError);
        showStage('Annotation failed (media processed)');
        try {
          // Deleted meanwhile: nothing to regenerate, so no page.
          if (
            isUploadDeletedFailure(annotateError) ||
            (await uploadIsDeleted(targetId))
          ) {
            return false;
          }
          if (forcedEngine) {
            // Reported by the retranscription, once the rest is done.
            retranscribeProblem = `The transcript was replaced, but annotating it failed: ${message}`;
          } else {
            await triggerPagerDutyAlert({
              dedupKey: `annotate-transcript:${targetId}`,
              summary: `Annotating transcript failed for upload ${targetId}: ${message}`,
              component: 'annotate-transcript',
              uploadId: targetId,
              customDetails: { uploadRecordId: targetId, error: message },
            });
          }
        } catch {
          // swallow — alerting is best-effort
        }
      } else if (annotateError !== null) {
        const message = `Post-transcribe pipeline: annotate failed — ${
          annotateError instanceof Error
            ? annotateError.message
            : String(annotateError)
        }`;
        if (isDeterministicLlmFallbackFailure(annotateError)) {
          throw ApplicationFailure.nonRetryable(
            message,
            DETERMINISTIC_LLM_FALLBACK_FAILURE,
          );
        }
        throw ApplicationFailure.retryable(
          message,
          'PostTranscribeAnnotationFailed',
        );
      }
      // Otherwise it's still due for a reprocess of older ones. Before the media
      // is done: a retry of only the transcode won't come by here.
      if (transcriptComplete) await recordTranscriptVersion();
      return true;
    };

    // A scope of its own, to stop it when the media fails.
    const transcriptScope = new CancellationScope();
    const earlyTranscript =
      processesTranscriptEarly && transcribePromise
        ? transcriptScope.run(() =>
            processTranscript(
              // Stopping it mustn't wait for the transcription, which isn't
              // part of the scope and can take hours.
              Promise.race([
                transcribePromise,
                CancellationScope.current().cancelRequested,
              ]),
            ),
          )
        : null;
    // Awaited below, once the media is done: a failure here mustn't cut the
    // transcode short, only for a retry to start it over.
    earlyTranscript?.catch(() => undefined);
    if (earlyTranscript) {
      stopEarlyTranscript = async () => {
        transcriptScope.cancel();
        await Promise.allSettled([earlyTranscript]);
      };
    }

    const work = [transcribePromise, transcodePromise, thumbnailsPromise];
    try {
      await Promise.all(work);
    } catch (err) {
      // When cancelled, wait for every writer to acknowledge (see the
      // WAIT_CANCELLATION_COMPLETED proxies) before closing, not just the
      // first; otherwise fail fast as before.
      if (CancellationScope.current().consideredCancelled) {
        await Promise.allSettled(work);
      }
      throw err;
    }
    transcoding = false;
    if (stage) setCurrentDetails(stage);

    if (storageLocationsV1) {
      await measurePublicUsage(targetId);
    }

    // The timeline storyboard. createThumbnails makes it from the same
    // decode as the thumbnails, so it only needs marking; otherwise (the AMA
    // path, or it failed there) generateStoryboardWorkflow samples it from
    // the renditions the transcode just wrote. Nice to have, so a failure
    // here doesn't fail the upload; the storyboard backfill picks up anything
    // left without one.
    const storyboard =
      storyboardInThumbnails && thumbnailsPromise
        ? (await thumbnailsPromise)?.storyboard
        : null;
    if (storyboard?.status === 'created' && storageLocation) {
      try {
        if (!(await markStoryboardGenerated(targetId, storageLocation))) {
          // Moved, moving or deleted meanwhile; the backfill retries it.
          log.info(
            'Storyboard left unmarked: the upload moved or was deleted',
            {
              uploadRecordId: targetId,
            },
          );
        }
      } catch (err) {
        if (CancellationScope.current().consideredCancelled) throw err;
        log.warn('Could not mark the storyboard generated', {
          uploadRecordId: targetId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (
      storyboard?.status !== 'skipped' &&
      patched('storyboard-v1') &&
      (scope === 'everything' || scope === 'transcode') &&
      probeIsVideoFile(probeRes, { ignoreDataStreams })
    ) {
      try {
        // Detached: preview frames mustn't hold up transcript storage, LLM
        // post-processing and the final index (the activity shares the busy
        // transcode queue). Upload deletion cancels it directly by id.
        await startChild(generateStoryboardWorkflow, {
          // Matches makeGenerateStoryboardWorkflowId (workflow-ids.ts isn't
          // workflow-safe).
          workflowId: `generateStoryboard:${targetId}`,
          args: [targetId],
          taskQueue: BACKGROUND_QUEUE,
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
          parentClosePolicy: ParentClosePolicy.ABANDON,
          // Lowest priority: other users' transcodes go first on the shared
          // transcode queue.
          priority: { priorityKey: PRIORITY_REPROCESS },
          typedSearchAttributes: childSearchAttrs,
          ...staticMeta({ summary: 'Generate storyboard', links }),
        });
      } catch (err) {
        if (CancellationScope.current().consideredCancelled) throw err;
        // Already running (e.g. from the backfill) is fine; anything else is
        // logged, and the backfill picks the upload up later.
        if (
          !(err instanceof Error) ||
          err.name !== 'WorkflowExecutionAlreadyStartedError'
        ) {
          log.warn('Could not start storyboard generation', {
            uploadRecordId: targetId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (hasNoAudio) {
      // Only once the new file is transcoded, like storeTranscriptParagraphs
      // below: until then the record still plays the old one. Media replaced
      // by a silent video must not keep the old file's transcript (or the
      // annotations, summary and transcript files built from it).
      await clearTranscriptParagraphs(targetId);
      // Mark transcription done (with no transcript) so the upload counts as
      // processed: the media page, the API's status and the failed-uploads
      // list all wait for transcribingFinishedAt. Do it on every scope: a
      // transcode-only retry starts with the transcription timestamps cleared
      // too. The probe is written in the same update because the media index
      // below reads it from the record to index this upload without a
      // summary, and the probe activity's own write is a signal that may not
      // have landed (or, with skipProbe, never happens).
      const now = new Date();
      await updateUploadRecord(targetId, {
        transcribingStartedAt: now,
        transcribingFinishedAt: now,
        transcribingProgress: 1,
        probe: probeRes,
      });
      // With no transcript, the screen reads the title and description.
      // (The same patch as the transcribe path: both shipped together.)
      if (moderateAfterTranscribe) {
        await startModerationScreen('on-no-audio');
      }
      await recordTranscriptVersion();
    }

    if (
      transcribePromise &&
      !(await (earlyTranscript ?? processTranscript(transcribePromise)))
    ) {
      return forcedEngine ? retranscribed : undefined;
    }

    // Final (re)index of the searchable media doc (lc_media_v1). On the
    // transcribe path summarize already indexed it; this keeps the non-transcribe
    // path covered and is a no-op until the upload has a summary embedding.
    setCurrentDetails('Indexing media');
    await executeChild(indexDocumentWorkflow, {
      workflowId: `media:${s3UploadKey}`,
      args: ['media', targetId],
      taskQueue: BACKGROUND_QUEUE,
      priority: inheritChildPriority
        ? inheritPriority()
        : { priorityKey: PRIORITY_USER },
      typedSearchAttributes: childSearchAttrs,
      ...staticMeta({ summary: 'Index media', links }),
      retry: { maximumAttempts: 2 },
    });
    if (retranscribeProblem) {
      throw ApplicationFailure.nonRetryable(retranscribeProblem);
    }
    return forcedEngine ? retranscribed : undefined;
  } catch (err) {
    // Let it stop writing before this fails, and a retry starts it again.
    await stopEarlyTranscript?.();
    // This workflow was cancelled (e.g. the upload is being deleted): not a
    // failure, so no error email or page. Cancellation isn't retried, so just
    // propagate. Checks the scope, not the error: a cancelled child or activity
    // alone is still a real failure of this run.
    if (CancellationScope.current().consideredCancelled) throw err;
    // The upload is being (or was) deleted: its files and record are going
    // away, so this run and every retry would fail. Also not a failure.
    // deleteUploadWorkflow tombstones the record and cancels this workflow;
    // a run that slips past the cancel lands here. Finish without retrying,
    // emailing, or paging.
    if (
      stopQuietlyWhenDeleted &&
      (isUploadDeletedFailure(err) || (await uploadIsDeleted(targetId)))
    ) {
      setCurrentDetails('Upload deleted — stopped');
      return;
    }
    // Another attempt wouldn't know that it was told to stop. Last of what
    // waits for something, since that can come meanwhile.
    if (run && stoppable.consideredCancelled) {
      let isReplaced: boolean;
      try {
        isReplaced = await isTranscriptReplaced({
          runId: run.runId,
          uploadRecordId: targetId,
        });
      } catch {
        throw ApplicationFailure.create({
          message: 'It was cancelled, but a step failed before that',
          nonRetryable: true,
          cause: err instanceof Error ? err : undefined,
        });
      }
      if (!isReplaced) return { stopped: true };
    }
    const { attempt, retryPolicy } = workflowInfo();
    const maxAttempts = retryPolicy?.maximumAttempts ?? 1;
    const terminal =
      isDeterministicLlmFallbackFailure(err) || attempt >= maxAttempts;
    if (terminal) setCurrentDetails('Failed');
    // Only a retranscription forces an engine. It reports the failure itself,
    // and nobody uploaded anything.
    if (terminal && !forcedEngine) {
      const message = err instanceof Error ? err.message : String(err);
      await sendUploadErrorNotification(targetId, message);
      // Best-effort ops alert on final failure; never mask the original
      // error if PagerDuty itself is unavailable.
      try {
        await triggerPagerDutyAlert({
          dedupKey: `process-media:${targetId}`,
          summary: `Media processing failed for upload ${targetId}: ${message}`,
          component: 'process-media',
          uploadId: targetId,
          customDetails: {
            uploadRecordId: targetId,
            scope,
            attempt,
            maxAttempts,
            error: message,
          },
        });
      } catch {
        // swallow — alerting is best-effort
      }
    }
    throw err;
  }
}
