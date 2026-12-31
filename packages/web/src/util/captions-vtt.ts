import { joinWords } from '@letschurch/util/word-spacing';

import type { TranscriptWordRow } from './transcript-translation';

// Caption cues end at a sentence or after this many words, like the worker's
// own VTT (services/transcribe caps cues per sentence).
const MAX_CUE_WORDS = 14;
// Includes the Greek question mark (`;`, U+037E) and the marks the worker ends
// sentences with in other scripts (services/transcribe/src/segmentation.py).
const SENTENCE_END = /[.!?…;\u037e؟۔।॥。｡！？።፧։။។៕]["'”’)\]」』]*$/u;

function timestamp(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor((ms % 3_600_000) / 60_000))}:${pad(Math.floor((ms % 60_000) / 1000))}.${pad(ms % 1000, 3)}`;
}

/**
 * WebVTT captions from transcript paragraphs: sentence-sized cues (capped at
 * MAX_CUE_WORDS, never spanning paragraphs), timed by their words.
 */
export function paragraphsToVtt(
  paragraphs: ReadonlyArray<{ words: ReadonlyArray<TranscriptWordRow> }>,
): string {
  const cues: string[] = [];
  for (const { words } of paragraphs) {
    let cue: TranscriptWordRow[] = [];
    const flush = () => {
      const first = cue[0];
      const last = cue.at(-1);
      if (first && last) {
        const text = joinWords(cue.map((w) => w.word))
          // A cue line can't contain "-->", and WebVTT reads `<` as a cue
          // tag and `&` as an entity, so escape them.
          .replaceAll('-->', '→')
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;')
          .trim();
        if (text) {
          cues.push(
            `${timestamp(first.start)} --> ${timestamp(Math.max(first.start, last.end))}\n${text}`,
          );
        }
      }
      cue = [];
    };
    for (const word of words) {
      cue.push(word);
      if (SENTENCE_END.test(word.word) || cue.length >= MAX_CUE_WORDS) flush();
    }
    flush();
  }
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}
