import type { LcS3Client } from '@letschurch/s3';
import { closeUp } from '@letschurch/util/word-spacing';

import type { MarkedWord } from './original-language';
import { endsSentence, type RewordParagraph, wordsText } from './reword';
import type { TranscriptJson } from './transcript-json';

// The transcript.{json,vtt,txt} files for paragraphs already in the database,
// in the format services/transcribe writes (src/pipeline.py, src/vtt.py), so
// downloads match the page and rebuildTranscriptParagraphs changes nothing. For
// paragraphs whose text is their words, as `reword` leaves them.

// Longest a caption stays up; same as VTT_MAX_CUE_SECONDS in vtt.py.
const MAX_CUE_SECONDS = 6;

type Paragraph = Pick<
  RewordParagraph,
  'end' | 'speaker' | 'speakerEmbedding'
> & { words: MarkedWord[] };

function timestamp(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
}

export type TranscriptFiles = { json: string; vtt: string; txt: string };

export const TRANSCRIPT_FILE_KINDS = ['json', 'vtt', 'txt'] as const;

// The types the transcribe worker uploads them with.
const FILE_TYPES = {
  json: 'application/json',
  vtt: 'text/vtt',
  txt: 'text/plain; charset=utf-8',
} as const satisfies Record<keyof TranscriptFiles, string>;

/** Publish an upload's transcript files. */
export async function writeTranscriptFilesTo(
  bucket: Pick<LcS3Client, 'putFile'>,
  uploadRecordId: string,
  files: TranscriptFiles,
): Promise<void> {
  // The JSON last: once it says `touchedUp`, a retry leaves them all alone.
  for (const kind of ['vtt', 'txt', 'json'] as const) {
    await bucket.putFile({
      key: `${uploadRecordId}/transcript.${kind}`,
      contentType: FILE_TYPES[kind],
      body: Buffer.from(files[kind]),
    });
  }
}

/** Cut words into runs, after each word `endsRun` picks. */
function runs<T>(
  words: readonly T[],
  endsRun: (word: T, run: T[], next: T | undefined) => boolean,
): T[][] {
  const out: T[][] = [];
  let run: T[] = [];
  for (const [i, word] of words.entries()) {
    run.push(word);
    if (i === words.length - 1 || endsRun(word, run, words[i + 1])) {
      out.push(run);
      run = [];
    }
  }
  return out;
}

export function transcriptFiles(
  paragraphs: readonly Paragraph[],
  {
    language,
    engine,
    duration = paragraphs.at(-1)?.end ?? 0,
    touchedUp,
  }: {
    language: string;
    engine: string;
    duration?: number | null;
    touchedUp?: boolean;
  },
): TranscriptFiles {
  const segments: TranscriptJson['segments'] = [];
  const speakerEmbeddings: Record<string, number[]> = {};
  const cues: string[] = [];
  for (const [index, { speaker, speakerEmbedding, words }] of [
    ...paragraphs,
  ].entries()) {
    if (speaker && speakerEmbedding) {
      speakerEmbeddings[speaker] ??= speakerEmbedding;
    }
    const sentences = runs(words, (w) => endsSentence(w.word));
    for (const [i, sentence] of sentences.entries()) {
      const start = sentence[0]?.start ?? 0;
      segments.push({
        start,
        end: sentence.at(-1)?.end ?? start,
        text: wordsText(sentence),
        speaker,
        paragraphIdx: index,
        isParagraphStart: i === 0,
        words: sentence.map((w) => ({ ...w, speaker })),
      });
      const chunks = runs(
        sentence,
        (_, run, next) =>
          next !== undefined &&
          next.end - (run[0]?.start ?? 0) > MAX_CUE_SECONDS,
      );
      for (const cue of chunks) {
        cues.push(
          `${timestamp(cue[0]?.start ?? 0)} --> ${timestamp(cue.at(-1)?.end ?? 0)}\n${closeUp(wordsText(cue))}\n`,
        );
      }
    }
  }
  const txt = paragraphs.map((p) => closeUp(wordsText(p.words))).join('\n\n');
  return {
    json: JSON.stringify({
      language,
      engine,
      duration,
      touchedUp,
      text: txt,
      speakerEmbeddings,
      segments,
    }),
    vtt: ['WEBVTT', '', ...cues].join('\n'),
    txt,
  };
}
