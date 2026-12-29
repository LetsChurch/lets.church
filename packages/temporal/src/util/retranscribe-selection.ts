import {
  Channel,
  db,
  Retranscription,
  TranscriptParagraph,
  UploadRecord,
} from '@letschurch/db';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  not,
  notExists,
  or,
  sql,
  ne,
} from 'drizzle-orm';

import {
  type RetranscribeMode,
  COHERE_TRANSCRIBE_2,
  WHISPER,
} from './transcript-engine';

// Which uploads a retranscription run picks, and in what order. Apart from the
// activities so the admin page can say what a run would touch before it starts.

/** Why a run closed an upload it had picked and may never have started. */
export const CANCELLED = 'cancelled';
export const STOPPED = 'the run was stopped';

export type RetranscribeScope =
  | { kind: 'all' }
  | { kind: 'channel'; channelId: string }
  /** Named uploads, whatever their language and current engine. */
  | { kind: 'uploads'; uploadRecordIds: string[] };

export type RetranscribeSelection = {
  runId: string;
  mode: RetranscribeMode;
  dryRun: boolean;
  scope: RetranscribeScope;
  /** ISO 639-1 codes to include, by the language on record. */
  languages: string[];
};

const effectiveLanguage = sql<
  string | null
>`lower(coalesce(${UploadRecord.languageOverride}, ${UploadRecord.transcriptLanguage}))`;

/**
 * Whether the transcript and the HLS audio are of the upload's current file.
 * They stay the old file's while a replacement is processed, and if that fails.
 * A failed reprocess of the same file clears the transcribing times, but the
 * summary still says when there was a transcript.
 */
export const isOfCurrentFile = sql<boolean>`(${UploadRecord.uploadFinalizedAt} is null or (
  ${UploadRecord.transcodingFinishedAt} >= ${UploadRecord.uploadFinalizedAt}
  and greatest(${UploadRecord.transcribingFinishedAt}, ${UploadRecord.summarizedAt}) >= ${UploadRecord.uploadFinalizedAt}
)) is true`;

/**
 * Whether a `reconcile` or `whole-sermon` run has put new words in the upload's
 * paragraphs since they were made. True while the rest of that run is still to
 * come, or if it failed: the stats are stored with the words.
 */
export async function hasReplacedWords(
  uploadRecordId: string,
): Promise<boolean> {
  const runs = await db
    .select({ id: Retranscription.id })
    .from(Retranscription)
    .innerJoin(
      UploadRecord,
      eq(UploadRecord.id, Retranscription.uploadRecordId),
    )
    .where(
      and(
        eq(UploadRecord.id, uploadRecordId),
        eq(UploadRecord.transcriptEngine, COHERE_TRANSCRIBE_2),
        eq(Retranscription.dryRun, false),
        inArray(Retranscription.mode, ['reconcile', 'whole-sermon']),
        inArray(Retranscription.status, ['running', 'done', 'failed']),
        isNotNull(Retranscription.stats),
        or(
          isNull(UploadRecord.transcribingFinishedAt),
          gte(Retranscription.startedAt, UploadRecord.transcribingFinishedAt),
        ),
      ),
    )
    .limit(1);
  return runs.length > 0;
}

/**
 * Whether a run made the stored Whisper transcript, or corrected it: it isn't
 * the one from before the runs. A run notes the paragraphs it stores, so one
 * that failed afterwards counts, and a transcript made since doesn't.
 */
export const isWhisperByRun = () =>
  or(
    exists(
      db
        .select({ one: sql`1` })
        .from(Retranscription)
        .innerJoin(
          TranscriptParagraph,
          sql`${TranscriptParagraph.id} = (${Retranscription.stats}->>'newParagraphId')::uuid`,
        )
        .where(
          and(
            eq(Retranscription.uploadRecordId, UploadRecord.id),
            // Restoring can bring back the paragraph that it noted.
            ne(Retranscription.status, 'restored'),
          ),
        ),
    ),
    // The runs from before they noted it: only `full` ones.
    exists(
      db
        .select({ one: sql`1` })
        .from(Retranscription)
        .where(
          and(
            eq(Retranscription.uploadRecordId, UploadRecord.id),
            sql`${Retranscription.stats}->>'newParagraphId' is null`,
            eq(Retranscription.mode, 'full'),
            eq(UploadRecord.transcriptEngine, WHISPER),
            or(
              eq(Retranscription.status, 'done'),
              and(
                eq(Retranscription.status, 'failed'),
                sql`${Retranscription.reason} like 'The transcript was replaced, but%'`,
              ),
            ),
            // Nothing has transcribed it since.
            or(
              isNull(UploadRecord.uploadFinalizedAt),
              gte(Retranscription.startedAt, UploadRecord.uploadFinalizedAt),
            ),
            or(
              isNull(UploadRecord.transcribingFinishedAt),
              gte(
                Retranscription.finishedAt,
                UploadRecord.transcribingFinishedAt,
              ),
            ),
          ),
        ),
    ),
  );

