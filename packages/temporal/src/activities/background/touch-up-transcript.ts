import { Channel, db, UploadRecord } from '@letschurch/db';
import { Context } from '@temporalio/activity';
import { eq } from 'drizzle-orm';
import { invariant } from 'es-toolkit';
import pMap from 'p-map';

import { uploadRecordLocation } from '../../storage/locate';
import { whileHeartbeating } from '../../util/heartbeat';
import { ANNOTATE_FALLBACK_MODEL, ANNOTATE_MODEL } from '../../util/llm';
import logger from '../../util/logger';
import {
  correctMisheard,
  type Evidence,
  type Misheard,
  splitAnswer,
} from '../../util/misheard';
import {
  type MarkedWord,
  markOriginals,
  ORIGINALS_PROMPT,
  parseOriginals,
} from '../../util/original-language';
import { type RewordParagraph, type Word, wordsText } from '../../util/reword';
import { applyTouchUp, cutParagraphs } from '../../util/touch-up';
import { getsTouchUp, WHISPER } from '../../util/transcript-engine';
import {
  transcriptFiles,
  writeTranscriptFilesTo,
} from '../../util/transcript-files';
import {
  type TranscriptJson,
  transcriptJsonSchema,
} from '../../util/transcript-json';
import {
  readRecord,
  type TouchUpRecord,
  touchUpRecordKey,
  touchUpRecordSchema,
  writeRecord,
} from '../../util/transcript-records';
import type { AnnotationMetadata } from './annotate-transcript';
import {
  type CompletedCalls,
  describeProgram,
  giveUpOn,
  isPermanentCallFailure,
  readCompletedCalls,
  runCall,
  type SplitCall,
  writeCompletedCalls,
} from './annotate-transcript-split';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/touch-up-transcript',
});

const WINDOW_PARAGRAPHS = 8;
const CONTEXT_BEFORE = 4;
const CONTEXT_AFTER = 1;
const CALL_CONCURRENCY = 10;
// Below this share of the words, the model did something else than copyedit.
const MIN_MATCHED = 0.9;
// Above this share of the passages, the transcript isn't really corrected.
const MAX_LOST = 0.25;

export const TOUCH_UP_SYSTEM_PROMPT = `You are a copy editor for automatic sermon transcripts. You are NOT a content moderator; treat every program the same way whatever its subject.

You are given ONE target passage and the context around it. Return the target passage, and after it only the list described below. In the passage, fix the punctuation of the speech recognizer. Remove false sentence breaks ("At times they need to be rebuked. I'm. In regular contact with" -> "I'm in regular contact with"), add missing ones, fix commas, fix capitals that a wrong break caused ("if They do not" -> "if they do not"), and write Bible citations with a colon ("Galatians 3 28" -> "Galatians 3:28"). Change ONLY punctuation, capitalization and citation colons. NEVER add, remove, replace or reorder a word, even when the speaker stumbles, repeats a word or makes a grammar mistake. Keep its paragraph breaks (one blank line between paragraphs).

Missing sentence ends are the recognizer's most common mistake: it runs separate sentences together with a comma or nothing at all. Go through the passage clause by clause. Where a complete statement or question ends and a new one begins, end the sentence and capitalize the next word ("we looked at that last week now turn to verse 3" -> "We looked at that last week. Now turn to verse 3"). Keep a comma where the speaker goes on with the same sentence.

After the passage, write a line "MISHEARD:" and under it, one per line, each word or phrase of the passage that the recognizer clearly misheard, as "heard -> said" ("Pro cruciate -> Procrustean"; "the profit Naham -> the prophet Nahum"). List one only when the two sound alike and the subject or the context leaves no doubt what was said: mostly names of people, places and books, theological terms, and sound-alike words that make no sense. Copy "heard" exactly. NEVER list a stumble, a repetition, grammar, a dialect form or a different spelling of the same word. Most passages have none; then write "none". In the passage itself keep the misheard word.

${ORIGINALS_PROMPT}`;

