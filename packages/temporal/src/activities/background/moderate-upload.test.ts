import { describe, expect, test, vi } from 'vitest';

vi.mock('@letschurch/db', () => ({ db: {} }));
vi.mock('../../util/llm', () => ({
  createChatCompletionTracked: vi.fn(),
  startLlmCall: vi.fn(),
  completeLlmCall: vi.fn(),
  MODERATION_MODEL: 'openai/test',
  SUMMARY_FALLBACK_MODEL: null,
}));

import { charsPerToken, chunkParagraphs } from './moderate-upload';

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
