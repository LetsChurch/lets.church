import { describe, expect, test } from 'vitest';

import {
  buildStoryboardVtt,
  countSampledFrames,
  isStoryboardSheet,
  lowestVideoVariant,
  playlistDuration,
  playlistFiles,
  storyboardFrameCount,
  storyboardFilters,
  storyboardFrameSize,
  storyboardInterval,
  storyboardSheetName,
} from './storyboard';

describe('storyboardInterval', () => {
  test('samples every 5 seconds for up to an hour', () => {
    expect(storyboardInterval(552)).toBe(5);
    expect(storyboardInterval(3600)).toBe(5);
  });

  test('stretches the interval so long uploads stay at ~720 frames', () => {
    expect(storyboardInterval(7105)).toBe(10);
    expect(storyboardInterval(8615)).toBe(12);
    expect(storyboardFrameCount(8615, 12)).toBeLessThanOrEqual(720);
  });

  test('falls back to the minimum for unknown durations', () => {
    expect(storyboardInterval(0)).toBe(5);
    expect(storyboardInterval(Number.NaN)).toBe(5);
  });
});

describe('storyboardFrameCount', () => {
  // Matches what ffmpeg 7's fps=1/5 filter actually emits for these lengths.
  test('rounds to the nearest frame like ffmpeg, half up', () => {
    expect(storyboardFrameCount(552, 5)).toBe(110);
    expect(storyboardFrameCount(127, 5)).toBe(25);
    expect(storyboardFrameCount(12.5, 5)).toBe(3);
    expect(storyboardFrameCount(11, 5)).toBe(2);
    expect(storyboardFrameCount(7.6, 5)).toBe(2);
    expect(storyboardFrameCount(7.4, 5)).toBe(1);
  });

  test('gives clips under half an interval no frames', () => {
    expect(storyboardFrameCount(2, 5)).toBe(0);
    expect(storyboardFrameCount(0, 5)).toBe(0);
  });
});

describe('lowestVideoVariant', () => {
  test('picks the lowest-bandwidth video variant', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",DEFAULT=YES,URI="AUDIO.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2992000,RESOLUTION=1280x720,CODECS="avc1.64001f",AUDIO="audio"',
      'VIDEO_720P.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,CODECS="avc1.64001e",AUDIO="audio"',
      'VIDEO_480P.m3u8',
    ].join('\n');
    expect(lowestVideoVariant(master)).toBe('VIDEO_480P.m3u8');
  });

  test('ignores audio-only variants', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"',
      'AUDIO.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=4392000,RESOLUTION=1280x720',
      'VIDEO_720P.m3u8',
    ].join('\n');
    expect(lowestVideoVariant(master)).toBe('VIDEO_720P.m3u8');
  });

  test('returns null without video', () => {
    expect(lowestVideoVariant('#EXTM3U\n')).toBeNull();
  });
});

describe('playlistDuration', () => {
  test('sums segment durations', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:8',
      '#EXTINF:8.063997,',
      'VIDEO_720P_0000.m4s',
      '#EXTINF:7.5,',
      'VIDEO_720P_0001.m4s',
      '#EXT-X-ENDLIST',
    ].join('\n');
    expect(playlistDuration(playlist)).toBeCloseTo(15.563997);
  });
});

describe('playlistFiles', () => {
  test('lists the init segment and media segments in order', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-MAP:URI="VIDEO_480P_init.mp4"',
      '#EXTINF:8.0,',
      'VIDEO_480P_0000.m4s',
      '#EXTINF:8.0,',
      'VIDEO_480P_0001.m4s',
      '#EXT-X-ENDLIST',
    ].join('\n');
    expect(playlistFiles(playlist)).toEqual([
      'VIDEO_480P_init.mp4',
      'VIDEO_480P_0000.m4s',
      'VIDEO_480P_0001.m4s',
    ]);
  });
});

