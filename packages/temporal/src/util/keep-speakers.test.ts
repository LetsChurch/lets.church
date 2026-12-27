import { describe, expect, test } from 'vitest';

import {
  type EarlierParagraph,
  hasSameSpeakers,
  withEarlierSpeakers,
} from './keep-speakers';
import type { TranscriptJson } from './transcript-json';

const voice = (n: number) => Array.from({ length: 192 }, () => n);
const old = (
  start: number,
  end: number,
  speaker: string | null,
  label: string | null = null,
): EarlierParagraph => ({
  start,
  end,
  speaker,
  label,
  speakerEmbedding: speaker ? voice(speaker === 'SPEAKER_00' ? 0 : 1) : null,
});
/** One sentence of one-second words. */
const sentence = (start: number, end: number, isParagraphStart = false) => ({
  start,
  end,
  text: 'x',
  speaker: 'SPEAKER_07',
  isParagraphStart,
  words: Array.from({ length: end - start }, (_, i) => ({
    word: 'x',
    start: start + i,
    end: start + i + 1,
    speaker: 'SPEAKER_07',
  })),
});
const transcript = (
  ...segments: TranscriptJson['segments']
): TranscriptJson => ({
  language: 'en',
  engine: 'cohere-transcribe-2.0',
  speakerEmbeddings: { SPEAKER_07: voice(7) },
  segments,
});
const speakers = ({ segments }: TranscriptJson) =>
  segments.map((s) => [s.speaker, s.isParagraphStart]);

describe('withEarlierSpeakers', () => {
  test('goes by who has most of the words, and starts a paragraph at a change', () => {
    const result = withEarlierSpeakers(
      transcript(sentence(0, 4, true), sentence(4, 8), sentence(8, 12)),
      [old(0, 5, 'SPEAKER_00'), old(5, 12, 'SPEAKER_01')],
    );
    expect(speakers(result)).toEqual([
      ['SPEAKER_00', true],
      ['SPEAKER_01', true],
      ['SPEAKER_01', false],
    ]);
    expect(result.segments[1]?.words.map((w) => w.speaker)).toEqual(
      Array(4).fill('SPEAKER_01'),
    );
    expect(result.speakerEmbeddings).toEqual({
      SPEAKER_00: voice(0),
      SPEAKER_01: voice(1),
    });
  });

  test('speech the old transcript skipped goes to the nearest speaker', () => {
    const result = withEarlierSpeakers(
      transcript(sentence(3, 5), sentence(7, 9)),
      [old(0, 2, 'SPEAKER_00'), old(10, 12, 'SPEAKER_01')],
    );
    expect(speakers(result)).toEqual([
      ['SPEAKER_00', true],
      ['SPEAKER_01', true],
    ]);
  });

  test('of two talking at once, takes the one who started last', () => {
    const result = withEarlierSpeakers(transcript(sentence(4, 6)), [
      old(0, 10, 'SPEAKER_00'),
      old(4, 6, 'SPEAKER_01'),
    ]);
    expect(speakers(result)).toEqual([['SPEAKER_01', true]]);
  });

  test("a paragraph's label is its speaker, with a voice of its own if it has one", () => {
    const result = withEarlierSpeakers(
      transcript(sentence(0, 2), sentence(2, 4), sentence(4, 6)),
      [
        // The diarizer had these two wrong.
        old(0, 2, 'SPEAKER_00', 'SPEAKER_01'),
        old(2, 4, 'SPEAKER_00', 'guest'),
        old(4, 6, 'SPEAKER_01'),
      ],
    );
    expect(speakers(result).map(([speaker]) => speaker)).toEqual([
      'SPEAKER_01',
      'guest',
      'SPEAKER_01',
    ]);
    expect(result.speakerEmbeddings).toEqual({
      SPEAKER_01: voice(1),
      guest: voice(0),
    });
  });

  test('again changes nothing', () => {
    const earlier = [old(0, 5, 'SPEAKER_00'), old(5, 9, null)];
    const once = withEarlierSpeakers(
      transcript(sentence(0, 5), sentence(5, 9)),
      earlier,
    );
    expect(speakers(once)).toEqual([
      ['SPEAKER_00', true],
      [null, true],
    ]);
    expect(withEarlierSpeakers(once, earlier)).toEqual(once);
  });
});

describe('hasSameSpeakers', () => {
  const earlier = [
    old(0, 10, 'SPEAKER_00'),
    old(10, 20, 'SPEAKER_01'),
    old(20, 30, 'SPEAKER_00', 'guest'),
  ];
  const now = (...turns: Array<[number, number, string | null]>) =>
    hasSameSpeakers(
      turns.map(([start, end, speaker]) => ({
        speaker,
        words: sentence(start, end).words,
      })),
      earlier,
    );

  test('when each label is mostly over the same speech', () => {
    expect(
      now([0, 12, 'SPEAKER_00'], [12, 20, 'SPEAKER_01'], [20, 30, 'guest']),
    ).toBe(true);
  });

  test('always when they were kept, however the sentences fall', () => {
    let seed = 1;
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return 1 + (seed % n);
    };
    for (let run = 0; run < 300; run++) {
      const then: EarlierParagraph[] = [];
      for (let at = 0; at < 120;) {
        const end = at + random(9);
        then.push(old(at, end, `SPEAKER_0${random(4)}`));
        at = end;
      }
      const segments = [];
      for (let at = 0; at < 120;) {
        const end = at + random(8);
        segments.push(sentence(at, end));
        at = end;
      }
      const kept = withEarlierSpeakers(transcript(...segments), then).segments;
      expect(
        hasSameSpeakers(
          kept.map((s) => ({ speaker: s.speaker ?? null, words: s.words })),
          then,
        ),
      ).toBe(true);
    }
  });

  test.each([
    ['swapped', 'SPEAKER_01', 'SPEAKER_00'],
    ['new', 'SPEAKER_00', 'SPEAKER_02'],
    ['missing', 'SPEAKER_00', null],
  ])('not when one is %s', (_, first, second) => {
    expect(now([0, 10, first], [10, 20, second])).toBe(false);
  });
});
