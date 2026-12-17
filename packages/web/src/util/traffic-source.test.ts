import { describe, expect, it } from 'vitest';

import { classifyTraffic, visitOriginSchema } from './traffic-source';
import { getVisitOrigin } from './visit-origin';

const from = (referrerHost: string | null) =>
  classifyTraffic('WEBSITE', { referrerHost }).trafficSource;

describe('classifyTraffic', () => {
  it.each([
    ['www.google.com', 'SEARCH_ENGINE'],
    ['www.google.co.uk', 'SEARCH_ENGINE'],
    ['duckduckgo.com', 'SEARCH_ENGINE'],
    ['search.yahoo.com', 'SEARCH_ENGINE'],
    ['uk.search.yahoo.com', 'SEARCH_ENGINE'],
    // Where Yahoo's results link through.
    ['r.search.yahoo.com', 'SEARCH_ENGINE'],
    ['cn.bing.com', 'SEARCH_ENGINE'],
    ['m.baidu.com', 'SEARCH_ENGINE'],
    ['yandex.com.tr', 'SEARCH_ENGINE'],
    ['www.ecosia.org', 'SEARCH_ENGINE'],
    ['com.google.android.googlequicksearchbox', 'SEARCH_ENGINE'],
    ['mail.google.com', 'EXTERNAL'],
    ['chat.google.com', 'EXTERNAL'],
    ['com.google.android.gm', 'EXTERNAL'],
    ['mail.yahoo.com', 'EXTERNAL'],
    ['mail.yandex.ru', 'EXTERNAL'],
    ['l.facebook.com', 'SOCIAL'],
    ['t.co', 'SOCIAL'],
    ['notx.com', 'EXTERNAL'],
    ['gracechurch.org', 'EXTERNAL'],
    [null, 'DIRECT'],
  ])('%s is %s', (host, expected) => {
    expect(from(host)).toBe(expected);
  });

  it('keeps the site an embed is on', () => {
    expect(
      classifyTraffic('EMBED', { referrerHost: 'www.GraceChurch.org' }),
    ).toEqual({ trafficSource: 'EMBED', referrerHost: 'gracechurch.org' });
  });

  it('copes with older pages that send nothing', () => {
    expect(classifyTraffic('WEBSITE', undefined).trafficSource).toBe('DIRECT');
  });
});

describe('getVisitOrigin', () => {
  const origin = 'https://lets.church';
  const base = { previousUrl: null, referrer: '', origin, hash: '' };

  it('prefers the page before this one over the original referrer', () => {
    expect(
      getVisitOrigin({
        ...base,
        previousUrl: '/search?q=grace',
        referrer: 'https://www.google.com/',
        hash: '#t=754',
      }),
    ).toEqual({ internal: 'SEARCH', startSecond: 754 });
  });

  it.each([
    ['#t=754', 754],
    ['#t=754.5', 754],
    ['#t=754&resume', null],
    ['', null],
  ])('%s starts at %s', (hash, startSecond) => {
    expect(getVisitOrigin({ ...base, hash }).startSecond).toBe(startSecond);
  });

  it('recognizes a search result opened in a new tab', () => {
    expect(
      getVisitOrigin({ ...base, referrer: `${origin}/search?q=grace` }),
    ).toEqual({ internal: 'SEARCH', startSecond: null });
  });

  it.each([
    ['/dig-deeper', 'SEARCH'],
    ['/search?bibleRefs=%5B%22John.3.16%22%5D', 'SEARCH'],
    // Trending videos.
    ['/search', 'OTHER'],
    ['/search?q=&sort=relevance&dateRange=all-time', 'OTHER'],
    ['/embed/channel/grace', 'EMBED'],
    ['/searching', 'OTHER'],
    ['/media/abc', 'OTHER'],
  ])('%s is %s', (path, internal) => {
    expect(getVisitOrigin({ ...base, referrer: origin + path }).internal).toBe(
      internal,
    );
  });

  it('sends only the hostname of another site', () => {
    expect(
      getVisitOrigin({
        ...base,
        referrer: 'https://www.google.com/search?q=something+private',
      }),
    ).toEqual({ referrerHost: 'www.google.com', startSecond: null });
  });

  it('always sends something the server accepts', () => {
    for (const referrer of [
      '',
      'nonsense',
      'http://[::1]:3000/',
      'android-app://com.google.android.gm/',
      'about:blank',
    ]) {
      for (const hash of ['', '#t=99999', '#t=1.5', '#other']) {
        const sent = getVisitOrigin({ ...base, referrer, hash });
        expect(visitOriginSchema.safeParse(sent).success).toBe(true);
      }
    }
  });
});
