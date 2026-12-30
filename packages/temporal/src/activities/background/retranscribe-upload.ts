import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

import {
  Annotation,
  AppUser,
  Channel,
  db,
  Retranscription,
  Speaker,
  SpeakerAttribution,
  SpeakerParagraphLabel,
  TranscriptParagraph,
  TranscriptParagraphTranslation,
  UploadRecord,
} from '@letschurch/db';
import { ApplicationFailure } from '@temporalio/activity';
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  ne,
  notInArray,
  type SQL,
  sql,
} from 'drizzle-orm';
import { invariant } from 'es-toolkit';
import { z } from 'zod';

import { CURRENT_TRANSCRIPT_PIPELINE_VERSION } from '../../queues';
import { uploadRecordLocation } from '../../storage/locate';
import { retrySerializable } from '../../util/db-retry';
import { hasSameSpeakers } from '../../util/keep-speakers';
import logger from '../../util/logger';
import {
  type MarkedWord,
  type OriginalMark,
  originalSchema,
} from '../../util/original-language';
import {
  CANCELLED,
  eligible,
  hasReplacedWords,
  isOfCurrentFile,
  isWhisperByRun,
  pickOrder,
  type RetranscribeSelection,
  STOPPED,
} from '../../util/retranscribe-selection';
import {
  type RescueClip,
  rescueClips,
  reword,
  RewordError,
  type RewordParagraph,
  type RewordStats,
  spliceClips,
  type Word,
  wordsText,
} from '../../util/reword';
import {
  getsTouchUp,
  type RetranscribeMode,
  COHERE_TRANSCRIBE_2,
  WHISPER,
} from '../../util/transcript-engine';
import {
  TRANSCRIPT_FILE_KINDS,
  transcriptFiles,
  type TranscriptFiles,
  writeTranscriptFilesTo,
} from '../../util/transcript-files';
import { transcriptJsonSchema } from '../../util/transcript-json';
import {
  isUploadProcessing,
  isWorkflowRunning,
} from '../../util/workflow-running';
import { makeRestoreTranscriptWorkflowId } from '../../workflow-ids';
import { invalidateStudyGuide, lockUploadAnnotations } from './annotation-lock';
import {
  carryParagraphLabels,
  forgetSpeakers,
} from './store-transcript-paragraphs';
import { keepEarlierTranscriptionRun } from './transcription-run';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/retranscribe-upload',
});

const compress = promisify(gzip);
const decompress = promisify(gunzip);

export async function countRetranscribeUploads(
  selection: RetranscribeSelection,
): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eligible(selection));
  return row?.n ?? 0;
}

export type RetranscribeItem = { id: string; channelId: string };

/**
 * Pick the run's next uploads (see `pickOrder`) and record them as running.
 * Ones picked earlier that are neither finished nor `inProgress` come first, so
 * a retried activity hands back what its lost attempt picked.
 */
export async function claimMoreRetranscriptions(
  selection: RetranscribeSelection,
  size: number,
  inProgress: string[],
): Promise<RetranscribeItem[]> {
  const { runId, mode, dryRun } = selection;
  const columns = { id: UploadRecord.id, channelId: UploadRecord.channelId };
  const unfinished = await db
    .select(columns)
    .from(Retranscription)
    .innerJoin(
      UploadRecord,
      eq(UploadRecord.id, Retranscription.uploadRecordId),
    )
    .where(
      and(
        eq(Retranscription.runId, runId),
        eq(Retranscription.status, 'running'),
        inProgress.length > 0
          ? notInArray(Retranscription.uploadRecordId, inProgress)
          : undefined,
      ),
    );
  if (unfinished.length > 0) return unfinished;

  const items = await db
    .select(columns)
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eligible(selection))
    .orderBy(...pickOrder())
    .limit(size);
  if (items.length > 0) {
    await db
      .insert(Retranscription)
      .values(
        items.map(({ id }) => ({ runId, uploadRecordId: id, mode, dryRun })),
      )
      .onConflictDoNothing();
  }
  return items;
}

/**
 * For runs from before `claimMoreRetranscriptions`, which claim with nothing
 * running. The new one has its own name so that a worker from before it can't
 * take the call and hand back what's in progress.
 */
export async function claimRetranscribeBatch(
  selection: RetranscribeSelection,
  size: number,
): Promise<RetranscribeItem[]> {
  return claimMoreRetranscriptions(selection, size, []);
}

type RunRow = { runId: string; uploadRecordId: string };

const isRow = ({ runId, uploadRecordId }: RunRow) =>
  and(
    eq(Retranscription.runId, runId),
    eq(Retranscription.uploadRecordId, uploadRecordId),
  );

/** Record how an upload ended. The first to say so wins: it knows why. */
export async function finishRetranscription(
  row: RunRow,
  outcome: {
    status: 'done' | 'checked' | 'held_back' | 'failed';
    reason?: string;
    /** Added to what the row has. */
    stats?: Record<string, unknown>;
  },
): Promise<void> {
  const finishedAt = new Date();
  const { stats, ...rest } = outcome;
  await db.transaction(async (tx) => {
    const [finished] = await tx
      .update(Retranscription)
      .set({
        ...rest,
        ...(stats && {
          stats: sql`coalesce(${Retranscription.stats}, '{}') || ${JSON.stringify(stats)}::jsonb`,
        }),
        finishedAt,
      })
      .where(and(isRow(row), eq(Retranscription.status, 'running')))
      .returning({ mode: Retranscription.mode });
    // Its annotations are new, so a later annotation backfill can skip it, and
    // so can a reprocess of older uploads.
    if (
      outcome.status === 'done' &&
      finished &&
      finished.mode !== 'reconcile'
    ) {
      await tx
        .update(UploadRecord)
        .set({
          annotationsBackfilledAt: finishedAt,
          transcriptPipelineVersion: CURRENT_TRANSCRIPT_PIPELINE_VERSION,
        })
        .where(eq(UploadRecord.id, row.uploadRecordId));
    }
  });
}