/** Not touched up by an earlier run. */
const needsTouchUp = () =>
  // One transcribed again since was touched up then, unless that failed.
  notExists(
    db
      .select({ one: sql`1` })
      .from(Retranscription)
      .where(
        and(
          eq(Retranscription.uploadRecordId, UploadRecord.id),
          eq(Retranscription.mode, 'touch-up'),
          eq(Retranscription.status, 'done'),
          or(
            isNull(UploadRecord.transcribingFinishedAt),
            gte(Retranscription.startedAt, UploadRecord.transcribingFinishedAt),
          ),
        ),
      ),
  );

/**
 * Whether a `full` run had Whisper make the stored transcript of the current
 * file, because Transcribe 2 couldn't. Only true of an upload whose engine is
 * Whisper: every other `full` run that's done leaves Transcribe 2's.
 */
export const fellBackToWhisper = () =>
  exists(
    db
      .select({ one: sql`1` })
      .from(Retranscription)
      .where(
        and(
          eq(Retranscription.uploadRecordId, UploadRecord.id),
          eq(Retranscription.mode, 'full'),
          eq(Retranscription.status, 'done'),
          eq(UploadRecord.transcriptEngine, WHISPER),
          or(
            isNull(UploadRecord.uploadFinalizedAt),
            gte(Retranscription.startedAt, UploadRecord.uploadFinalizedAt),
          ),
        ),
      ),
  );

/** Uploads the run can still pick: transcribed, and not on Transcribe 2. */
export function eligible({
  runId,
  mode,
  scope,
  languages,
}: Pick<RetranscribeSelection, 'mode' | 'scope' | 'languages'> & {
  /** Leave out what this run has already picked. */
  runId?: string;
}) {
  return and(
    isNull(UploadRecord.deletedAt),
    isNull(UploadRecord.storageMoveId),
    isNotNull(UploadRecord.finalizedUploadKey),
    // Touching up leaves the words to Whisper.
    mode === 'touch-up' ? undefined : eq(Channel.alwaysWhisper, false),
    isNull(Channel.deletedAt),
    scope.kind === 'uploads'
      ? inArray(UploadRecord.id, scope.uploadRecordIds)
      : and(
          scope.kind === 'channel'
            ? eq(UploadRecord.channelId, scope.channelId)
            : undefined,
          isOfCurrentFile,
          sql`${UploadRecord.transcriptEngine} is distinct from ${COHERE_TRANSCRIBE_2}`,
          mode === 'touch-up' ? needsTouchUp() : undefined,
          or(
            inArray(effectiveLanguage, languages),
            and(
              isNull(UploadRecord.languageOverride),
              isNull(UploadRecord.transcriptLanguage),
            ),
          ),
          // It would only fall back again.
          mode === 'touch-up' ? undefined : not(fellBackToWhisper()),
          // Someone preferred Whisper's for this file.
          notExists(
            db
              .select({ one: sql`1` })
              .from(Retranscription)
              .where(
                and(
                  eq(Retranscription.uploadRecordId, UploadRecord.id),
                  eq(Retranscription.status, 'restored'),
                  or(
                    isNull(UploadRecord.uploadFinalizedAt),
                    gte(
                      Retranscription.startedAt,
                      UploadRecord.uploadFinalizedAt,
                    ),
                  ),
                ),
              ),
          ),
        ),
    exists(
      db
        .select({ one: sql`1` })
        .from(TranscriptParagraph)
        .where(eq(TranscriptParagraph.uploadRecordId, UploadRecord.id)),
    ),
    runId === undefined
      ? undefined
      : notExists(
          db
            .select({ one: sql`1` })
            .from(Retranscription)
            .where(
              and(
                eq(Retranscription.runId, runId),
                eq(Retranscription.uploadRecordId, UploadRecord.id),
              ),
            ),
        ),
  );
}

/**
 * The most popular first, but after all others the ones an earlier run already
 * tried and couldn't do. Runs with a limit would otherwise pick those same ones
 * forever.
 */
export const pickOrder = () => [
  asc(
    exists(
      db
        .select({ one: sql`1` })
        .from(Retranscription)
        .where(
          and(
            eq(Retranscription.uploadRecordId, UploadRecord.id),
            eq(Retranscription.dryRun, false),
            inArray(Retranscription.status, ['held_back', 'failed']),
            // Claimed, and perhaps never started.
            sql`coalesce(${Retranscription.reason}, '') not in (${CANCELLED}, ${STOPPED})`,
          ),
        ),
    ),
  ),
  desc(UploadRecord.score),
  asc(UploadRecord.id),
];
