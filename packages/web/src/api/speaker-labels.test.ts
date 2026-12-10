import { describe, expect, it } from 'vitest';

import {
  pickPrimarySpeakerLabel,
  summarizeSpeakerLabels,
  type LabeledParagraph,
} from './speaker-labels';

function paragraph(
  order: number,
  start: number,
  end: number,
  effectiveLabel: string | null,
): LabeledParagraph {
  return { order, start, end, effectiveLabel };
}

describe('summarizeSpeakerLabels', () => {
  it('totals speaking time per label, longest first', () => {
    const labels = summarizeSpeakerLabels(
      [
        paragraph(0, 0, 30, 'SPEAKER_00'),
        paragraph(1, 30, 600, 'SPEAKER_01'),
        paragraph(2, 600, 640, 'SPEAKER_00'),
        paragraph(3, 640, 1200, 'SPEAKER_01'),
      ],
      [],
    );

    expect(labels).toEqual([
      {
        label: 'SPEAKER_01',
        speakingSeconds: 1130,
        paragraphCount: 2,
        speaker: null,
      },
      {
        label: 'SPEAKER_00',
        speakingSeconds: 70,
        paragraphCount: 2,
        speaker: null,
      },
    ]);
  });

  it('attaches the speaker a label is attributed to', () => {
    const labels = summarizeSpeakerLabels(
      [paragraph(0, 0, 10, 'SPEAKER_00'), paragraph(1, 10, 15, 'SPEAKER_01')],
      [{ label: 'SPEAKER_00', speakerId: 'speaker-1', speakerName: 'Ada' }],
    );

    expect(labels.map((entry) => entry.speaker)).toEqual([
      { id: 'speaker-1', name: 'Ada' },
      null,
    ]);
  });

  it('leaves out paragraphs with no label', () => {
    const labels = summarizeSpeakerLabels(
      [paragraph(0, 0, 500, null), paragraph(1, 500, 510, 'SPEAKER_00')],
      [],
    );

    expect(labels.map((entry) => entry.label)).toEqual(['SPEAKER_00']);
  });

  it('counts a paragraph with a backwards or non-finite span as zero', () => {
    const labels = summarizeSpeakerLabels(
      [
        paragraph(0, 20, 10, 'SPEAKER_00'),
        paragraph(1, 0, Number.NaN, 'SPEAKER_00'),
        paragraph(2, 30, 31, 'SPEAKER_01'),
      ],
      [],
    );

    expect(labels).toEqual([
      expect.objectContaining({ label: 'SPEAKER_01', speakingSeconds: 1 }),
      expect.objectContaining({
        label: 'SPEAKER_00',
        speakingSeconds: 0,
        paragraphCount: 2,
      }),
    ]);
  });

  it('rounds float noise out of the total', () => {
    const [label] = summarizeSpeakerLabels(
      [
        paragraph(0, 0, 0.1, 'SPEAKER_00'),
        paragraph(1, 0.1, 0.3, 'SPEAKER_00'),
      ],
      [],
    );

    expect(label?.speakingSeconds).toBe(0.3);
  });
});

describe('pickPrimarySpeakerLabel', () => {
  it('picks the label with the most speaking time, not the most paragraphs', () => {
    expect(
      pickPrimarySpeakerLabel([
        paragraph(0, 0, 5, 'HOST'),
        paragraph(1, 5, 10, 'HOST'),
        paragraph(2, 10, 15, 'HOST'),
        paragraph(3, 15, 900, 'PREACHER'),
      ]),
    ).toBe('PREACHER');
  });

  it('breaks a tie in favor of the label heard first', () => {
    const paragraphs = [
      paragraph(0, 0, 10, 'SPEAKER_01'),
      paragraph(1, 10, 20, 'SPEAKER_00'),
    ];

    expect(pickPrimarySpeakerLabel(paragraphs)).toBe('SPEAKER_01');
    expect(pickPrimarySpeakerLabel([...paragraphs].reverse())).toBe(
      'SPEAKER_01',
    );
  });

  it('returns null when nothing is labeled', () => {
    expect(pickPrimarySpeakerLabel([])).toBeNull();
    expect(pickPrimarySpeakerLabel([paragraph(0, 0, 10, null)])).toBeNull();
  });
});