/**
 * The worker clears the finish time when it gives up on an upload, and the page
 * shows no transcript without one. For when the stored transcript is known to
 * be good, and of the file with this key.
 */
async function showTranscript(
  uploadRecordId: string,
  s3UploadKey: string,
  tx: Transaction | typeof db = db,
  finishedAt: Date | SQL = new Date(),
): Promise<void> {
  await tx
    .update(UploadRecord)
    .set({ transcribingFinishedAt: finishedAt })
    .where(
      and(
        eq(UploadRecord.id, uploadRecordId),
        eq(UploadRecord.finalizedUploadKey, s3UploadKey),
        isNull(UploadRecord.transcribingFinishedAt),
        exists(
          tx
            .select({ one: sql`1` })
            .from(TranscriptParagraph)
            .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId)),
        ),
      ),
    );
}

/**
 * Bring the published files and the finish time in line with the stored
 * transcript: after a restore, and after `full` gives up, which may be between
 * the worker publishing the new files and their paragraphs being stored.
 */
export async function publishStoredTranscript(
  uploadRecordId: string,
  s3UploadKey: string,
  /** The run that gave up. */
  run?: RunRow,
  /**
   * Only the worker has written since, if anything did. It replaces the JSON
   * first, so that tells whether the files are as they were.
   */
  { ifReplaced = false }: { ifReplaced?: boolean } = {},
): Promise<void> {
  const [upload] = await db
    .select({
      key: UploadRecord.finalizedUploadKey,
      engine: UploadRecord.transcriptEngine,
    })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId));
  if (upload?.key !== s3UploadKey) return;
  if (upload.engine !== COHERE_TRANSCRIBE_2) {
    const backup = await readOwnBackup(uploadRecordId, s3UploadKey);
    const isUnchanged = ifReplaced && (await isPublished(uploadRecordId));
    if (backup && (backup.isStored || !isUnchanged)) {
      await writeTranscriptFiles(
        uploadRecordId,
        s3UploadKey,
        backup.isStored ? backup.files : {},
        { touchedUp: !backup.isStored && (await isTouchedUp(uploadRecordId)) },
      );
    }
  } else if (!(await isPublished(uploadRecordId))) {
    await writeTranscriptFiles(uploadRecordId, s3UploadKey);
  }
  const before = run && (await finishTimeBefore(run));
  if (before) {
    await db
      .update(UploadRecord)
      // The worker had started, and isn't running any more.
      .set({
        transcribingStartedAt: null,
        transcribingFinishedAt: before,
        transcribingProgress: 1,
      })
      .where(
        and(
          eq(UploadRecord.id, uploadRecordId),
          eq(UploadRecord.finalizedUploadKey, s3UploadKey),
        ),
      );
  } else {
    await showTranscript(uploadRecordId, s3UploadKey);
  }
}

/** Whether the stored Whisper transcript is touched up, which a run made. */
async function isTouchedUp(uploadRecordId: string): Promise<boolean> {
  const [run] = await db
    .select({
      touchedUp: sql<string>`${Retranscription.stats}->>'newTouchedUp'`,
    })
    .from(Retranscription)
    .innerJoin(
      TranscriptParagraph,
      sql`${TranscriptParagraph.id} = (${Retranscription.stats}->>'newParagraphId')::uuid`,
    )
    .where(eq(Retranscription.uploadRecordId, uploadRecordId))
    .orderBy(desc(Retranscription.startedAt))
    .limit(1);
  // Nearly all that older runs made are, and they didn't note it.
  return run?.touchedUp !== 'false';
}

/** What `backUpTranscript` found, for a run that then fails. */
const backedUpSchema = z.object({
  paragraphId: z.string(),
  finishedAt: z.iso.datetime(),
});

/**
 * When the transcript that `full` was to replace was finished, if it's still
 * the stored one. The worker sets a new time before anything is stored, and
 * then the transcript would count as made since the runs that changed it.
 */
async function finishTimeBefore(run: RunRow): Promise<Date | null> {
  const [row] = await db
    .select({ stats: Retranscription.stats })
    .from(Retranscription)
    .where(isRow(run));
  const before = backedUpSchema.safeParse(row?.stats);
  if (!before.success) return null;
  const { paragraphId, finishedAt } = before.data;
  const isStored = await db.$count(
    TranscriptParagraph,
    eq(TranscriptParagraph.id, paragraphId),
  );
  return isStored ? new Date(finishedAt) : null;
}

/** Whether `full` has replaced the transcript that it backed up. */
export async function isTranscriptReplaced(run: RunRow): Promise<boolean> {
  const [row] = await db
    .select({ stats: Retranscription.stats })
    .from(Retranscription)
    .where(isRow(run));
  const { data } = backedUpSchema
    .pick({ paragraphId: true })
    .safeParse(row?.stats);
  if (!data) return false;
  return !(await db.$count(
    TranscriptParagraph,
    eq(TranscriptParagraph.id, data.paragraphId),
  ));
}

type SpokenWords = ReadonlyArray<{
  speaker?: string | null;
  words: ReadonlyArray<{ word: string }>;
}>;
/** Whether both have the same words from the same speakers. */
function hasSameWords(...transcripts: [SpokenWords, SpokenWords]): boolean {
  const [a, b] = transcripts.map((parts) =>
    JSON.stringify(
      parts.flatMap(({ speaker = null, words }) =>
        words.map((w) => [w.word, speaker]),
      ),
    ),
  );
  return a === b;
}

/** Whether transcript.json has the stored paragraphs' words and speakers. */
async function isPublished(uploadRecordId: string): Promise<boolean> {
  const { public: bucket } = await uploadRecordLocation(uploadRecordId);
  const { json } = await readFiles(bucket, uploadRecordId);
  if (!json) return false;
  const { segments } = transcriptJsonSchema.parse(JSON.parse(json));
  const { paragraphs } = await db.transaction((tx) =>
    readTranscript(tx, uploadRecordId),
  );
  return hasSameWords(segments, paragraphs);
}