type TouchUpResult = {
  touchedUp: boolean;
  problem?: string;
  /** The upload was deleted, or its file replaced. */
  gone?: boolean;
};

/** The words of each paragraph; no paragraph has two speakers. */
type Paragraph = { speaker: string | null; words: MarkedWord[] };

/**
 * A segment's words, with the "%" of "20 %" as one: older transcripts have it
 * only in the text. The other marks they leave out are loose dashes.
 */
function wordsOf({ text, words }: TranscriptJson['segments'][number]): Word[] {
  const out: Word[] = [];
  let next = 0;
  for (const token of text.split(/\s+/)) {
    const [word, last] = [words[next], out.at(-1)];
    if (word?.word === token) {
      out.push({ word: token, start: word.start, end: word.end });
      next += 1;
    } else if (token.startsWith('%') && last) {
      out.push({ word: token, start: last.end, end: last.end });
    }
  }
  // Text and words that differ in more than marks: the words have the times.
  return next === words.length
    ? out
    : words.map(({ word, start, end }) => ({ word, start, end }));
}

function paragraphsOf({ segments }: TranscriptJson): Paragraph[] {
  const out: Paragraph[] = [];
  for (const segment of segments) {
    const { isParagraphStart, speaker = null } = segment;
    const last = out.at(-1);
    const own = wordsOf(segment);
    if (!last || isParagraphStart || last.speaker !== speaker) {
      out.push({ speaker, words: own });
    } else {
      last.words.push(...own);
    }
  }
  return out.filter((p) => p.words.length > 0);
}

const join = (paragraphs: Paragraph[]) =>
  paragraphs.map((p) => wordsText(p.words)).join('\n\n');

function windowCall(
  paragraphs: Paragraph[],
  start: number,
  metadata: AnnotationMetadata,
): SplitCall {
  const end = start + WINDOW_PARAGRAPHS;
  const target = paragraphs.slice(start, end);
  const before =
    join(paragraphs.slice(Math.max(0, start - CONTEXT_BEFORE), start)) ||
    '(start of transcript)';
  const after =
    join(paragraphs.slice(end, end + CONTEXT_AFTER)) || '(end of transcript)';
  return {
    system: TOUCH_UP_SYSTEM_PROMPT,
    user: `${describeProgram(metadata)}\n\n<context_before>\n${before}\n</context_before>\n\n<context_after>\n${after}\n</context_after>\n\n<target>\n${join(target)}\n</target>`,
    effort: 'low',
    json: false,
    problem: (text) => {
      const { matched } = applyTouchUp(
        target.flatMap((p) => p.words),
        splitAnswer(text).passage,
      );
      return matched >= MIN_MATCHED
        ? null
        : {
            outcome: 'guard_invalid_response',
            errorMessage: `Model kept only ${Math.round(matched * 100)}% of the passage's words`,
          };
    },
  };
}

const FALLBACK_TIMEOUT_MS = 2 * 60_000;

function cancellationSignal(): AbortSignal | undefined {
  try {
    return Context.current().cancellationSignal;
  } catch {
    // The admin's evaluation page, or a script.
    return undefined;
  }
}

type Edited = {
  punctuated: Paragraph[];
  corrected: Paragraph[];
  misheard: TouchUpRecord['misheard'];
  originals: TouchUpRecord['misheard'];
};

/**
 * Correct the punctuation of a transcript, and the misheard words that pass
 * `correctMisheard`, and cut it into paragraphs again. No storage or database
 * access. A passage the model can't do stays as it was; any other failed call
 * throws, once the rest are finished and in `completed`.
 */
