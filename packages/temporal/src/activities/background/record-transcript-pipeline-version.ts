import { db, UploadRecord } from '@letschurch/db';
import { and, eq } from 'drizzle-orm';

import { CURRENT_TRANSCRIPT_PIPELINE_VERSION } from '../../queues';

/**
 * Record that this version of the pipeline made the upload's transcript,
 * annotations and summary. Not once its file was replaced: they're the new
 * file's by then, which has a run of its own.
 */
export default async function recordTranscriptPipelineVersion(
  uploadRecordId: string,
  s3UploadKey: string,
): Promise<void> {
  await db
    .update(UploadRecord)
    .set({ transcriptPipelineVersion: CURRENT_TRANSCRIPT_PIPELINE_VERSION })
    .where(
      and(
        eq(UploadRecord.id, uploadRecordId),
        eq(UploadRecord.finalizedUploadKey, s3UploadKey),
      ),
    );
}
