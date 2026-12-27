import {
  Annotation,
  Channel,
  db,
  TranscriptParagraph,
  UploadRecord,
} from '@letschurch/db';
import { Context } from '@temporalio/activity';
import { and, asc, count, eq, gte, inArray, ne } from 'drizzle-orm';
import { invariant } from 'es-toolkit';

import { asError } from '../../util/activity-error';
import { whileHeartbeating } from '../../util/heartbeat';
import {
  ANNOTATE_MODEL,
  ANNOTATE_REASONING_EFFORT,
  ANNOTATE_STRATEGY,
  type AnnotateStrategy,
  llmFailureOutcome,
  recordLlmCall,
} from '../../util/llm';
import logger from '../../util/logger';
import { runAnnotation } from './annotate-transcript';
import {
  type CompletedCalls,
  readCompletedCalls,
  runSplitAnnotation,
  writeCompletedCalls,
} from './annotate-transcript-split';
import {
  assertSameWords,
  invalidateStudyGuide,
  lockUploadAnnotations,
} from './annotation-lock';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/annotate-upload',
});

// The admin failed-annotations list goes by an upload's latest `llm_call` of
// this activity (see `recordRun`).
const ANNOTATE_ACTIVITY = 'annotateTranscript';

/**
 * Generate OUTLINE / BIBLE / KEYWORD annotations for one upload via the
 * configured chat model. Reads paragraphs from `transcript_paragraph`,
 * runs the annotation strategy (`ANNOTATE_STRATEGY` unless `options.strategy`
 * says otherwise), then replaces any existing annotations for the upload's
 * paragraphs in a single transaction.
 *
 * `force: false` (the default, used by the first-pass transcribe path)
 * short-circuits when any annotation row already exists for this
 * upload's paragraphs so parent-workflow retries don't re-bill tokens
 * for work the previous attempt completed. `regenerateUploadAnnotations`
 * passes `force: true` to override that.
 *
 * Idempotent: the delete-then-insert is scoped to this upload's
 * paragraphs, so re-runs against the same data converge to the same
 * (model-deterministic) set.
 */
export default async function annotateTranscript(
  uploadRecordId: string,
  options: AnnotateTranscriptOptions = {},
) {
  const completed = readCompletedCalls(previousHeartbeatDetails());
  return whileHeartbeating(
    () => annotateUpload(uploadRecordId, { ...options, completed }),
    () => writeCompletedCalls(completed),
  );
}

/** What the last attempt of this activity recorded, if this is a retry. */
function previousHeartbeatDetails(): unknown {
  try {
    return Context.current().info.heartbeatDetails;
  } catch {
    return undefined;
  }
}

export type AnnotateTranscriptOptions = {
  force?: boolean;
  /** Overrides `ANNOTATE_STRATEGY`. */
  strategy?: AnnotateStrategy;
};

/**
 * The activity's body, for callers that run it many times inside one activity
 * of their own (the annotation backfill). `completed` carries finished calls
 * from a failed attempt into the next one.
 */
