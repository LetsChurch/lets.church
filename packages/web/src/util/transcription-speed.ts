import { db, TranscriptionRun, UploadRecord } from '@letschurch/db';
import {
  COHERE_TRANSCRIBE_2,
  WHISPER,
} from '@letschurch/temporal/util/transcript-engine';
import { desc, sql } from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * How fast the speech models are, from the recorded runs. Two measures:
 *
 * - `words`: getting the words and their timings. Whisper needs an alignment
 *   pass for the timings; Transcribe 2 doesn't. The fair comparison of models.
 * - `job`: the whole activity, download and speaker detection included. All
 *   that's known of runs from before this was recorded. New words for old
 *   paragraphs keep the old speakers, so those jobs have less to do.
 */

// Either alias of the table.
type Run = Record<'id' | 'recognizeSeconds' | 'alignSeconds', AnyPgColumn>;

const wordsSeconds = (run: Run) =>
  sql<
    number | null
  >`${run.recognizeSeconds} + coalesce(${run.alignSeconds}, 0)`.mapWith(Number);

/** Seconds of audio per second of work, over the runs that have both. */
const speed = (audio: unknown, seconds: unknown) =>
  sql<number | null>`
    sum(${audio}) filter (where ${seconds} > 0)
      / nullif(sum(${seconds}) filter (where ${audio} > 0), 0)`.mapWith(Number);

export async function getEngineSpeeds() {
  const run = TranscriptionRun;
  return db
    .select({
      engine: run.engine,
      model: run.model,
      kind: run.kind,
      gpu: run.gpu,
      runs: sql<number>`count(*)`.mapWith(Number),
      audioSeconds: sql<number>`coalesce(sum(${run.audioSeconds}), 0)`.mapWith(
        Number,
      ),
      wordsSpeed: speed(run.audioSeconds, wordsSeconds(run)),
      jobSpeed: speed(run.audioSeconds, run.totalSeconds),
    })
    .from(run)
    .groupBy(run.engine, run.model, run.kind, run.gpu)
    .orderBy(run.engine, run.kind, run.gpu);
}

const Before = alias(TranscriptionRun, 'before');
const After = alias(TranscriptionRun, 'after');

const latest = (run: Run, engine: string) => sql`
  ${run.id} = (
    select r.id from ${TranscriptionRun} r
    where r.upload_record_id = ${UploadRecord.id} and r.engine = ${engine}
    order by r.finished_at desc, r.id limit 1
  )`;

/** Uploads both models have done, comparing the latest run of each. */
export async function getUploadSpeeds({
  limit,
  offset,
}: {
  limit: number;
  offset: number;
}) {
  const before = wordsSeconds(Before);
  const after = wordsSeconds(After);
  const [uploads, [summary]] = await Promise.all([
    db
      .select({
        id: UploadRecord.id,
        title: UploadRecord.title,
        channelId: UploadRecord.channelId,
        audioSeconds: sql<
          number | null
        >`coalesce(${After.audioSeconds}, ${Before.audioSeconds})`.mapWith(
          Number,
        ),
        afterKind: After.kind,
        whisperWordsSeconds: before,
        cohereTranscribe2WordsSeconds: after,
        whisperJobSeconds: Before.totalSeconds,
        cohereTranscribe2JobSeconds: After.totalSeconds,
      })
      .from(UploadRecord)
      .innerJoin(Before, latest(Before, WHISPER))
      .innerJoin(After, latest(After, COHERE_TRANSCRIBE_2))
      .orderBy(desc(After.finishedAt), UploadRecord.id)
      .limit(limit)
      .offset(offset),
    db
      .select({
        uploads: sql<number>`count(*)`.mapWith(Number),
        // Over uploads with both numbers, so each side covers the same audio.
        wordsSpeedup: sql<number | null>`
          sum(${before}) filter (where ${after} > 0)
            / nullif(sum(${after}) filter (where ${before} > 0), 0)`.mapWith(
          Number,
        ),
        jobSpeedup: sql<number | null>`
          sum(${Before.totalSeconds}) filter (where ${After.totalSeconds} > 0)
            / nullif(sum(${After.totalSeconds}) filter (where ${Before.totalSeconds} > 0), 0)`.mapWith(
          Number,
        ),
      })
      .from(UploadRecord)
      .innerJoin(Before, latest(Before, WHISPER))
      .innerJoin(After, latest(After, COHERE_TRANSCRIBE_2)),
  ]);
  return {
    uploads,
    summary: summary ?? { uploads: 0, wordsSpeedup: null, jobSpeedup: null },
  };
}
