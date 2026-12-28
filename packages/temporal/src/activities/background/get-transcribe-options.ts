import { Channel, db, UploadRecord } from '@letschurch/db';
import { Context } from '@temporalio/activity';
import { eq } from 'drizzle-orm';

import logger from '../../util/logger';
import { WHISPER } from '../../util/transcript-engine';
import { isOtherFileProcessing } from '../../util/workflow-running';
import { keepEarlierTranscriptionRun } from './transcription-run';

const moduleLogger = logger.child({
  module: 'activities/background/get-transcribe-options',
});

/**
 * How to transcribe the upload: the language an editor set, and Whisper when
 * its channel is set to always use it. Nulls leave the choice to the worker.
 *
 * `playable` is whether the site plays something for the upload already, or may
 * before this file is transcoded: the old file, when it's being replaced. A
 * failed transcode clears the finish time but leaves the renditions. A file
 * replaced during its first transcode has neither yet, only a run still going.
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
      variants: UploadRecord.variants,
    })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadRecord.id, uploadRecordId));
  // The worker resets the timestamps this reads as soon as it starts.
  await keepEarlierTranscriptionRun(uploadRecordId);
  return {
    language: row?.languageOverride?.toLowerCase() || null,
    engine: row?.alwaysWhisper ? WHISPER : null,
    playable:
      row?.transcodingFinishedAt !== null ||
      row.variants.length > 0 ||
      (await isOtherFileProcessing(
        uploadRecordId,
        Context.current().info.workflowExecution?.workflowId,
      ).catch((err: unknown) => {
        // Without the answer, wait for the transcode, as if there were one.
        moduleLogger.warn('Could not look for another run of the upload', {
          targetId: uploadRecordId,
          error: String(err),
        });
        return true;
      })),
  };
}
