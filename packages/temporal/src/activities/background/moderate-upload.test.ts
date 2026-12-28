import { describe, expect, test, vi } from 'vitest';

vi.mock('@letschurch/db', () => ({ db: {} }));
vi.mock('../../util/llm', () => ({
  createChatCompletionTracked: vi.fn(),
  startLlmCall: vi.fn(),
  completeLlmCall: vi.fn(),
  MODERATION_MODEL: 'openai/test',
  SUMMARY_FALLBACK_MODEL: null,
}));

import {
  charsPerToken,
  chunkParagraphs,
  isFileScreened,
} from './moderate-upload';

describe('chunkParagraphs', () => {
  test('keeps a short transcript in one chunk', () => {
    expect(chunkParagraphs(['a', 'b'], 100)).toEqual(['a\n\nb']);
  });

  test('breaks between paragraphs before the limit', () => {
    expect(chunkParagraphs(['aaaa', 'bbbb', 'cc'], 10)).toEqual([
      'aaaa\n\nbbbb',
      'cc',
    ]);
  });

  test('splits a paragraph longer than the limit', () => {
    const chunks = chunkParagraphs(['x'.repeat(25)], 10);
    expect(chunks).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
  });

  test('never exceeds the limit and keeps all the text', () => {
    const paragraphs = ['one two', 'x'.repeat(33), '', 'three', 'y'.repeat(9)];
    const chunks = chunkParagraphs(paragraphs, 12);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(12);
    expect(chunks.join('').replaceAll('\n', '')).toBe(paragraphs.join(''));
  });

  test('returns one empty chunk when there is no transcript', () => {
    expect(chunkParagraphs([], 10)).toEqual(['']);
    expect(chunkParagraphs([''], 10)).toEqual(['']);
  });
});

describe('charsPerToken', () => {
  test('English uses the default ratio', () => {
    expect(charsPerToken('Grace and peace to you.')).toBeCloseTo(3.8);
  });

  test('Korean is sized well under one character per token', () => {
    expect(charsPerToken('하나님은 사랑이시라 '.repeat(50))).toBeLessThan(1);
  });
});

describe('isFileScreened', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 11, n));
  const upload = {
    createdAt: day(1),
    uploadFinalizedAt: day(2),
    metadataEditedAt: null,
  };

  test('a screen since the file was uploaded', () => {
    const screen = { screenedAt: day(3), transcriptScreenedAt: day(3) };
    expect(isFileScreened(screen, upload)).toBe(true);
    // One from before that was recorded, or of an upload without a time.
    expect(
      isFileScreened({ ...screen, transcriptScreenedAt: null }, upload),
    ).toBe(true);
    expect(isFileScreened(screen, { ...upload, uploadFinalizedAt: null })).toBe(
      true,
    );
  });

  test('not once the file was replaced, whatever an edit screened since', () => {
    expect(
      isFileScreened(
        { screenedAt: day(6), transcriptScreenedAt: day(3) },
        { ...upload, uploadFinalizedAt: day(5) },
      ),
    ).toBe(false);
  });

  test('not when an edit was never screened', () => {
    expect(
      isFileScreened(
        { screenedAt: day(3), transcriptScreenedAt: day(3) },
        { ...upload, metadataEditedAt: day(4) },
      ),
    ).toBe(false);
  });
});
