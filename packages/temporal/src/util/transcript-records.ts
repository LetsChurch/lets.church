import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

import type { LcS3Client } from '@letschurch/s3';
import { z } from 'zod';

// Gzipped JSON the pipeline leaves next to an upload's source file, in the
// ingest bucket, about how its transcript was made.

const compress = promisify(gzip);
const decompress = promisify(gunzip);
// Many times a ten-hour transcript.
const MAX_BYTES = 200_000_000;

/** Whisper's own output, written by services/transcribe (activities.py). */
export const whisperRecordKey = (s3UploadKey: string) =>
  `${s3UploadKey}.whisper.json.gz`;
export const whisperRecordSchema = z.object({
  segments: z.array(
    z.object({
      text: z.string(),
      words: z
        .array(
          z.object({ word: z.string(), start: z.number(), end: z.number() }),
        )
        .nullish(),
    }),
  ),
});

/** What touch-up-transcript.ts did. */
export const touchUpRecordKey = (s3UploadKey: string) =>
  `${s3UploadKey}.touch-up.json.gz`;
export const touchUpRecordSchema = z.object({
  /** The words before it, with their punctuation corrected, and as published. */
  before: z.array(z.string()),
  punctuated: z.array(z.string()),
  after: z.array(z.string()),
  /** Every word the model thinks was misheard, and whether that was used. */
  misheard: z.array(
    z.object({ heard: z.string(), said: z.string(), used: z.boolean() }),
  ),
  /** The same for Greek, Hebrew and Aramaic. Absent from older records. */
  originals: z
    .array(z.object({ heard: z.string(), said: z.string(), used: z.boolean() }))
    .optional(),
  /** Why the transcript still needs correcting, if it mostly wasn't. */
  problem: z.string().optional(),
});
export type TouchUpRecord = z.infer<typeof touchUpRecordSchema>;

/** Null when there is no such file. */
export async function readRecord<T>(
  bucket: Pick<LcS3Client, 'headObjectIfExists' | 'getObject'>,
  key: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  if (!(await bucket.headObjectIfExists(key))) return null;
  const body = await (await bucket.getObject(key)).Body?.transformToByteArray();
  if (!body) return null;
  const json = await decompress(body, { maxOutputLength: MAX_BYTES });
  // Python writes numbers JSON doesn't have, such as Whisper's `Infinity` for a
  // setting it leaves open. None of them are read here.
  const text = json
    .toString('utf-8')
    .replace(/(": )(?:-?Infinity|NaN)(?=[,}])/g, '$1null');
  return schema.parse(JSON.parse(text));
}

export async function writeRecord(
  bucket: Pick<LcS3Client, 'putFile'>,
  key: string,
  record: unknown,
): Promise<void> {
  await bucket.putFile({
    key,
    contentType: 'application/gzip',
    body: await compress(JSON.stringify(record)),
  });
}