/** A cancelled run's uploads that it never got to. */
export async function cancelUnfinishedRetranscriptions(
  runId: string,
): Promise<void> {
  await db
    .update(Retranscription)
    .set({ status: 'failed', reason: CANCELLED, finishedAt: new Date() })
    .where(
      and(
        eq(Retranscription.runId, runId),
        eq(Retranscription.status, 'running'),
      ),
    );
}

/**
 * Close what an earlier run left open. A cancelled run closes its own; one
 * that was terminated can't, and an open row keeps an upload from being
 * restored or moved. Only one run goes at a time, so any other's is over.
 */
export async function closeAbandonedRetranscriptions(
  runId: string,
): Promise<void> {
  await db
    .update(Retranscription)
    .set({
      status: 'failed',
      reason: STOPPED,
      finishedAt: new Date(),
    })
    .where(
      and(
        ne(Retranscription.runId, runId),
        eq(Retranscription.status, 'running'),
      ),
    );
}

export type PreparedRetranscription =
  | { ok: false; reason: string }
  | {
      ok: true;
      s3UploadKey: string;
      storageLocation: string;
      /** The language an editor set; null to detect it. */
      language: string | null;
    };

/** Look the upload up again, now that its turn has come. */
export async function prepareRetranscription(
  run: RunRow,
  mode: RetranscribeMode,
): Promise<PreparedRetranscription> {
  const { uploadRecordId } = run;
  const [row] = await db
    .select({
      s3UploadKey: UploadRecord.finalizedUploadKey,
      storageLocation: UploadRecord.storageLocation,
      languageOverride: UploadRecord.languageOverride,
      deletedAt: UploadRecord.deletedAt,
      storageMoveId: UploadRecord.storageMoveId,
      isOfCurrentFile,
      transcriptEngine: UploadRecord.transcriptEngine,
      alwaysWhisper: Channel.alwaysWhisper,
    })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadRecord.id, uploadRecordId));
  if (!row?.s3UploadKey || row.deletedAt) {
    return { ok: false, reason: 'the upload was deleted' };
  }
  if (row.storageMoveId) return { ok: false, reason: 'its files are moving' };
  if (await isUploadProcessing(uploadRecordId, row.s3UploadKey)) {
    return { ok: false, reason: 'it is being processed already' };
  }
  if (
    await isWorkflowRunning(makeRestoreTranscriptWorkflowId(uploadRecordId))
  ) {
    return { ok: false, reason: 'its old transcript is being restored' };
  }
  if (!row.isOfCurrentFile) {
    return {
      ok: false,
      reason: 'its file was replaced and has not been processed since',
    };
  }
  if (mode === 'touch-up') {
    const reason = await touchUpProblem(
      run,
      row.s3UploadKey,
      row.transcriptEngine,
    );
    if (reason) return { ok: false, reason };
  } else if (row.alwaysWhisper) {
    return { ok: false, reason: 'its channel always uses Whisper' };
  }
  // Its own words, put back in its paragraphs, would only undo the corrections
  // of touch-up-transcript.ts. Words an earlier run replaced can be done again.
  if (
    mode !== 'full' &&
    mode !== 'touch-up' &&
    row.transcriptEngine === COHERE_TRANSCRIBE_2 &&
    !(await hasReplacedWords(uploadRecordId))
  ) {
    return {
      ok: false,
      reason:
        'Transcribe 2 made its whole transcript already; only `full` can make it again',
    };
  }
  // Its batch was picked earlier, and it may have been processed since. What
  // the run does counts as later than that.
  await db
    .update(Retranscription)
    .set({ startedAt: new Date() })
    .where(isRow(run));
  await keepEarlierTranscriptionRun(uploadRecordId);
  return {
    ok: true,
    s3UploadKey: row.s3UploadKey,
    storageLocation: row.storageLocation,
    language: row.languageOverride?.toLowerCase() || null,
  };
}

async function isDryRun(run: RunRow): Promise<boolean> {
  const [row] = await db
    .select({ dryRun: Retranscription.dryRun })
    .from(Retranscription)
    .where(isRow(run));
  return row?.dryRun ?? false;
}

/** Why a stored Whisper transcript can't be touched up, or null. */
async function touchUpProblem(
  run: RunRow,
  s3UploadKey: string,
  engine: string | null,
): Promise<string | null> {
  const { uploadRecordId } = run;
  if (engine === COHERE_TRANSCRIBE_2) {
    return "Transcribe 2 made its transcript; this is for Whisper's";
  }
  const { public: bucket } = await uploadRecordLocation(uploadRecordId);
  const { json } = await readFiles(bucket, uploadRecordId);
  if (!json) return 'its transcript file is missing';
  const file = transcriptJsonSchema.parse(JSON.parse(json));
  if (file.engine === COHERE_TRANSCRIBE_2) {
    return 'a `full` run stopped halfway; restore the transcript or run `full` again';
  }
  if (file.touchedUp) {
    if (await isPublished(uploadRecordId)) {
      return 'it has been touched up already';
    }
    // Which leaves the files as they are.
    if (await isDryRun(run)) return null;
    // A run was terminated between publishing its files and storing them. With
    // the stored words in the files again, this one can do it over.
    const backup = await readOwnBackup(uploadRecordId, s3UploadKey);
    await writeTranscriptFiles(
      uploadRecordId,
      s3UploadKey,
      backup?.isStored ? backup.files : {},
    );
  }
  if (!getsTouchUp(file.engine ?? WHISPER, file.language)) {
    return `touching up isn't set up for its language (${file.language})`;
  }
  return null;
}

// More missing passages than this in one upload means the transcripts disagree
// about what was said, and listening to them all again would take as long as
// transcribing it.
const MAX_RESCUE_CLIPS = 120;

export type RescuedClips = { clips: RescueClip[]; heard: Word[][] };