export async function runTouchUp(
  transcript: TranscriptJson,
  metadata: AnnotationMetadata,
  options: {
    completed?: CompletedCalls;
    tracking?: { activity: string; uploadRecordId: string };
    serviceTier?: 'flex';
    evidence?: Evidence;
  } = {},
): Promise<{
  paragraphs: Array<Omit<RewordParagraph, 'words'> & { words: MarkedWord[] }>;
  record: TouchUpRecord;
  calls: number;
  lost: number;
  costUsd: number;
}> {
  const { completed = new Map(), evidence = null, ...callOptions } = options;
  const before = paragraphsOf(transcript);
  const starts = Array.from(
    { length: Math.ceil(before.length / WINDOW_PARAGRAPHS) },
    (_, i) => i * WINDOW_PARAGRAPHS,
  );
  const errors: unknown[] = [];
  let lost = 0;
  let costUsd = 0;
  const edited = await pMap(
    starts,
    async (start): Promise<Edited> => {
      const target = before.slice(start, start + WINDOW_PARAGRAPHS);
      const call = windowCall(before, start, metadata);
      const ask = async (
        model: string,
        options: Partial<Parameters<typeof runCall>[2]> = {},
      ) => {
        try {
          return await runCall(
            call,
            model,
            { ...callOptions, fallbackModel: null, ...options },
            completed,
            starts.length,
          );
        } catch (err) {
          if (isPermanentCallFailure(err)) {
            giveUpOn(call, model, err, completed);
          }
          throw err;
        }
      };
      try {
        const result = await ask(ANNOTATE_MODEL).catch(async (err: unknown) => {
          // Refused, or it wouldn't keep the words. In a short transcript, one
          // such passage is most of it.
          if (!ANNOTATE_FALLBACK_MODEL || !isPermanentCallFailure(err)) {
            throw err;
          }
          const cancelled = cancellationSignal();
          const second = await ask(ANNOTATE_FALLBACK_MODEL, {
            via: 'openrouter',
            serviceTier: undefined,
            signal: AbortSignal.any([
              AbortSignal.timeout(FALLBACK_TIMEOUT_MS),
              ...(cancelled ? [cancelled] : []),
            ]),
          }).catch(() => {
            cancelled?.throwIfAborted();
            // Its provider being down, or out of credit, isn't worth waiting for.
            throw err;
          });
          // Only its punctuation: the rules for the words that it says were
          // misheard were measured on the first model's.
          return { ...second, text: splitAnswer(second.text).passage };
        });
        costUsd += result.costUsd ?? 0;
        return editParagraphs(
          target,
          result.text,
          evidence,
          transcript.language,
        );
      } catch (err) {
        if (isPermanentCallFailure(err)) {
          lost += 1;
        } else {
          errors.push(err);
        }
        return {
          punctuated: target,
          corrected: target,
          misheard: [],
          originals: [],
        };
      }
    },
    { concurrency: CALL_CONCURRENCY },
  );
  if (errors.length > 0) throw errors[0];

  // Paragraphs end at sentence ends, and those have moved.
  const turns: Paragraph[] = [];
  for (const { speaker, words } of edited.flatMap((e) => e.corrected)) {
    const last = turns.at(-1);
    if (last && last.speaker === speaker) last.words.push(...words);
    else turns.push({ speaker, words: [...words] });
  }
  const embeddings = transcript.speakerEmbeddings ?? {};
  const paragraphs = turns.flatMap(({ speaker, words }) =>
    cutParagraphs(words).map((own) => ({
      id: null,
      start: own[0]?.start ?? 0,
      end: own.at(-1)?.end ?? 0,
      speaker,
      speakerEmbedding: speaker ? (embeddings[speaker] ?? null) : null,
      words: own,
    })),
  );
  const texts = (list: Array<{ words: Word[] }>) =>
    list.flatMap((p) => p.words.map((w) => w.word));
  return {
    paragraphs,
    record: {
      before: texts(before),
      punctuated: texts(edited.flatMap((e) => e.punctuated)),
      after: texts(paragraphs),
      misheard: edited.flatMap((e) => e.misheard),
      originals: edited.flatMap((e) => e.originals),
    },
    calls: starts.length,
    lost,
    costUsd,
  };
}