export async function annotateUpload(
  uploadRecordId: string,
  options: AnnotateTranscriptOptions & {
    completed?: CompletedCalls;
    /** Keep annotations made at or after this time, even with `force`. */
    keepSince?: Date;
    /** The `llm_call` activity to record calls under. */
    activity?: string;
  } = {},
) {
  const activityLogger = moduleLogger.child({
    temporalActivity: 'annotateTranscript',
    context: { args: { uploadRecordId } },
  });

  // Metadata anchor — same idea as summarize-upload: helps the model
  // pick the right section titles + scope of allusions.
  const upload = await db
    .select({
      title: UploadRecord.title,
      description: UploadRecord.description,
      channelName: Channel.name,
    })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadRecord.id, uploadRecordId))
    .then((r) => r[0]);
  invariant(upload, `Upload record ${uploadRecordId} not found`);

  const paragraphs = await db
    .select({
      id: TranscriptParagraph.id,
      order: TranscriptParagraph.order,
      text: TranscriptParagraph.text,
      words: TranscriptParagraph.words,
    })
    .from(TranscriptParagraph)
    .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
    .orderBy(asc(TranscriptParagraph.order));
  if (paragraphs.length === 0) {
    // No transcript paragraphs — e.g. a live stream / upload with no audio,
    // or one whose audio produced an empty transcript. There is nothing to
    // annotate, so skip gracefully rather than throwing: a hard failure here
    // cascades up and fails the whole post-transcribe workflow.
    activityLogger.info(
      `No transcript paragraphs for ${uploadRecordId} — skipping annotate (no audio / empty transcript)`,
    );
    return { paragraphs: 0, outline: 0, bible: 0, keyword: 0, skipped: 0 };
  }

  const paragraphIds = paragraphs.map((p) => p.id);

  const { activity = ANNOTATE_ACTIVITY, keepSince } = options;
  const reused = {
    paragraphs: paragraphs.length,
    outline: 0,
    bible: 0,
    keyword: 0,
    skipped: 0,
    // Nothing was rewritten, so a translation of these rows still holds.
    reused: true,
  };
  if (keepSince && (await isAnnotatedSince(db, paragraphIds, keepSince))) {
    return reused;
  }

  if (!options.force) {
    const [{ existing } = { existing: 0 }] = await db
      .select({ existing: count() })
      .from(Annotation)
      .where(isAnnotated(paragraphIds));
    if (existing > 0) {
      activityLogger.info(
        `Skipping annotate — ${existing} annotation row(s) already present (force=false)`,
      );
      return reused;
    }
  }

  const strategy = options.strategy ?? ANNOTATE_STRATEGY;
  activityLogger.info(
    `Annotating ${paragraphs.length} paragraphs with ${ANNOTATE_MODEL} (${strategy})`,
  );
  const callOptions = {
    tracking: { activity, uploadRecordId },
    serviceTier: 'flex',
  } as const;
  const { annotations, stats, lostWindows } =
    strategy === 'single-call'
      ? {
          ...(await runAnnotation(paragraphs, upload, ANNOTATE_MODEL, {
            ...callOptions,
            reasoningEffort: ANNOTATE_REASONING_EFFORT,
          })),
          lostWindows: 0,
        }
      : await runSplitAnnotation(paragraphs, upload, ANNOTATE_MODEL, strategy, {
          ...callOptions,
          completed: options.completed,
        }).catch(async (err: unknown) => {
          if (activity === ANNOTATE_ACTIVITY) {
            await recordRun(uploadRecordId, err);
          }
          throw err;
        });

  const now = new Date();
  const written = await db.transaction(async (tx) => {
    await lockUploadAnnotations(tx, uploadRecordId);
    // Someone may have regenerated them during the calls above.
    if (keepSince && (await isAnnotatedSince(tx, paragraphIds, keepSince))) {
      return false;
    }
    await assertSameWords(tx, paragraphs);
    await invalidateStudyGuide(tx, uploadRecordId);
    await tx.delete(Annotation).where(isAnnotated(paragraphIds));
    if (annotations.length > 0) {
      await tx
        .insert(Annotation)
        .values(annotations.map((a) => ({ ...a, updatedAt: now })));
    }
    // Clear `upload_record.sections` in the same transaction. The
    // delete-then-insert above produces fresh OUTLINE UUIDs, and the
    // existing sections array references the OLD UUIDs that no longer
    // exist — so any persisted descriptions are now dangling. Wipe
    // them so the next summarize re-populates the array against the
    // current outline set rather than the frontend rendering titles
    // without descriptions until somebody manually re-summarizes.
    await tx
      .update(UploadRecord)
      .set({ sections: [] })
      .where(eq(UploadRecord.id, uploadRecordId));
    return true;
  });
  if (lostWindows > 0 || activity !== ANNOTATE_ACTIVITY) {
    await recordRun(uploadRecordId);
  }
  if (!written) return reused;

  activityLogger.info(
    `Inserted annotations: outline=${stats.outline} bible=${stats.bible} keyword=${stats.keyword} skipped=${stats.skipped}`,
  );
  return {
    paragraphs: stats.paragraphs,
    outline: stats.outline,
    bible: stats.bible,
    keyword: stats.keyword,
    skipped: stats.skipped,
  };
}

/** The rows annotating makes: ORIGINAL ones come with the transcript. */
const isAnnotated = (paragraphIds: string[]) =>
  and(
    inArray(Annotation.paragraphId, paragraphIds),
    ne(Annotation.kind, 'ORIGINAL'),
  );

// Annotating replaces every row, so one new row means they all are. BIBLE rows
// don't count: backfillScriptureRefsWorkflow rewrites those on its own.
async function isAnnotatedSince(
  tx: Pick<typeof db, 'select'>,
  paragraphIds: string[],
  since: Date,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: Annotation.id })
    .from(Annotation)
    .where(
      and(
        inArray(Annotation.paragraphId, paragraphIds),
        inArray(Annotation.kind, ['OUTLINE', 'KEYWORD']),
        gte(Annotation.createdAt, since),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The admin failed-annotations list and its retry buttons go by an upload's
 * latest `llm_call`. A split run makes many calls, and the last one to settle
 * can disagree with how the run ended, so then end it with a row for the run
 * itself. It has no tokens: each call already recorded its own.
 */
async function recordRun(uploadRecordId: string, err?: unknown): Promise<void> {
  if (isActivityCancelled()) return;
  try {
    await recordLlmCall({
      model: ANNOTATE_MODEL,
      activity: ANNOTATE_ACTIVITY,
      uploadRecordId,
      promptTokens: null,
      completionTokens: null,
      durationMs: 0,
      outcome: err === undefined ? 'success' : llmFailureOutcome(err),
      errorMessage: err === undefined ? null : asError(err).message,
    });
  } catch (error) {
    // Only the list is affected; keep the original failure.
    moduleLogger.error(
      { uploadRecordId, err: asError(error) },
      'Failed to record how an annotation run ended',
    );
  }
}

function isActivityCancelled(): boolean {
  try {
    return Context.current().cancellationSignal.aborted;
  } catch {
    return false;
  }
}