export type RewordOutcome =
  /** Listen to these clips again, then call with what they heard. */
  | { status: 'listen'; clips: RescueClip[] }
  | { status: 'held_back'; reason: string }
  | { status: 'checked' | 'done'; stats: RewordStats };

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function readTranscript(tx: Transaction, uploadRecordId: string) {
  const paragraphs = await tx
    .select({
      id: TranscriptParagraph.id,
      order: TranscriptParagraph.order,
      start: TranscriptParagraph.start,
      end: TranscriptParagraph.end,
      speaker: TranscriptParagraph.speaker,
      speakerEmbedding: TranscriptParagraph.speakerEmbedding,
      text: TranscriptParagraph.text,
      words: TranscriptParagraph.words,
    })
    .from(TranscriptParagraph)
    .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
    .orderBy(asc(TranscriptParagraph.order));
  const inUpload = (column: typeof Annotation.paragraphId) =>
    inArray(
      column,
      tx
        .select({ id: TranscriptParagraph.id })
        .from(TranscriptParagraph)
        .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId)),
    );
  const annotations = await tx
    .select()
    .from(Annotation)
    .where(inUpload(Annotation.paragraphId));
  const translations = await tx
    .select()
    .from(TranscriptParagraphTranslation)
    .where(
      inArray(
        TranscriptParagraphTranslation.paragraphId,
        paragraphs.map((p) => p.id),
      ),
    );
  return { paragraphs, annotations, translations };
}

type Transcript = Awaited<ReturnType<typeof readTranscript>>;

/** The names people gave the upload's speakers. */
async function readSpeakerNames(
  tx: Transaction,
  uploadRecordId: string,
  { paragraphs }: Transcript,
) {
  const speakerLabels = await tx
    .select()
    .from(SpeakerParagraphLabel)
    .where(
      inArray(
        SpeakerParagraphLabel.paragraphId,
        paragraphs.map((p) => p.id),
      ),
    );
  const speakerAttributions = await tx
    .select()
    .from(SpeakerAttribution)
    .where(eq(SpeakerAttribution.uploadRecordId, uploadRecordId));
  return { speakerLabels, speakerAttributions };
}

type SpeakerNames = Awaited<ReturnType<typeof readSpeakerNames>>;

/**
 * Give every paragraph its place. `order` is unique per upload and checked row
 * by row, so rows step aside to negative numbers first.
 */
async function writeParagraphs(
  tx: Transaction,
  uploadRecordId: string,
  before: Transcript['paragraphs'],
  after: ReadonlyArray<RewordParagraph & { text?: string }>,
): Promise<void> {
  const keep = after.flatMap((p) => p.id ?? []);
  await tx
    .delete(TranscriptParagraph)
    .where(
      and(
        eq(TranscriptParagraph.uploadRecordId, uploadRecordId),
        keep.length > 0 ? notInArray(TranscriptParagraph.id, keep) : undefined,
      ),
    );
  await tx
    .update(TranscriptParagraph)
    .set({ order: sql`-1 - ${TranscriptParagraph.order}` })
    .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId));

  const old = new Map(before.map((p) => [p.id, p]));
  for (const [order, paragraph] of after.entries()) {
    const { id, text = wordsText(paragraph.words), ...rest } = paragraph;
    const values = { ...rest, text, order };
    const existing = id ? old.get(id) : undefined;
    if (!existing) {
      await tx
        .insert(TranscriptParagraph)
        .values({ ...values, ...(id ? { id } : {}), uploadRecordId });
    } else {
      await tx
        .update(TranscriptParagraph)
        .set({
          ...values,
          // Embedded again after this, when its text is different.
          ...(existing.text === text ? {} : { embedding: null }),
        })
        .where(eq(TranscriptParagraph.id, existing.id));
    }
  }
}

const backupKey = (s3UploadKey: string) =>
  `${s3UploadKey}.whisper-transcript.json.gz`;

/** The backup, and whether its paragraphs are the ones stored now. */
async function readOwnBackup(uploadRecordId: string, s3UploadKey: string) {
  const { ingest } = await uploadRecordLocation(uploadRecordId);
  const backup = await readBackup(ingest, s3UploadKey);
  if (!backup) return null;
  const stored = await db.transaction((tx) =>
    readTranscript(tx, uploadRecordId),
  );
  return {
    files: backup.files,
    isStored: hasSameWords(backup.paragraphs, stored.paragraphs),
  };
}

/** What `backUp` saved of the paragraphs and files, if it has. */
async function readBackup(
  ingest: Awaited<ReturnType<typeof uploadRecordLocation>>['ingest'],
  s3UploadKey: string,
) {
  const key = backupKey(s3UploadKey);
  if (!(await ingest.headObjectIfExists(key))) return null;
  return (await readGzipJson(ingest, key)) as Pick<Transcript, 'paragraphs'> & {
    files: Partial<TranscriptFiles>;
  };
}

/**
 * Keep the transcript being replaced, with its annotations, summary and
 * speaker names, beside the source, for restoreTranscript. Only Whisper's: a
 * later run doesn't overwrite it with an already replaced one. Returns whether there's a backup,
 * which there isn't for an upload that Whisper never did.
 */
