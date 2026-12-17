import { expect, it, vi } from 'vitest';

vi.mock('@letschurch/db', () => ({ db: {}, UploadDownload: {} }));

import { isDownloadBot } from './record-download';

it.each([
  'AntennaPod/3.4.0',
  'Overcast/3.0 (+http://overcast.fm/; iOS podcast app)',
  'PodcastAddict/v5 (+https://podcastaddict.com/; Android podcast app)',
  'Pocket Casts',
  'okhttp/4.9.3',
  'AppleCoreMedia/1.0.0.21F90 (iPhone; U; CPU OS 17_5_1 like Mac OS X; en_us)',
])('counts a podcast app: %s', (userAgent) => {
  expect(isDownloadBot(userAgent, 'PODCAST')).toBe(false);
});

it.each(['Googlebot/2.1', 'iTMS', 'FeedFetcher-Google', 'curl/8.0', null])(
  'ignores %s',
  (userAgent) => {
    expect(isDownloadBot(userAgent, 'PODCAST')).toBe(true);
  },
);

it('uses the general list for downloads from the site', () => {
  expect(isDownloadBot('okhttp/4.9.3', 'AUDIO')).toBe(true);
});
