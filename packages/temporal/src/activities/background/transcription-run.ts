import {
  db,
  TranscriptionRun,
  TranscriptParagraph,
  UploadRecord,
} from '@letschurch/db';
import { eq, sql } from 'drizzle-orm';

import { WHISPER } from '../../util/transcript-engine';

/** What the transcribe worker reports about a run (services/transcribe). */
export type TranscriptionTimings = {
  audioSeconds?: number | null;
  recognizeSeconds?: number | null;
  alignSeconds?: number | null;
  diarizeSeconds?: number | null;
  totalSeconds?: number | null;
  gpu?: string | null;
  model?: string | null;
};

/**
 * Keep how long a transcription took. `runKey` is stable across activity
 * retries, which are the same run.
 */
export async function recordTranscriptionRun(
  uploadRecordId: string,
  runKey: string,
  run: {
    engine: string;
    kind: 'pipeline' | 'reword';
    language?: string | null;
    timings: TranscriptionTimings;
  },
): Promise<void> {
  await db
    .insert(TranscriptionRun)
    .values({
      uploadRecordId,
      runKey,
      engine: run.engine,
      kind: run.kind,
      language: run.language,
      ...run.timings,
    })
    .onConflictDoNothing();
}

/**
 * Save the timing of a transcription from before runs were recorded, which the
 * next transcription overwrites on the upload. Only its total is known. Does
 * nothing if the upload has a recorded run.
 */
export async function keepEarlierTranscriptionRun(
  uploadRecordId: string,
): Promise<void> {
  const seconds = sql`extract(epoch from (${UploadRecord.transcribingFinishedAt} - ${UploadRecord.transcribingStartedAt}))::float8`;
  await db.execute(sql`
    insert into ${TranscriptionRun}
      (upload_record_id, run_key, engine, kind, language, audio_seconds, total_seconds, finished_at)
    select ${UploadRecord.id}, 'backfilled', coalesce(${UploadRecord.transcriptEngine}, ${WHISPER}),
      'backfilled', ${UploadRecord.transcriptLanguage}, ${UploadRecord.lengthSeconds}, ${seconds},
      ${UploadRecord.transcribingFinishedAt}
    from ${UploadRecord}
    where ${eq(UploadRecord.id, uploadRecordId)}
      -- An upload with no audio is stamped as started and finished at once.
      and ${UploadRecord.transcribingFinishedAt} > ${UploadRecord.transcribingStartedAt}
      -- With nothing stored, it's the time of this run's own failed attempt.
      and exists (
        select 1 from ${TranscriptParagraph}
        where ${eq(TranscriptParagraph.uploadRecordId, uploadRecordId)}
      )
      -- Once the file is replaced, the length is the new file's.
      and (${UploadRecord.uploadFinalizedAt} is null
        or ${UploadRecord.transcribingFinishedAt} >= ${UploadRecord.uploadFinalizedAt})
      and not exists (
        select 1 from ${TranscriptionRun}
        where ${eq(TranscriptionRun.uploadRecordId, uploadRecordId)}
      )
    on conflict do nothing`);
}