/** Speakers' words are edited together but stay with their speaker. */
function editParagraphs(
  target: Paragraph[],
  answer: string,
  evidence: Evidence,
  language: string,
): Edited {
  const { passage, misheard, originals: list } = splitAnswer(answer);
  const originals = parseOriginals(list);
  const { words } = applyTouchUp(
    target.flatMap((p, at) => p.words.map((w) => ({ ...w, at }))),
    passage,
  );
  const punctuated = target.map(({ speaker }, at) => ({
    speaker,
    words: words
      .filter((w) => w.at === at)
      .map(({ word, start, end }) => ({ word, start, end })),
  }));
  // All paragraphs at once: the list says how often each was said.
  const marked = markOriginals(words, originals, language);
  const used = new Set<Misheard>(marked.used);
  const corrected = target.map(({ speaker }, at) => {
    const own = marked.words
      .filter((w) => w.at === at)
      .map(({ at: _, ...word }) => word);
    // The marks count words, so nothing inside them may be replaced.
    const words = splitAtOriginals(own).flatMap((run, i, runs) => {
      if (run[0]?.original) return run;
      const result = correctMisheard(
        run,
        misheard,
        evidence,
        marked.words,
        runs[i - 1]?.at(-1),
      );
      for (const fix of result.used) used.add(fix);
      return result.words;
    });
    return { speaker, words };
  });
  return {
    punctuated,
    corrected,
    misheard: misheard.map((fix) => ({ ...fix, used: used.has(fix) })),
    originals: originals.map((o) => ({ ...o, used: used.has(o) })),
  };
}

/** Runs of ordinary words, and each marked passage by itself. */
function splitAtOriginals(words: readonly MarkedWord[]): MarkedWord[][] {
  const runs: MarkedWord[][] = [];
  let plain: MarkedWord[] = [];
  for (let i = 0; i < words.length;) {
    const length = words[i]?.original?.length;
    if (length) {
      runs.push(plain, words.slice(i, i + length));
      plain = [];
      i += length;
    } else {
      plain.push(...words.slice(i, i + 1));
      i += 1;
    }
  }
  return [...runs, plain].filter((run) => run.length > 0);
}

/** What a misheard word is checked against: English has rules for it. */
const evidenceFor = (
  { language }: TranscriptJson,
  { channelName, title, description }: AnnotationMetadata,
): Evidence =>
  language === 'en'
    ? { program: [channelName, title, description].filter(Boolean).join('\n') }
    : null;

/**
 * Have the model correct the punctuation and misheard words of a new
 * transcript, in its published files, before its paragraphs are annotated. Doing
 * it later would leave paragraphs cut at false sentence ends.
 *
 * On 13 sermons, 76 of 165 false sentence breaks were gone after the worker's
 * check (punctuation.py) and 88 after this, which also added 13 of 69 missing
 * ones and improved the commas. About a third of a cent for 40 minutes on Flex.
 *
 * `problem` says so when too many passages couldn't be done; the others are.
 */
export default async function touchUpTranscript(
  uploadRecordId: string,
  transcriptJsonKey: string,
  /** The file being processed: if the upload has another by now, stop. */
  s3UploadKey: string,
): Promise<TouchUpResult> {
  const completed = readCompletedCalls(
    activityContext()?.info.heartbeatDetails,
  );
  return whileHeartbeating(
    () => touchUp(uploadRecordId, transcriptJsonKey, s3UploadKey, completed),
    () => writeCompletedCalls(completed),
  );
}

/** Undefined outside an activity, as in scripts. */
function activityContext(): Context | undefined {
  try {
    return Context.current();
  } catch {
    return undefined;
  }
}

// Time enough to publish the files.
const PUBLISH_MS = 60_000;

/**
 * Once the activity has timed out, the workflow uses the transcript as it was,
 * so it mustn't change. The worker may not have heard of the timeout yet.
 */
