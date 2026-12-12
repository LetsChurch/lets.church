import { db, UploadRecord } from '@letschurch/db';
import { eq } from 'drizzle-orm';

/**
 * The language an editor set for the upload, which transcription is forced
 * to; null to let Whisper detect it. The channel's default language is never
 * used here: it only stands in for search when nothing was detected.
 */
export default async function getUploadLanguageOverride(
  uploadRecordId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ languageOverride: UploadRecord.languageOverride })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId));
  return row?.languageOverride?.toLowerCase() || null;
}
