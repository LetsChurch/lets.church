import { expect, test } from 'vitest';

import type { ApprovalReport } from '../util/approval-report';
import { createSeenSources, keepSeenSources, sourceKey } from './sources';

test('one key per page, however it is written', () => {
  const key = sourceKey('https://a.org/about');
  expect(sourceKey('http://www.A.org/about/?utm_source=x#top')).toBe(key);
  expect(sourceKey('https://a.org/other')).not.toBe(key);
  expect(sourceKey('https://a.org/about?id=2')).not.toBe(key);
  expect(sourceKey('https://a.org/p?ids=1,2&utm_source=x')).toBe(
    sourceKey('https://a.org/p?ids=1,2'),
  );
  expect(sourceKey('javascript:alert(1)')).toBeNull();
  expect(sourceKey('nonsense')).toBeNull();
});

test('finds a URL as it was first seen, without what was added to it', () => {
  const seen = createSeenSources();
  seen.add('https://a.org/about');
  expect(seen.find('https://www.a.org/about/?utm_source=secret')).toBe(
    'https://a.org/about',
  );
  expect(seen.find('https://a.org/about?q=secret')).toBeNull();
  // The applicant's spelling may not work, so a later one can be asked for.
  seen.add('https://www.a.org/about');
  expect(seen.find('https://www.a.org/about')).toBe('https://www.a.org/about');
  expect(seen.find('https://a.org/about#x')).toBe('https://a.org/about');
});

test('drops sources and links the research never saw, but keeps findings', () => {
  const seen = createSeenSources();
  seen.add('https://a.org/about');
  const finding = {
    status: 'CONFIRMED' as const,
    detail: 'x'.repeat(2_000),
    sourceUrls: [
      'https://a.org/about/',
      'https://a.org/about?utm_x=PRIVATE',
      'https://x:PRIVATE@a.org/about#PRIVATE',
      'https://made-up.org',
    ],
  };
  const report: ApprovalReport = {
    summary: 'ok',
    verdict: 'LOOKS_GOOD',
    ministry: finding,
    submitter: finding,
    beliefs: { detail: 'b', sourceUrls: ['https://made-up.org'] },
    links: [
      { label: 'Site', url: 'https://a.org/about', belongs: 'YES', note: '' },
      { label: 'Fake', url: 'https://made-up.org', belongs: 'YES', note: '' },
    ],
    leaders: [],
    concerns: [{ detail: 'c', sourceUrls: ['https://made-up.org'] }],
    couldNotCheck: [],
  };
  const kept = keepSeenSources(report, seen);
  expect(kept.ministry.sourceUrls).toEqual(['https://a.org/about']);
  expect(kept.ministry.detail.length).toBeLessThanOrEqual(800);
  expect(kept.beliefs).toEqual({ detail: 'b', sourceUrls: [] });
  expect(kept.links.map((l) => l.label)).toEqual(['Site']);
  expect(kept.concerns).toEqual([{ detail: 'c', sourceUrls: [] }]);
});