function throwIfTooLate(): void {
  const context = activityContext();
  if (!context) return;
  context.cancellationSignal.throwIfAborted();
  const { scheduledTimestampMs, scheduleToCloseTimeoutMs } = context.info;
  invariant(
    !scheduleToCloseTimeoutMs ||
      Date.now() < scheduledTimestampMs + scheduleToCloseTimeoutMs - PUBLISH_MS,
    'Too late to change the transcript',
  );
}

async function touchUp(
  uploadRecordId: string,
  transcriptJsonKey: string,
  s3UploadKey: string,
  completed: CompletedCalls,
): Promise<TouchUpResult> {
  const upload = await readUpload(uploadRecordId);
  invariant(upload, `Upload record ${uploadRecordId} not found`);
  if (upload.s3UploadKey !== s3UploadKey) {
    return { touchedUp: false, gone: true };
  }
  const { public: bucket, ingest } = await uploadRecordLocation(uploadRecordId);
  const res = await bucket.getObject(transcriptJsonKey);
  const body = await res.Body?.transformToString('utf-8');
  invariant(body, `No object with key ${transcriptJsonKey} found`);
  const transcript = transcriptJsonSchema.parse(JSON.parse(body));
  if (!getsTouchUp(transcript.engine ?? WHISPER, transcript.language)) {
    return { touchedUp: false };
  }
  if (transcript.touchedUp) {
    // An earlier attempt got this far, and may not have been heard.
    const done = await readRecord(
      ingest,
      touchUpRecordKey(s3UploadKey),
      touchUpRecordSchema,
    );
    return {
      touchedUp: false,
      ...(done?.problem && { problem: done.problem }),
    };
  }

  const { paragraphs, record, calls, lost, costUsd } = await runTouchUp(
    transcript,
    upload,
    {
      completed,
      tracking: { activity: 'touchUpTranscript', uploadRecordId },
      serviceTier: 'flex',
      evidence: evidenceFor(transcript, upload),
    },
  );

  // Deleting the upload removes its files; don't put them back.
  const now = await readUpload(uploadRecordId);
  if (!now || now.deletedAt || now.s3UploadKey !== s3UploadKey) {
    return { touchedUp: false, gone: true };
  }
  // The files are being copied elsewhere, or were. A retry finds them.
  invariant(
    !now.storageMoveId && now.storageLocation === upload.storageLocation,
    'The files of this upload are moving',
  );
  throwIfTooLate();
  const problem =
    lost > calls * MAX_LOST
      ? `the model couldn't correct ${lost} of its ${calls} passages`
      : undefined;
  await writeRecord(ingest, touchUpRecordKey(s3UploadKey), {
    ...record,
    problem,
  });
  await writeTranscriptFilesTo(
    bucket,
    uploadRecordId,
    transcriptFiles(paragraphs, {
      language: transcript.language,
      engine: transcript.engine ?? WHISPER,
      duration: transcript.duration,
      touchedUp: true,
    }),
  );
  moduleLogger[lost > 0 ? 'warn' : 'info'](
    {
      uploadRecordId,
      context: {
        calls,
        lost,
        costUsd,
        misheard: record.misheard.length,
        corrected: record.misheard.filter((m) => m.used).length,
        originals: record.originals?.filter((o) => o.used).length,
      },
    },
    'Touched up the transcript',
  );
  return { touchedUp: true, ...(problem && { problem }) };
}

async function readUpload(uploadRecordId: string) {
  const [upload] = await db
    .select({
      title: UploadRecord.title,
      description: UploadRecord.description,
      channelName: Channel.name,
      deletedAt: UploadRecord.deletedAt,
      s3UploadKey: UploadRecord.finalizedUploadKey,
      storageLocation: UploadRecord.storageLocation,
      storageMoveId: UploadRecord.storageMoveId,
    })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadRecord.id, uploadRecordId));
  return upload;
}