async function backUp(
  tx: Transaction,
  uploadRecordId: string,
  transcript: Transcript,
): Promise<boolean> {
  const [upload] = await tx
    .select({
      s3UploadKey: UploadRecord.finalizedUploadKey,
      transcriptEngine: UploadRecord.transcriptEngine,
      transcriptLanguage: UploadRecord.transcriptLanguage,
      summary: UploadRecord.summary,
      searchSummary: UploadRecord.searchSummary,
      sections: UploadRecord.sections,
      summarizedAt: UploadRecord.summarizedAt,
      // `full` replaces these; the annotation backfill goes by them.
      transcribingStartedAt: UploadRecord.transcribingStartedAt,
      transcribingFinishedAt: UploadRecord.transcribingFinishedAt,
      annotationsBackfilledAt: UploadRecord.annotationsBackfilledAt,
    })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId));
  invariant(upload?.s3UploadKey, `Upload record ${uploadRecordId} not found`);
  const { s3UploadKey, transcriptEngine, ...fields } = upload;
  const { ingest, public: bucket } = await uploadRecordLocation(uploadRecordId);
  if (transcriptEngine === COHERE_TRANSCRIBE_2) {
    return Boolean(await ingest.headObjectIfExists(backupKey(s3UploadKey)));
  }
  const earlier = await readBackup(ingest, s3UploadKey);
  const [byRun] = await tx
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(and(eq(UploadRecord.id, uploadRecordId), isWhisperByRun()));
  if (earlier && byRun) return true;
  let files = await readFiles(bucket, uploadRecordId);
  const published: { engine?: string } | null = files.json
    ? JSON.parse(files.json)
    : null;
  if (published?.engine === COHERE_TRANSCRIBE_2) {
    // A `full` run stopped after publishing its files and before storing their
    // paragraphs. It backed the upload up first.
    if (earlier) return true;
    files = {};
  } else if (
    earlier?.files.json &&
    hasSameWords(earlier.paragraphs, transcript.paragraphs)
  ) {
    // A run that stopped halfway may have changed some of the files since.
    files = earlier.files;
  }
  await ingest.putFile({
    key: backupKey(s3UploadKey),
    contentType: 'application/gzip',
    body: await compress(
      JSON.stringify({
        upload: fields,
        ...transcript,
        ...(await readSpeakerNames(tx, uploadRecordId, transcript)),
        files,
      }),
    ),
  });
  return true;
}

/**
 * Why an upload can't be written to any more, or null. Hours can pass between
 * preparing it and having its words, and its file may be replaced meanwhile.
 */
async function changedSince(
  tx: Transaction,
  uploadRecordId: string,
  s3UploadKey: string,
): Promise<string | null> {
  const [upload] = await tx
    .select({
      deletedAt: UploadRecord.deletedAt,
      storageMoveId: UploadRecord.storageMoveId,
      s3UploadKey: UploadRecord.finalizedUploadKey,
    })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId));
  if (!upload || upload.deletedAt) return 'the upload was deleted';
  if (upload.storageMoveId) return 'its files are moving';
  if (upload.s3UploadKey !== s3UploadKey) return 'its file was replaced';
  if (await isUploadProcessing(uploadRecordId, s3UploadKey)) {
    return 'it is being processed already';
  }
  return null;
}

/**
 * Back the transcript up before the `full` mode deletes it. Returns why it must
 * not go on, or null.
 */
export async function backUpTranscript(
  row: RunRow,
  s3UploadKey: string,
  stats: Record<string, number>,
): Promise<string | null> {
  const { uploadRecordId } = row;
  return db.transaction(async (tx) => {
    await lockUploadAnnotations(tx, uploadRecordId);
    const changed = await changedSince(tx, uploadRecordId, s3UploadKey);
    if (changed) return changed;
    const transcript = await readTranscript(tx, uploadRecordId);
    const restorable = await backUp(tx, uploadRecordId, transcript);
    // A failed reprocess hides the transcript, and nothing after a touch-up
    // shows it. Not later than the run, which is how the page can tell that
    // it's still the one backed up.
    await showTranscript(
      uploadRecordId,
      s3UploadKey,
      tx,
      sql`(select ${Retranscription.startedAt} from ${Retranscription} where ${isRow(row)})`,
    );
    const [shown] = await tx
      .select({ finishedAt: UploadRecord.transcribingFinishedAt })
      .from(UploadRecord)
      .where(eq(UploadRecord.id, uploadRecordId));
    await tx
      .update(Retranscription)
      .set({
        stats: {
          ...stats,
          restorable,
          // For `finishTimeBefore`.
          paragraphId: transcript.paragraphs[0]?.id,
          finishedAt: shown?.finishedAt?.toISOString(),
        },
      })
      .where(isRow(row));
    return null;
  });
}

type Bucket = Awaited<ReturnType<typeof uploadRecordLocation>>['public'];

/**
 * The published files as they are. Whisper's can't be made again from the
 * paragraphs: they have punctuation that isn't in the word lists, and a rebuild
 * from files that differ replaces every paragraph.
 */
async function readFiles(
  bucket: Bucket,
  uploadRecordId: string,
): Promise<Partial<TranscriptFiles>> {
  const files: Partial<TranscriptFiles> = {};
  for (const kind of TRANSCRIPT_FILE_KINDS) {
    const key = `${uploadRecordId}/transcript.${kind}`;
    if (!(await bucket.headObjectIfExists(key))) continue;
    const res = await bucket.getObject(key);
    files[kind] = await res.Body?.transformToString('utf-8');
  }
  return files;
}

async function readGzipJson(
  bucket: Awaited<ReturnType<typeof uploadRecordLocation>>['ingest'],
  key: string,
): Promise<unknown> {
  const res = await bucket.getObject(key);
  const body = await res.Body?.transformToByteArray();
  invariant(body, `No object with key ${key} found`);
  return JSON.parse((await decompress(body)).toString('utf-8'));
}

/** How many words the stored transcript has. */
export async function countTranscriptWords(
  uploadRecordId: string,
): Promise<number> {
  const [row] = await db
    .select({
      words:
        sql<number>`coalesce(sum(jsonb_array_length(${TranscriptParagraph.words})), 0)`.mapWith(
          Number,
        ),
    })
    .from(TranscriptParagraph)
    .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId));
  return row?.words ?? 0;
}

/** The lengths of the two transcripts, for the page to show. */
export async function compareTranscripts(
  uploadRecordId: string,
  wordsKey: string,
): Promise<{ stats: Record<string, number> }> {
  const { ingest } = await uploadRecordLocation(uploadRecordId);
  const { words } = (await readGzipJson(ingest, wordsKey)) as {
    words: Word[];
  };
  return {
    stats: {
      oldWords: await countTranscriptWords(uploadRecordId),
      newWords: words.length,
    },
  };
}

