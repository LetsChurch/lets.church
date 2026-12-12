import { db, UploadRecord } from '@letschurch/db';
import { eq, sql } from 'drizzle-orm';

export default async function finalizeUploadRecord(
  uploadRecordId: string,
  userId: string,
  uploadKey: string,
) {
  await db
    .update(UploadRecord)
    .set({
      uploadFinalized: true,
      uploadFinalizedById: userId,
      uploadFinalizedAt: new Date(),
      finalizedUploadKey: uploadKey,
      // A language set for the file this replaces may not fit the new one;
      // let Whisper detect it again.
      languageOverride: sql`case when ${UploadRecord.finalizedUploadKey} is distinct from ${uploadKey} and ${UploadRecord.finalizedUploadKey} is not null then null else ${UploadRecord.languageOverride} end`,
      updatedAt: new Date(),
    })
    .where(eq(UploadRecord.id, uploadRecordId));
}
