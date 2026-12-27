import { Channel, db, UploadRecord } from '@letschurch/db';
import { eq } from 'drizzle-orm';

import { WHISPER } from '../../util/transcript-engine';
import { keepEarlierTranscriptionRun } from './transcription-run';

/**
 * How to transcribe the upload: the language an editor set, and Whisper when
 * its channel is set to always use it. Nulls leave the choice to the worker.
 */
export default async function getTranscribeOptions(
  uploadRecordId: string,
): Promise<{ language: string | null; engine: typeof WHISPER | null }> {
  const [row] = await db
    .select({
      languageOverride: UploadRecord.languageOverride,
      alwaysWhisper: Channel.alwaysWhisper,
    })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadRecord.id, uploadRecordId));
  // The worker resets the timestamps this reads as soon as it starts.
  await keepEarlierTranscriptionRun(uploadRecordId);
  return {
    language: row?.languageOverride?.toLowerCase() || null,
    engine: row?.alwaysWhisper ? WHISPER : null,
  };
}