/**
 * Put Transcribe 2's words into the upload's paragraphs and move its
 * annotations with them, or say why not. `reconcile` changes nothing unless
 * every annotation keeps its place; `whole-sermon` drops the ones that can't,
 * because all of them are about to be made again.
 *
 * The stats are saved with the change, so a retry after a lost reply reports it
 * instead of starting over. The row stays `running` until the workflow has
 * brought everything made from the transcript in line.
 */
export async function rewordTranscript(
  row: RunRow,
  {
    s3UploadKey,
    wordsKey,
    language,
    mode,
    dryRun,
    rescued,
  }: {
    /** The source file the words are from. */
    s3UploadKey: string;
    wordsKey: string;
    language: string;
    mode: Exclude<RetranscribeMode, 'full'>;
    dryRun: boolean;
    rescued?: RescuedClips;
  },
): Promise<RewordOutcome> {
  const { uploadRecordId } = row;
  const { ingest } = await uploadRecordLocation(uploadRecordId);
  const record = (await readGzipJson(ingest, wordsKey)) as { words: Word[] };

  return retrySerializable(() =>
    db.transaction(async (tx): Promise<RewordOutcome> => {
      await lockUploadAnnotations(tx, uploadRecordId);
      const status = dryRun ? 'checked' : 'done';
      const [saved] = await tx
        .select({ stats: Retranscription.stats })
        .from(Retranscription)
        .where(isRow(row));
      if (saved?.stats) return { status, stats: saved.stats as RewordStats };
      const changed = await changedSince(tx, uploadRecordId, s3UploadKey);
      if (changed) return { status: 'held_back', reason: changed };

      const transcript = await readTranscript(tx, uploadRecordId);
      const { paragraphs, annotations } = transcript;
      const run = (words: readonly Word[]) =>
        reword(paragraphs, annotations, words);
      let result: ReturnType<typeof reword>;
      try {
        result = run(record.words);
        const missing = [...result.lost, ...result.dropped];
        if (missing.length > 0) {
          if (!rescued) {
            const clips = rescueClips(record.words, missing);
            if (clips.length <= MAX_RESCUE_CLIPS) {
              return { status: 'listen', clips };
            }
            throw new RewordError(
              `${clips.length} passages are missing from the new transcript`,
            );
          }
          result = run(
            spliceClips(record.words, rescued.clips, rescued.heard, missing),
          );
        }
      } catch (err) {
        if (!(err instanceof RewordError)) throw err;
        return { status: 'held_back', reason: err.message };
      }
      if (mode === 'reconcile' && result.lost.length > 0) {
        const examples = result.lost
          .slice(0, 3)
          .map((l) => `“${l.words.join(' ')}” (${Math.round(l.start)}s)`);
        return {
          status: 'held_back',
          reason: `${result.lost.length} of ${annotations.length} annotations have no place in the new transcript: ${examples.join(', ')}`,
        };
      }

      const stats: RewordStats & { restorable?: boolean } = result.stats;
      if (!dryRun) {
        stats.restorable = await backUp(tx, uploadRecordId, transcript);
        await writeRewordedTranscript(tx, uploadRecordId, transcript, result);
        await tx
          .update(UploadRecord)
          .set({
            transcriptEngine: COHERE_TRANSCRIBE_2,
            transcriptLanguage: language,
            // Annotated again next, and by the backfill if that fails.
            ...(mode === 'whole-sermon' && {
              annotationsBackfilledAt: null,
              transcriptPipelineVersion: 1,
            }),
          })
          .where(eq(UploadRecord.id, uploadRecordId));
        // Not later than the run: `hasReplacedWords` has to see that its words
        // came after the paragraphs.
        await showTranscript(
          uploadRecordId,
          s3UploadKey,
          tx,
          sql`(select ${Retranscription.startedAt} from ${Retranscription} where ${isRow(row)})`,
        );
        // It quotes and timestamps the old words.
        await invalidateStudyGuide(tx, uploadRecordId);
      }
      await tx.update(Retranscription).set({ stats }).where(isRow(row));
      moduleLogger.info(
        `${dryRun ? 'Checked' : 'Replaced'} the transcript of ${uploadRecordId} (${mode}): ${JSON.stringify(stats)}`,
      );
      return { status, stats };
    }),
  );
}

async function writeRewordedTranscript(
  tx: Transaction,
  uploadRecordId: string,
  { paragraphs, annotations, translations }: Transcript,
  result: ReturnType<typeof reword>,
): Promise<void> {
  const moved = new Map(result.annotations.map((a) => [a.id, a]));
  const gone = annotations.filter((a) => !moved.has(a.id)).map((a) => a.id);
  if (gone.length > 0) {
    await tx.delete(Annotation).where(inArray(Annotation.id, gone));
  }
  // The ends of paragraphs that were cut in two, with the label someone gave
  // the whole, at places past the last until they get their own.
  const next = Math.max(...paragraphs.map((p) => p.order)) + 1;
  const ends = result.parts.flatMap(({ id, of }, i) => {
    const whole = paragraphs.find((p) => p.id === of);
    return whole ? [{ ...whole, id, text: '', order: next + i }] : [];
  });
  if (ends.length > 0) {
    await tx
      .insert(TranscriptParagraph)
      .values(ends.map((end) => ({ ...end, uploadRecordId })));
    const labels = await tx
      .select()
      .from(SpeakerParagraphLabel)
      .where(
        inArray(
          SpeakerParagraphLabel.paragraphId,
          result.parts.map((p) => p.of),
        ),
      );
    const copies = result.parts.flatMap(({ id, of }) =>
      labels
        .filter((l) => l.paragraphId === of)
        .map(({ id: _, ...l }) => ({ ...l, paragraphId: id })),
    );
    if (copies.length > 0) {
      await tx.insert(SpeakerParagraphLabel).values(copies);
    }
  }
  // Before the paragraphs: deleting one deletes the annotations still on it.
  // Keeps `updatedAt`, which says when the model last wrote the annotation.
  for (const before of annotations) {
    const after = moved.get(before.id);
    if (
      after &&
      (after.paragraphId !== before.paragraphId ||
        after.startWord !== before.startWord ||
        after.endWord !== before.endWord)
    ) {
      await tx
        .update(Annotation)
        .set({
          paragraphId: after.paragraphId,
          startWord: after.startWord,
          endWord: after.endWord,
        })
        .where(eq(Annotation.id, before.id));
    }
  }
  // A translation refers to its annotations' ranges in the original words. The
  // heading of a paragraph that's gone moves to another's, with its title.
  const translated = translations.flatMap((from) =>
    from.annotations.map((annotation) => ({ from, annotation })),
  );
  for (const translation of translations) {
    await tx
      .update(TranscriptParagraphTranslation)
      .set({
        annotations: translated.flatMap(({ from, annotation: a }) => {
          const after = moved.get(a.annotationId);
          return after?.paragraphId === translation.paragraphId &&
            from.language === translation.language
            ? [
                {
                  ...a,
                  sourceStartWord: after.startWord,
                  sourceEndWord: after.endWord,
                },
              ]
            : [];
        }),
      })
      .where(eq(TranscriptParagraphTranslation.id, translation.id));
  }
  await writeParagraphs(
    tx,
    uploadRecordId,
    [...paragraphs, ...ends],
    result.paragraphs,
  );
}

