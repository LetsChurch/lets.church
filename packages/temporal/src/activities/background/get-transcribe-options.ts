import { Channel, db, UploadRecord } from '@letschurch/db';
import { eq } from 'drizzle-orm';

import { WHISPER } from '../../util/transcript-engine';
import { keepEarlierTranscriptionRun } from './transcription-run';

/**
 * How to transcribe the upload: the language an editor set, and Whisper when
 * its channel is set to always use it. Nulls leave the choice to the worker.
 *
 * `playable` is whether the site already plays something for the upload: when
 * its file is being replaced, that's the old one.
 */
export default async function getTranscribeOptions(
  uploadRecordId: string,
): Promise<{
  language: string | null;
  engine: typeof WHISPER | null;
  playable?: boolean;
}> {
  const [row] = await db
    .select({
      languageOverride: UploadRecord.languageOverride,
      alwaysWhisper: Channel.alwaysWhisper,
      transcodingFinishedAt: UploadRecord.transcodingFinishedAt,
    })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadRecord.id, uploadRecordId));
  // The worker resets the timestamps this reads as soon as it starts.
  await keepEarlierTranscriptionRun(uploadRecordId);
  return {
    language: row?.languageOverride?.toLowerCase() || null,
    engine: row?.alwaysWhisper ? WHISPER : null,
    playable: row?.transcodingFinishedAt !== null,
  };
}
