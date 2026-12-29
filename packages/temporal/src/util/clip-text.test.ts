import { expect, test } from 'vitest';

import { clipText } from './clip-text';

test('never ends in half an emoji, or keeps a null byte', () => {
  expect(clipText('ab🙏c', 3)).toBe('ab');
  expect(clipText('ab🙏c', 4)).toBe('ab🙏');
  expect(clipText('a\ud83d… 🙏 \ude4f', 20)).toBe('a… 🙏 ');
  expect(clipText('a\0b', 5)).toBe('ab');
});