describe('buildStoryboardVtt', () => {
  test('maps each interval to its sprite cell, rolling over to the next sheet', () => {
    const vtt = buildStoryboardVtt({
      durationSeconds: 507,
      interval: 5,
      frameWidth: 320,
      frameHeight: 180,
    });
    const lines = vtt.split('\n');
    expect(lines[0]).toBe('WEBVTT');
    // First frame: top-left of the first sheet.
    expect(lines.slice(2, 4)).toEqual([
      '00:00:00.000 --> 00:00:05.000',
      'storyboard_001.jpg#xywh=0,0,320,180',
    ]);
    // Frame 6 (at 25s): first column, second row, past the 4px gutter.
    expect(vtt).toContain(
      '00:00:25.000 --> 00:00:30.000\nstoryboard_001.jpg#xywh=0,184,320,180',
    );
    // Frame 26 starts the second sheet.
    expect(vtt).toContain(
      '00:02:05.000 --> 00:02:10.000\nstoryboard_002.jpg#xywh=0,0,320,180',
    );
    // 507s is 101 frames (101.4 rounds down); the last one covers the rest.
    expect(vtt.trimEnd().split('\n').slice(-2)).toEqual([
      '00:08:20.000 --> 00:08:27.000',
      'storyboard_005.jpg#xywh=0,0,320,180',
    ]);
  });

  test('only points at frames that exist', () => {
    // 127s: 25 frames fill exactly one sheet; no cue may reach a second.
    const vtt = buildStoryboardVtt({
      durationSeconds: 127,
      interval: 5,
      frameWidth: 320,
      frameHeight: 180,
    });
    expect(vtt).not.toContain('storyboard_002.jpg');
    expect(vtt.trimEnd().split('\n').slice(-2)).toEqual([
      '00:02:00.000 --> 00:02:07.000',
      'storyboard_001.jpg#xywh=1296,736,320,180',
    ]);
  });

  test('finds the frame size inside a padded sheet', () => {
    // 5 cells of 320x180 with a 4px gutter between them.
    expect(storyboardFrameSize(1616, 916)).toEqual({ width: 320, height: 180 });
  });

  test('never ends a cue before it starts', () => {
    // ffmpeg can emit one frame more than expected; the extra last frame
    // starts at the duration, so it gets a full interval.
    const vtt = buildStoryboardVtt({
      durationSeconds: 124,
      interval: 5,
      frameWidth: 320,
      frameHeight: 180,
      frames: 26,
    });
    expect(vtt.trimEnd().split('\n').slice(-2)).toEqual([
      '00:02:05.000 --> 00:02:10.000',
      'storyboard_002.jpg#xywh=0,0,320,180',
    ]);
  });

  test('names sheets from 001', () => {
    expect(storyboardSheetName(0)).toBe('storyboard_001.jpg');
    expect(storyboardSheetName(11)).toBe('storyboard_012.jpg');
  });
});

describe('countSampledFrames', () => {
  test("counts showinfo's per-frame lines, even mid-line", () => {
    const stderr = [
      '[Parsed_showinfo_1 @ 0xaaaaf6992200] config in time_base: 5/1, frame_rate: 1/5',
      '[Parsed_showinfo_1 @ 0xaaaaf6992200] n:   0 pts:      0 pts_time:0       pos:       -1',
      'frame=    1 fps=0.0 q=-0.0 size=N/A time=00:00:05.00 bitrate=N/A speed=3.3e+03x    [Parsed_showinfo_1 @ 0xaaaaf6992200] n:   1 pts:      1 pts_time:5',
    ].join('\n');
    expect(countSampledFrames(stderr)).toBe(2);
    expect(countSampledFrames('')).toBe(0);
  });
});

describe('isStoryboardSheet', () => {
  test('matches sprite sheets only', () => {
    expect(isStoryboardSheet('storyboard_001.jpg')).toBe(true);
    expect(isStoryboardSheet('storyboard_120.jpg')).toBe(true);
    expect(isStoryboardSheet('storyboard.vtt')).toBe(false);
    expect(isStoryboardSheet('thumbnail_001.jpg')).toBe(false);
  });
});

describe('storyboardFilters', () => {
  test('samples, sizes by display aspect, and tiles', () => {
    expect(storyboardFilters(5)).toBe(
      'fps=1/5,showinfo,scale=w=320:h=trunc(320/dar/2)*2,setsar=1,tile=5x5:padding=4',
    );
  });
});
