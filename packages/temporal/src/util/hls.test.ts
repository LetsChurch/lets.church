import { describe, expect, test } from 'vitest';

import {
  collectReferencedHlsKeys,
  resolveHlsKey,
  unversionPlaylistUris,
  versionPlaylistUris,
} from './hls';

const MASTER = [
  '#EXTM3U',
  '#EXT-X-VERSION:6',
  '',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="AUDIO.m3u8"',
  '',
  '#EXT-X-STREAM-INF:BANDWIDTH=2292000,RESOLUTION=960x540,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio"',
  'VIDEO_480P.m3u8',
].join('\n');

const MEDIA = [
  '#EXTM3U',
  '#EXT-X-TARGETDURATION:7',
  '#EXT-X-MAP:URI="VIDEO_480P_init.mp4"',
  '#EXTINF:7.000000,',
  'VIDEO_480P_0000.m4s',
  '#EXTINF:3.500000,',
  'VIDEO_480P_0001.m4s',
  '#EXT-X-ENDLIST',
  '',
].join('\n');

describe('versionPlaylistUris', () => {
  test('versions every URI in a master playlist and nothing else', () => {
    expect(versionPlaylistUris(MASTER, 'abc')).toBe(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        '',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="AUDIO.m3u8?v=abc"',
        '',
        '#EXT-X-STREAM-INF:BANDWIDTH=2292000,RESOLUTION=960x540,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio"',
        'VIDEO_480P.m3u8?v=abc',
      ].join('\n'),
    );
  });

  test('versions the init segment and media segments', () => {
    const versioned = versionPlaylistUris(MEDIA, 'abc');
    expect(versioned).toContain('#EXT-X-MAP:URI="VIDEO_480P_init.mp4?v=abc"');
    expect(versioned).toContain('\nVIDEO_480P_0000.m4s?v=abc\n');
    expect(versioned).toContain('\n#EXTINF:3.500000,\n');
    expect(versioned.endsWith('#EXT-X-ENDLIST\n')).toBe(true);
  });

  test('replaces an earlier version rather than stacking them', () => {
    expect(versionPlaylistUris(versionPlaylistUris(MEDIA, 'old'), 'new')).toBe(
      versionPlaylistUris(MEDIA, 'new'),
    );
  });

  test('round-trips through unversionPlaylistUris', () => {
    expect(unversionPlaylistUris(versionPlaylistUris(MASTER, 'abc'))).toBe(
      MASTER,
    );
    expect(unversionPlaylistUris(versionPlaylistUris(MEDIA, 'abc'))).toBe(
      MEDIA,
    );
  });
});

describe('resolveHlsKey', () => {
  test('ignores the query string', () => {
    expect(resolveHlsKey('id/master.m3u8', 'VIDEO_480P.m3u8?v=abc')).toBe(
      'id/VIDEO_480P.m3u8',
    );
  });
});

describe('collectReferencedHlsKeys', () => {
  test('follows versioned playlists to the files they name', async () => {
    const files: Record<string, string> = {
      'id/master.m3u8': versionPlaylistUris(MASTER, 'abc'),
      'id/VIDEO_480P.m3u8': versionPlaylistUris(MEDIA, 'abc'),
      'id/AUDIO.m3u8': '#EXTM3U\nAUDIO_0000.m4s?v=abc\n',
    };
    const { referenced, broken } = await collectReferencedHlsKeys(
      'id/master.m3u8',
      new Set(Object.keys(files)),
      async (key) => files[key] ?? '',
    );
    expect(broken).toEqual([]);
    expect([...referenced].sort()).toEqual([
      'id/AUDIO.m3u8',
      'id/AUDIO_0000.m4s',
      'id/VIDEO_480P.m3u8',
      'id/VIDEO_480P_0000.m4s',
      'id/VIDEO_480P_0001.m4s',
      'id/VIDEO_480P_init.mp4',
      'id/master.m3u8',
    ]);
  });
});
