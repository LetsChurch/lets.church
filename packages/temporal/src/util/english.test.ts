import { expect, test } from 'vitest';

import { isInBible, phrase, sermonsWith } from './english';

test('finds the wording of a Bible, whatever its punctuation', () => {
  expect(isInBible(phrase('In the beginning, God created'))).toBe(true);
  expect(isInBible(phrase('In the beginning God baked'))).toBe(false);
  // The KJV's "shewed" as it's read.
  expect(isInBible(phrase('the pattern showed to thee'))).toBe(true);
});

test('knows how usual words are in sermons', () => {
  expect(sermonsWith(phrase('Jesus'))).toBeGreaterThan(10_000);
  expect(sermonsWith('fiery darts')).toBeGreaterThan(20);
  expect(sermonsWith('fiery guard')).toBe(0);
  expect(sermonsWith('')).toBe(0);
  // Before the first line and after the last one.
  expect(sermonsWith('!')).toBe(0);
  expect(sermonsWith('\u{10ffff}')).toBe(0);
  // As rare as their rarest three.
  const long = sermonsWith('in the name of the father');
  expect(long).toBeGreaterThan(0);
  expect(long).toBeLessThanOrEqual(sermonsWith('name of the'));
  expect(sermonsWith('in the name of the fiery guard')).toBe(0);
});