/** The paragraphs with their ORIGINAL annotations as marks on the words. */
function withOriginals(
  paragraphs: Transcript['paragraphs'],
  annotations: Transcript['annotations'],
) {
  const marks = new Map<string, OriginalMark>();
  for (const a of annotations) {
    if (a.kind !== 'ORIGINAL' || a.startWord === null || a.endWord === null) {
      continue;
    }
    marks.set(`${a.paragraphId} ${a.startWord}`, {
      ...originalSchema.parse(a.metadata),
      length: a.endWord - a.startWord,
    });
  }
  return paragraphs.map((p) => ({
    ...p,
    words: p.words.map((word, i): MarkedWord => {
      const original = marks.get(`${p.id} ${i}`);
      return original ? { ...word, original } : word;
    }),
  }));
}

/**
 * Bring transcript.{json,vtt,txt} in line with the stored paragraphs, from
 * `originals` where there are any. Returns whether the upload is still there
 * with the same file; nothing is written otherwise.
 */
export async function writeTranscriptFiles(
  uploadRecordId: string,
  s3UploadKey: string,
  originals: Partial<TranscriptFiles> = {},
  { touchedUp }: { touchedUp?: boolean } = {},
): Promise<boolean> {
  const [upload] = await db
    .select({
      language: UploadRecord.transcriptLanguage,
      engine: UploadRecord.transcriptEngine,
      deletedAt: UploadRecord.deletedAt,
      s3UploadKey: UploadRecord.finalizedUploadKey,
    })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId));
  // Deleting removes the files; don't put them back.
  if (!upload || upload.deletedAt) return false;
  // The paragraphs are the old file's, and the new one's files may be there.
  if (upload.s3UploadKey !== s3UploadKey) return false;
  const { paragraphs, annotations } = await db.transaction((tx) =>
    readTranscript(tx, uploadRecordId),
  );
  const files = transcriptFiles(withOriginals(paragraphs, annotations), {
    language: upload.language ?? 'en',
    engine: upload.engine ?? WHISPER,
    ...(touchedUp && { touchedUp }),
  });
  const { public: bucket } = await uploadRecordLocation(uploadRecordId);
  await writeTranscriptFilesTo(bucket, uploadRecordId, {
    ...files,
    ...originals,
  });
  return true;
}

/**
 * Put back the Whisper transcript a retranscription replaced, with the
 * annotations, summary and speaker names it had. Names given since stay,
 * except over a Transcribe 2 transcript with speakers of its own, whom they may
 * belong to. Returns the source file's key, for
 * publishStoredTranscript.
 */
