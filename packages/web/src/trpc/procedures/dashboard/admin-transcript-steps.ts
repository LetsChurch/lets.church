import { db } from '@letschurch/db';
import { getLocation } from '@letschurch/s3/locations';
import { hasReplacedWords } from '@letschurch/temporal/util/retranscribe-selection';
import {
  getsTouchUp,
  COHERE_TRANSCRIBE_2,
} from '@letschurch/temporal/util/transcript-engine';
import {
  readRecord,
  touchUpRecordKey,
  touchUpRecordSchema,
  whisperRecordKey,
  whisperRecordSchema,
} from '@letschurch/temporal/util/transcript-records';
import {
  splitWords,
  traceSteps,
} from '@letschurch/temporal/util/transcript-steps';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { IncomingIdSchema } from '@/schemas/common';
import logger from '@/util/logger';

import { authProcedure, router } from '../../trpc';

const moduleLogger = logger.child({
  module: 'trpc/procedures/dashboard/admin-transcript-steps',
});

const adminProcedure = authProcedure.use(async ({ ctx, next }) => {
  if (ctx.session.appUser.role !== 'ADMIN') {
    moduleLogger.warn(
      { appUserId: ctx.session.appUserId },
      'Non-admin user attempted to read transcript steps',
    );
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  return next();
});

export type TranscriptStep =
  | 'sentences'
  | 'stumbles'
  | 'breaks'
  | 'citations'
  | 'touch-up'
  | 'misheard'
  | 'retranscription';

// The files the pipeline leaves next to the source, in the private bucket.
// Written by services/transcribe (activities.py and engines.py) and, for the
// backup, by packages/temporal's retranscribe-upload.ts.
const words = z.array(z.string());
const cohereTranscribe2Record = z.object({
  steps: z
    .object({
      recognized: words.optional(),
      stumbles: words.optional(),
      breaks: words.optional(),
    })
    .optional(),
  words: z.array(z.object({ word: z.string() })),
});
const whisperBackup = z.object({
  paragraphs: z.array(z.object({ text: z.string(), order: z.number() })),
});

type Bucket = ReturnType<typeof getLocation>['ingest'];

type Text = { step: TranscriptStep; before: string[] };

/** The text before each step an upload's transcript went through, in order. */
async function readTexts(
  bucket: Bucket,
  s3UploadKey: string,
  {
    reworded,
    engine,
    language,
    final,
  }: {
    reworded: boolean;
    engine: string | null;
    language: string | null;
    final: readonly string[];
  },
): Promise<Text[]> {
  const flat = (texts: string[]) => texts.flatMap(splitWords);
  if (reworded) {
    const backup = await readRecord(
      bucket,
      `${s3UploadKey}.whisper-transcript.json.gz`,
      whisperBackup,
    );
    if (!backup) return [];
    const before = backup.paragraphs.toSorted((a, b) => a.order - b.order);
    return [
      { step: 'retranscription', before: flat(before.map((p) => p.text)) },
    ];
  }
  const touchUp = await readRecord(
    bucket,
    touchUpRecordKey(s3UploadKey),
    touchUpRecordSchema,
  );
  // An earlier transcript's is left behind when this one couldn't be done.
  const touchedUp =
    touchUp && flat(touchUp.after).join(' ') === final.join(' ')
      ? [
          { step: 'touch-up' as const, before: flat(touchUp.before) },
          { step: 'misheard' as const, before: flat(touchUp.punctuated) },
        ]
      : null;
  if (engine === COHERE_TRANSCRIBE_2) {
    const record = await readRecord(
      bucket,
      `${s3UploadKey}.cohere-transcribe-2.json.gz`,
      cohereTranscribe2Record,
    );
    if (!record) return [];
    const { recognized, stumbles, breaks } = record.steps ?? {};
    // Languages with a check for false breaks are split at their own periods;
    // wtpsplit adds some to the others.
    const isSplitAgain = !recognized && language !== 'en';
    const last = isSplitAgain
      ? 'sentences'
      : getsTouchUp(engine, language)
        ? 'touch-up'
        : null;
    const asStored = flat(record.words.map((w) => w.word));
    return [
      ...(recognized && stumbles
        ? [{ step: 'stumbles' as const, before: flat(recognized) }]
        : []),
      ...(recognized
        ? [{ step: 'breaks' as const, before: flat(stumbles ?? recognized) }]
        : []),
      ...(breaks ? [{ step: 'citations' as const, before: flat(breaks) }] : []),
      ...(last && (isSplitAgain || !touchedUp)
        ? [{ step: last as TranscriptStep, before: asStored }]
        : []),
      ...(touchedUp ?? []),
    ];
  }
  const record = await readRecord(
    bucket,
    whisperRecordKey(s3UploadKey),
    whisperRecordSchema,
  );
  if (!record) return touchedUp ?? [];
  return [
    {
      step: 'sentences',
      before: flat(record.segments.map((s) => s.text)),
    },
    ...(touchedUp ?? []),
  ];
}

/** What each processing step changed in a transcript, for debugging. */
export const adminTranscriptStepsRouter = router({
  get: adminProcedure
    .input(z.object({ uploadId: IncomingIdSchema }))
    .query(async ({ input: { uploadId } }) => {
      const [upload, reworded, paragraphs] = await Promise.all([
        db.query.UploadRecord.findFirst({
          columns: {
            finalizedUploadKey: true,
            storageLocation: true,
            transcriptEngine: true,
            transcriptLanguage: true,
          },
          where: (t, { eq }) => eq(t.id, uploadId),
        }),
        // Those keep the paragraphs and change their words.
        hasReplacedWords(uploadId),
        db.query.TranscriptParagraph.findMany({
          columns: { id: true, start: true, speaker: true, text: true },
          where: (t, { eq }) => eq(t.uploadRecordId, uploadId),
          orderBy: (t, { asc }) => asc(t.order),
        }),
      ]);
      if (!upload) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'No such upload' });
      }

      const texts =
        upload.finalizedUploadKey && paragraphs.length > 0
          ? await readTexts(
              getLocation(upload.storageLocation).ingest,
              upload.finalizedUploadKey,
              {
                reworded,
                engine: upload.transcriptEngine,
                language: upload.transcriptLanguage,
                final: paragraphs.flatMap((p) => splitWords(p.text)),
              },
            )
          : [];
      const traced = traceSteps(
        texts.map((t) => t.before),
        paragraphs,
      );
      return {
        engine: upload.transcriptEngine,
        language: upload.transcriptLanguage,
        steps: texts.map(({ step }, i) => ({
          step,
          changes: traced.counts[i] ?? 0,
        })),
        paragraphs: traced.paragraphs.map(({ id, start, speaker, words }) => ({
          id,
          start,
          speaker,
          words,
        })),
      };
    }),
});
