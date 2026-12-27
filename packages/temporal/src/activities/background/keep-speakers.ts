import {
  db,
  Speaker,
  SpeakerAttribution,
  SpeakerParagraphLabel,
  SpeakerTagRequest,
  TranscriptParagraph,
  UploadRecord,
} from '@letschurch/db';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { invariant } from 'es-toolkit';

import { uploadRecordLocation } from '../../storage/locate';
import { withEarlierSpeakers } from '../../util/keep-speakers';
import type { KeepSpeakers } from '../../util/transcript-engine';
import { transcriptJsonSchema } from '../../util/transcript-json';

/**
 * Whether someone has named one of the upload's speakers, asked to, or labelled
 * a paragraph.
 */
async function hasNamedSpeakers(uploadRecordId: string): Promise<boolean> {
  const names = await db
    .select({ id: SpeakerAttribution.id })
    .from(SpeakerAttribution)
    .innerJoin(
      Speaker,
      and(
        eq(Speaker.id, SpeakerAttribution.speakerId),
        isNull(Speaker.deletedAt),
      ),
    )
    .where(eq(SpeakerAttribution.uploadRecordId, uploadRecordId))
    .limit(1);
  if (names.length > 0) return true;
  // Its channel hasn't answered yet.
  const requests = await db
    .select({ id: SpeakerTagRequest.id })
    .from(SpeakerTagRequest)
    .innerJoin(
      Speaker,
      and(
        eq(Speaker.id, SpeakerTagRequest.speakerId),
        isNull(Speaker.deletedAt),
      ),
    )
    .where(
      and(
        eq(SpeakerTagRequest.uploadRecordId, uploadRecordId),
        eq(SpeakerTagRequest.status, 'PENDING'),
      ),
    )
    .limit(1);
  if (requests.length > 0) return true;
  const labels = await db
    .select({ id: SpeakerParagraphLabel.id })
    .from(SpeakerParagraphLabel)
    .innerJoin(
      TranscriptParagraph,
      eq(TranscriptParagraph.id, SpeakerParagraphLabel.paragraphId),
    )
    .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
    .limit(1);
  return labels.length > 0;
}

/**
 * Put the speakers of the stored transcript in the new transcript.json, before
 * its paragraphs replace the stored ones. In the file, so that touching it up
 * and rebuilding the paragraphs from it later keep them too. Returns whether it
 * did; if not, the new transcript has its own speakers. Safe to retry.
 */
export async function keepSpeakers(
  uploadRecordId: string,
  transcriptJsonKey: string,
  /** The file being processed: if the upload has another by now, stop. */
  s3UploadKey: string,
  which: KeepSpeakers,
): Promise<boolean> {
  if (which === 'named' && !(await hasNamedSpeakers(uploadRecordId))) {
    return false;
  }
  const earlier = await db
    .select({
      start: TranscriptParagraph.start,
      end: TranscriptParagraph.end,
      speaker: TranscriptParagraph.speaker,
      speakerEmbedding: TranscriptParagraph.speakerEmbedding,
      label: SpeakerParagraphLabel.label,
    })
    .from(TranscriptParagraph)
    .leftJoin(
      SpeakerParagraphLabel,
      eq(SpeakerParagraphLabel.paragraphId, TranscriptParagraph.id),
    )
    .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
    .orderBy(asc(TranscriptParagraph.order));
  // Transcripts from before speakers were told apart have none to keep.
  if (!earlier.some((p) => p.label ?? p.speaker)) return false;

  const { public: bucket } = await uploadRecordLocation(uploadRecordId);
  const res = await bucket.getObject(transcriptJsonKey);
  const body = await res.Body?.transformToString('utf-8');
  invariant(body, `No object with key ${transcriptJsonKey} found`);
  const transcript = transcriptJsonSchema.parse(JSON.parse(body));

  // Deleting the upload removes its files; don't put this one back.
  const [upload] = await db
    .select({ s3UploadKey: UploadRecord.finalizedUploadKey })
    .from(UploadRecord)
    .where(
      and(eq(UploadRecord.id, uploadRecordId), isNull(UploadRecord.deletedAt)),
    );
  if (upload?.s3UploadKey !== s3UploadKey) return false;
  await bucket.putFile({
    key: transcriptJsonKey,
    contentType: 'application/json',
    body: Buffer.from(JSON.stringify(withEarlierSpeakers(transcript, earlier))),
  });
  return true;
}