export async function restoreTranscript(
  uploadRecordId: string,
): Promise<string> {
  const { ingest } = await uploadRecordLocation(uploadRecordId);
  const [upload] = await db
    .select({
      s3UploadKey: UploadRecord.finalizedUploadKey,
      engine: UploadRecord.transcriptEngine,
      deletedAt: UploadRecord.deletedAt,
      storageMoveId: UploadRecord.storageMoveId,
    })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId));
  invariant(upload?.s3UploadKey, `Upload record ${uploadRecordId} not found`);
  if (upload.deletedAt || upload.storageMoveId) {
    throw ApplicationFailure.nonRetryable(
      `Upload ${uploadRecordId} ${upload.deletedAt ? 'was deleted' : "'s files are moving; try again later"}`,
    );
  }
  const running = await db.$count(
    Retranscription,
    and(
      eq(Retranscription.uploadRecordId, uploadRecordId),
      eq(Retranscription.status, 'running'),
    ),
  );
  if (running > 0) {
    throw ApplicationFailure.nonRetryable(
      `Upload ${uploadRecordId} is being retranscribed right now`,
    );
  }
  if (await isUploadProcessing(uploadRecordId, upload.s3UploadKey)) {
    throw ApplicationFailure.nonRetryable(
      `Upload ${uploadRecordId} is being processed right now`,
    );
  }
  const key = backupKey(upload.s3UploadKey);
  if (!(await ingest.headObjectIfExists(key))) {
    throw ApplicationFailure.nonRetryable(
      `Upload ${uploadRecordId} has no Whisper transcript to restore`,
    );
  }
  const backup = (await readGzipJson(ingest, key)) as Transcript &
    SpeakerNames & {
      upload: Pick<
        typeof UploadRecord.$inferSelect,
        'transcriptLanguage' | 'summary' | 'searchSummary' | 'sections'
      > &
        Record<
          | 'summarizedAt'
          | 'transcribingStartedAt'
          | 'transcribingFinishedAt'
          | 'annotationsBackfilledAt',
          string | null
        >;
    };
  const labels = new Map(
    backup.speakerLabels.map((l) => [l.paragraphId, l.label]),
  );
  const date = (value: string | null) => (value ? new Date(value) : null);
  const dated = <T extends { createdAt: unknown; updatedAt: unknown }>(
    rows: T[],
  ) =>
    rows.map((r) => ({
      ...r,
      createdAt: new Date(r.createdAt as string),
      updatedAt: new Date(r.updatedAt as string),
    }));

  await db.transaction(async (tx) => {
    await lockUploadAnnotations(tx, uploadRecordId);
    const current = await readTranscript(tx, uploadRecordId);
    const ids = current.paragraphs.map((p) => p.id);
    // Touching up makes new paragraphs too, but keeps the speakers.
    const isRemade = !backup.paragraphs.some((p) => ids.includes(p.id));
    const replaceNames =
      upload.engine === COHERE_TRANSCRIBE_2 &&
      isRemade &&
      !hasSameSpeakers(
        current.paragraphs,
        backup.paragraphs.map((p) => ({
          ...p,
          label: labels.get(p.id) ?? null,
        })),
      );
    // Labels put on the new paragraphs, which are deleted with them.
    const since =
      isRemade && !replaceNames
        ? labelsFor(
            backup.paragraphs.map((p) => ({
              ...p,
              speaker: labels.get(p.id) ?? p.speaker,
            })),
            current.paragraphs,
            await readSpeakerNames(tx, uploadRecordId, current),
          )
        : [];
    if (ids.length > 0) {
      await tx.delete(Annotation).where(inArray(Annotation.paragraphId, ids));
      await tx
        .delete(TranscriptParagraphTranslation)
        .where(inArray(TranscriptParagraphTranslation.paragraphId, ids));
    }
    await writeParagraphs(
      tx,
      uploadRecordId,
      current.paragraphs,
      backup.paragraphs.map(({ order: _, ...p }) => p),
    );
    if (backup.annotations.length > 0) {
      await tx.insert(Annotation).values(dated(backup.annotations));
    }
    if (backup.translations.length > 0) {
      await tx
        .insert(TranscriptParagraphTranslation)
        .values(dated(backup.translations));
    }
    await restoreSpeakerNames(tx, uploadRecordId, {
      // The first one for a paragraph is used.
      speakerLabels: [...since, ...dated(backup.speakerLabels)],
      speakerAttributions: dated(backup.speakerAttributions),
      replaceNames,
    });
    // Also keeps later runs from replacing it again (`eligible`).
    await tx
      .update(Retranscription)
      .set({ status: 'restored' })
      .where(
        and(
          eq(Retranscription.uploadRecordId, uploadRecordId),
          eq(Retranscription.dryRun, false),
          inArray(Retranscription.status, ['done', 'failed']),
        ),
      );
    await tx
      .update(UploadRecord)
      .set({
        ...backup.upload,
        summarizedAt: date(backup.upload.summarizedAt),
        transcribingStartedAt: date(backup.upload.transcribingStartedAt),
        transcribingFinishedAt: date(backup.upload.transcribingFinishedAt),
        annotationsBackfilledAt: date(backup.upload.annotationsBackfilledAt),
        // Made from the replaced text; the workflow embeds it again.
        summaryEmbedding: null,
        searchSummaryEmbedding: null,
        transcriptEngine: WHISPER,
      })
      .where(eq(UploadRecord.id, uploadRecordId));
    await invalidateStudyGuide(tx, uploadRecordId);
  });
  return upload.s3UploadKey;
}

/** The labels of `current` paragraphs, for the `restored` ones they go to. */
function labelsFor(
  restored: Transcript['paragraphs'],
  current: Transcript['paragraphs'],
  { speakerLabels }: SpeakerNames,
): SpeakerNames['speakerLabels'] {
  const byParagraph = new Map(speakerLabels.map((l) => [l.paragraphId, l]));
  const old = current.map((p) => {
    const label = byParagraph.get(p.id) ?? null;
    return { ...p, labelSpeaker: label?.label, label };
  });
  return [...carryParagraphLabels(old, restored)].flatMap(([index, label]) => {
    const paragraphId = restored[index]?.id;
    return paragraphId ? [{ ...label, id: randomUUID(), paragraphId }] : [];
  });
}

async function restoreSpeakerNames(
  tx: Transaction,
  uploadRecordId: string,
  {
    speakerLabels,
    speakerAttributions,
    replaceNames,
  }: SpeakerNames & { replaceNames: boolean },
): Promise<void> {
  if (replaceNames) await forgetSpeakers(tx, uploadRecordId);
  // The speakers and the people who named them may have been deleted since.
  const speakers = new Set(
    (
      await tx
        .select({ id: Speaker.id })
        .from(Speaker)
        .where(
          inArray(
            Speaker.id,
            speakerAttributions.map((a) => a.speakerId),
          ),
        )
    ).map((s) => s.id),
  );
  const users = new Set(
    (
      await tx
        .select({ id: AppUser.id })
        .from(AppUser)
        .where(
          inArray(
            AppUser.id,
            [...speakerLabels, ...speakerAttributions].flatMap(
              (r) => r.createdById ?? [],
            ),
          ),
        )
    ).map((u) => u.id),
  );
  const by = <T extends { createdById: string | null }>(row: T) => ({
    ...row,
    createdById:
      row.createdById && users.has(row.createdById) ? row.createdById : null,
  });
  if (speakerLabels.length > 0) {
    await tx
      .insert(SpeakerParagraphLabel)
      .values(speakerLabels.map(by))
      .onConflictDoNothing();
  }
  const attributions = speakerAttributions.filter((a) =>
    speakers.has(a.speakerId),
  );
  if (attributions.length > 0) {
    await tx
      .insert(SpeakerAttribution)
      .values(attributions.map(by))
      .onConflictDoNothing();
  }
}
