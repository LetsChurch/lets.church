import {
  db,
  SpeakerAttribution,
  SpeakerTagRequest,
  UploadRecord,
} from '@letschurch/db';
import { and, eq } from 'drizzle-orm';

import { uploadRecordLocation } from '../../storage/locate';
import logger from '../../util/logger';
import { invalidateStudyGuide, lockUploadAnnotations } from './annotation-lock';
import {
  CLEARED_SUMMARY,
  replaceTranscriptParagraphs,
} from './store-transcript-paragraphs';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/clear-transcript-paragraphs',
});

/**
 * Drop an upload's transcript paragraphs and everything derived from them
 * (annotations, summary, study guide, speaker attributions and pending tag
 * requests), and the transcribe worker's transcript files. For media replaced
 * by a video with no audio track, so a transcript of the old file doesn't
 * outlive it: a paragraph rebuild reads transcript.json and would bring it
 * back. Safe to repeat.
 */
export default async function clearTranscriptParagraphs(
  uploadRecordId: string,
) {
  const changed = await replaceTranscriptParagraphs(uploadRecordId, [], {
    language: null,
    engine: null,
  });
  if (!changed) {
    // No paragraphs to drop, so the replace above reset nothing. An upload
    // can still hold a summary without paragraphs (from before paragraphs
    // were stored), which the media index would otherwise keep.
    await db.transaction(async (tx) => {
      await lockUploadAnnotations(tx, uploadRecordId);
      await tx
        .update(UploadRecord)
        .set(CLEARED_SUMMARY)
        .where(eq(UploadRecord.id, uploadRecordId));
      await invalidateStudyGuide(tx, uploadRecordId);
    });
  }
  // Attributions are keyed on (upload, speaker label), not on paragraphs, so
  // the paragraph delete doesn't cascade to them; with no transcript left the
  // upload has no speakers.
  await db
    .delete(SpeakerAttribution)
    .where(eq(SpeakerAttribution.uploadRecordId, uploadRecordId));
  // Pending requests to tag a speaker here name the old transcript's labels;
  // approving one would attribute a speaker to a video with no audio.
  await db
    .update(SpeakerTagRequest)
    .set({ status: 'CANCELLED', respondedAt: new Date() })
    .where(
      and(
        eq(SpeakerTagRequest.uploadRecordId, uploadRecordId),
        eq(SpeakerTagRequest.status, 'PENDING'),
      ),
    );
  const { public: publicS3 } = await uploadRecordLocation(uploadRecordId);
  await publicS3.deleteKeys(
    ['json', 'vtt', 'txt'].map((ext) => `${uploadRecordId}/transcript.${ext}`),
  );
  moduleLogger
    .child({ context: { args: { uploadRecordId } } })
    .info(
      changed
        ? 'Cleared a stale transcript and its derived LLM state'
        : 'No transcript to clear',
    );
  return { changed };
}
