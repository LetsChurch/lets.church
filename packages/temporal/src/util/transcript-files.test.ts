import { expect, test } from 'vitest';

import { transcriptFiles } from './transcript-files';
import { transcriptJsonSchema } from './transcript-json';

const words = (text: string, from: number, pace: number) =>
  text.split(' ').map((word, i) => ({
    word,
    start: from + i * pace,
    end: from + (i + 1) * pace,
  }));

const embedding = Array.from({ length: 192 }, () => 0.5);
const files = transcriptFiles(
  [
    {
      end: 8,
      speaker: 'SPEAKER_00',
      speakerEmbedding: embedding,
      words: words('Grace to you. And peace from God our Father.', 0, 1),
    },
    {
      end: 12,
      speaker: null,
      speakerEmbedding: null,
      words: words('Amen.', 11, 1),
    },
  ],
  { language: 'en', engine: 'cohere-transcribe-2.0' },
);

test('the JSON is what storeTranscriptParagraphs reads, a sentence a segment', () => {
  const json = transcriptJsonSchema.parse(JSON.parse(files.json));
  expect(
    json.segments.map((s) => [s.text, s.isParagraphStart, s.speaker]),
  ).toEqual([
    ['Grace to you.', true, 'SPEAKER_00'],
    ['And peace from God our Father.', false, 'SPEAKER_00'],
    ['Amen.', true, null],
  ]);
  expect(json.speakerEmbeddings).toEqual({ SPEAKER_00: embedding });
});

test('captions break at sentences and at six seconds', () => {
  expect(files.vtt).toBe(
    [
      'WEBVTT',
      '',
      '00:00:00.000 --> 00:00:03.000',
      'Grace to you.',
      '',
      '00:00:03.000 --> 00:00:09.000',
      'And peace from God our Father.',
      '',
      '00:00:11.000 --> 00:00:12.000',
      'Amen.',
      '',
    ].join('\n'),
  );
  const long = transcriptFiles(
    [
      {
        end: 8,
        speaker: null,
        speakerEmbedding: null,
        words: words('a b c d e f g h', 0, 1),
      },
    ],
    { language: 'en', engine: 'whisper' },
  );
  expect(long.vtt).toContain('00:00:00.000 --> 00:00:06.000\na b c d e f\n');
  expect(long.vtt).toContain('00:00:06.000 --> 00:00:08.000\ng h\n');
});

test('the text has a blank line between paragraphs', () => {
  expect(files.txt).toBe(
    'Grace to you. And peace from God our Father.\n\nAmen.',
  );
});
