import { afterEach, expect, test, vi } from 'vitest';

import { createChannelSchema, updateChannelSchema } from './channel';
import { createChurchSchema } from './church';

afterEach(() => vi.unstubAllGlobals());

const channel = {
  name: 'Grace',
  slug: '',
  description: '',
  visibility: 'PUBLIC',
};

test('blank links are fine, in browsers without URL.parse too', () => {
  class OldUrl extends URL {}
  Object.defineProperty(OldUrl, 'parse', { value: undefined });
  vi.stubGlobal('URL', OldUrl);
  const blank = { websiteUrl: '', xUrl: '', reviewerNotes: '' };
  expect(createChannelSchema.safeParse({ ...channel, ...blank }).success).toBe(
    true,
  );
  expect(
    createChurchSchema.safeParse({ name: 'Grace', ...blank }).success,
  ).toBe(true);
});

test.each([
  'javascript:alert(1)',
  'https://pastor@gmail.com',
  'grace.org',
  `https://a.org/${'a'.repeat(2_000)}`,
])('refuses %s', (url) => {
  expect(
    createChannelSchema.safeParse({ ...channel, websiteUrl: url }).success,
  ).toBe(false);
  expect(
    createChurchSchema.safeParse({ name: 'Grace', facebookUrl: url }).success,
  ).toBe(false);
});

test('editing still accepts a link saved before the rules got stricter', () => {
  const result = updateChannelSchema.safeParse({
    ...channel,
    slug: 'grace',
    channelId: '11111111-1111-4111-8111-111111111111',
    websiteUrl: 'https://pastor@gmail.com',
  });
  expect(result.error?.issues ?? []).toEqual([]);
});

test('saves a name without the space a phone keyboard adds', () => {
  const name = (value: string) =>
    createChannelSchema.shape.name.safeParse(value);
  expect(name('Grace Church ').data).toBe('Grace Church');
  expect(name('  ').success).toBe(false);
});
