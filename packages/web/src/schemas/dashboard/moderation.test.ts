import { describe, expect, test } from 'vitest';

import { moderationSearchSchema } from './moderation';

describe('moderation page search params', () => {
  test('keeps valid filters and trims the query', () => {
    expect(
      moderationSearchSchema.parse({
        kind: 'comments',
        status: 'CLEAR',
        page: 2,
        q: '  grace ',
        screen: 'reject',
        llm: 'none',
        area: 'prosperity',
        channel: '6b1f0c3e-6c0b-4c55-9d2c-0d6a5d1f7a10',
        visibility: 'PUBLIC',
        sort: 'screen',
        dir: 'desc',
      }),
    ).toEqual({
      kind: 'comments',
      status: 'CLEAR',
      page: 2,
      q: 'grace',
      screen: 'reject',
      llm: 'none',
      area: 'prosperity',
      channel: '6b1f0c3e-6c0b-4c55-9d2c-0d6a5d1f7a10',
      visibility: 'PUBLIC',
      sort: 'screen',
      dir: 'desc',
    });
  });

  test('drops invalid params and keeps the rest', () => {
    const parsed = moderationSearchSchema.parse({
      kind: 'nope',
      status: 'nope',
      page: 0,
      q: '   ',
      screen: 'none',
      area: 'x'.repeat(65),
      channel: 'grace-church',
      sort: 'password',
      dir: 'asc',
    });
    expect(Object.entries(parsed).filter(([, v]) => v !== undefined)).toEqual([
      ['dir', 'asc'],
    ]);
  });

  test('reads a numeric query as text', () => {
    expect(moderationSearchSchema.parse({ q: 2026 }).q).toBe('2026');
  });
});
