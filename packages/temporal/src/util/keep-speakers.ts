import type { TranscriptJson } from './transcript-json';

type Spoken = {
  start: number;
  end: number;
  speaker: string | null;
  /** The speaker someone gave this one paragraph. */
  label: string | null;
};
export type EarlierParagraph = Spoken & { speakerEmbedding: number[] | null };

/** A paragraph's own label wins over the diarizer's, as everywhere we show it. */
const speakerOf = ({ label, speaker }: Spoken) => label ?? speaker;

/** Seconds between a moment and a paragraph; 0 inside it. */
const gap = ({ start, end }: Spoken, at: number) =>
  Math.max(start - at, at - end, 0);

function nearest<T extends Spoken>(earlier: readonly T[], at: number): T {
  return earlier.reduce((best, p) => {
    const closer = gap(p, at) - gap(best, at);
    // Two can talk at once: take the one who started last.
    return closer < 0 || (closer === 0 && p.start > best.start) ? p : best;
  });
}

/**
 * Give a new transcript of the same audio the speakers of an earlier one. Each
 * sentence goes to whoever has most of its words by time, and a paragraph ends
 * where the speaker changes. Labels people gave single paragraphs become the
 * speaker, so cutting the paragraphs again can't merge them away.
 */
export function withEarlierSpeakers(
  transcript: TranscriptJson,
  earlier: readonly EarlierParagraph[],
): TranscriptJson {
  if (earlier.length === 0) return transcript;
  let previous: string | null | undefined;
  const segments = transcript.segments.map((segment) => {
    const counts = new Map<string | null, number>();
    const words = segment.words.length > 0 ? segment.words : [segment];
    for (const { start, end } of words) {
      const speaker = speakerOf(nearest(earlier, (start + end) / 2));
      counts.set(speaker, (counts.get(speaker) ?? 0) + 1);
    }
    const [[speaker] = [null]] = [...counts].sort(([, a], [, b]) => b - a);
    const changed = speaker !== previous;
    previous = speaker;
    return {
      ...segment,
      speaker,
      isParagraphStart: segment.isParagraphStart || changed,
      words: segment.words.map((word) => ({ ...word, speaker })),
    };
  });

  const speakerEmbeddings: Record<string, number[]> = {};
  // The speaker's own voice first; for a label someone made up, that of the
  // speaker its paragraphs were taken from.
  const ownFirst = [
    ...earlier.filter((p) => speakerOf(p) === p.speaker),
    ...earlier,
  ];
  for (const p of ownFirst) {
    const speaker = speakerOf(p);
    if (speaker && p.speakerEmbedding) {
      speakerEmbeddings[speaker] ??= p.speakerEmbedding;
    }
  }
  return { ...transcript, speakerEmbeddings, segments };
}

/**
 * Whether each speaker of a transcript is the one with the same label in an
 * earlier transcript of the same audio: nobody else had more of their words
 * then. That's always so after `withEarlierSpeakers`, which goes by the same
 * for each sentence. If so, names people gave them fit both.
 */
export function hasSameSpeakers(
  paragraphs: ReadonlyArray<{
    speaker: string | null;
    words: ReadonlyArray<{ start: number; end: number }>;
  }>,
  earlier: readonly Spoken[],
): boolean {
  if (earlier.length === 0) return false;
  type Speakers = Map<string | null, number>;
  const counts = new Map<string | null, Speakers>();
  for (const { speaker, words } of paragraphs) {
    const then: Speakers = counts.get(speaker) ?? new Map();
    counts.set(speaker, then);
    for (const { start, end } of words) {
      const who = speakerOf(nearest(earlier, (start + end) / 2));
      then.set(who, (then.get(who) ?? 0) + 1);
    }
  }
  return [...counts].every(
    ([speaker, then]) =>
      (then.get(speaker) ?? 0) >= Math.max(0, ...then.values()),
  );
}
