import { describe, expect, it } from 'vitest';

import { idTranslator } from '@/schemas/common';

import {
  buildMediaOEmbed,
  oEmbedDiscoveryHref,
  oEmbedSize,
  parseOEmbedDimension,
  parseOEmbedMediaUrl,
} from './oembed';

const SITE = 'https://lets.church';
const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const SHORT = idTranslator.fromUUID(UUID);

describe('parseOEmbedMediaUrl', () => {
  it('accepts watch and embed URLs by short or full id', () => {
    expect(parseOEmbedMediaUrl(`${SITE}/media/${SHORT}`, SITE)).toBe(UUID);
    expect(parseOEmbedMediaUrl(`${SITE}/media/${UUID}`, SITE)).toBe(UUID);
    expect(parseOEmbedMediaUrl(`${SITE}/embed/media/${SHORT}`, SITE)).toBe(
      UUID,
    );
    expect(
      parseOEmbedMediaUrl(`https://www.lets.church/media/${SHORT}/`, SITE),
    ).toBe(UUID);
  });

  it('ignores query strings and fragments', () => {
    expect(
      parseOEmbedMediaUrl(`${SITE}/media/${SHORT}?list=abc#t=30`, SITE),
    ).toBe(UUID);
  });

  it('rejects other hosts, schemes, paths and bad ids', () => {
    expect(parseOEmbedMediaUrl(`https://evil.com/media/${SHORT}`, SITE)).toBe(
      null,
    );
    expect(
      parseOEmbedMediaUrl(`https://lets.church.evil.com/media/${SHORT}`, SITE),
    ).toBe(null);
    expect(parseOEmbedMediaUrl(`javascript:alert(1)`, SITE)).toBe(null);
    expect(parseOEmbedMediaUrl(`${SITE}/channel/foo`, SITE)).toBe(null);
    expect(parseOEmbedMediaUrl(`${SITE}/media/${SHORT}/extra`, SITE)).toBe(
      null,
    );
    expect(parseOEmbedMediaUrl(`${SITE}/media/not-an-id!`, SITE)).toBe(null);
    expect(parseOEmbedMediaUrl(`${SITE}/media/%E`, SITE)).toBe(null);
    expect(parseOEmbedMediaUrl('not a url', SITE)).toBe(null);
  });
});

describe('parseOEmbedDimension', () => {
  it('parses positive integers and treats absence as null', () => {
    expect(parseOEmbedDimension(null)).toBe(null);
    expect(parseOEmbedDimension('')).toBe(null);
    expect(parseOEmbedDimension('480')).toBe(480);
  });

  it('rejects junk, zero and huge values', () => {
    expect(parseOEmbedDimension('0')).toBe('invalid');
    expect(parseOEmbedDimension('-5')).toBe('invalid');
    expect(parseOEmbedDimension('12.5')).toBe('invalid');
    expect(parseOEmbedDimension('1e9')).toBe('invalid');
    expect(parseOEmbedDimension('12345678')).toBe('invalid');
  });
});

describe('oEmbedSize', () => {
  const video = { kind: 'video' as const, mediaWidth: 1920, mediaHeight: 1080 };

  it('defaults to 640 wide at the media aspect ratio', () => {
    expect(oEmbedSize({ ...video, maxWidth: null, maxHeight: null })).toEqual({
      width: 640,
      height: 360,
    });
  });

  it('falls back to 16:9 without dimensions', () => {
    expect(
      oEmbedSize({
        kind: 'video',
        mediaWidth: null,
        mediaHeight: null,
        maxWidth: 320,
        maxHeight: null,
      }),
    ).toEqual({ width: 320, height: 180 });
  });

  it('fits inside maxwidth and maxheight', () => {
    expect(oEmbedSize({ ...video, maxWidth: 1000, maxHeight: 200 })).toEqual({
      width: 356,
      height: 200,
    });
    expect(oEmbedSize({ ...video, maxWidth: 50, maxHeight: null })).toEqual({
      width: 50,
      height: 28,
    });
  });

  it('keeps the aspect ratio when the size cap binds', () => {
    expect(
      oEmbedSize({
        kind: 'video',
        mediaWidth: 1080,
        mediaHeight: 1920,
        maxWidth: 4096,
        maxHeight: null,
      }),
    ).toEqual({ width: 2304, height: 4096 });
  });

  it('caps absurd sizes', () => {
    expect(
      oEmbedSize({ ...video, maxWidth: 999999, maxHeight: null }).width,
    ).toBe(4096);
  });

  it('gives audio a fixed-height strip', () => {
    expect(
      oEmbedSize({
        kind: 'audio',
        mediaWidth: null,
        mediaHeight: null,
        maxWidth: 500,
        maxHeight: null,
      }),
    ).toEqual({ width: 500, height: 150 });
  });
});

describe('buildMediaOEmbed', () => {
  const media = {
    id: SHORT,
    title: 'Grace "&" <Truth>',
    width: 1920,
    height: 1080,
    hasVideo: true,
    thumbnailUrl: 'https://img.example/og.jpg',
    channel: { name: 'First Church', slug: 'first-church' },
  };

  it('builds a video response around the embed player', () => {
    const res = buildMediaOEmbed({
      media,
      siteUrl: SITE,
      maxWidth: null,
      maxHeight: null,
    });
    expect(res).toMatchObject({
      version: '1.0',
      type: 'video',
      title: 'Grace "&" <Truth>',
      author_name: 'First Church',
      author_url: `${SITE}/channel/first-church`,
      provider_name: "Let's Church",
      provider_url: SITE,
      thumbnail_url: 'https://img.example/og.jpg',
      thumbnail_width: 1280,
      thumbnail_height: 720,
      width: 640,
      height: 360,
    });
    expect(res.html).toContain(`src="${SITE}/embed/media/${SHORT}?type=video"`);
    expect(res.html).toContain('width="640" height="360"');
  });

  it('escapes the title inside the HTML', () => {
    const { html } = buildMediaOEmbed({
      media,
      siteUrl: SITE,
      maxWidth: null,
      maxHeight: null,
    });
    expect(html).toContain('title="Grace &quot;&amp;&quot; &lt;Truth&gt;"');
    expect(html).not.toContain('<Truth>');
  });

  it('returns a rich audio player for audio-only media', () => {
    const res = buildMediaOEmbed({
      media: { ...media, hasVideo: false, width: null, height: null },
      siteUrl: SITE,
      maxWidth: null,
      maxHeight: null,
    });
    expect(res.type).toBe('rich');
    expect(res.height).toBe(150);
    expect(res.html).toContain('?type=audio');
  });

  it('includes the full-size thumbnail even under a small maxwidth', () => {
    const res = buildMediaOEmbed({
      media,
      siteUrl: SITE,
      maxWidth: 320,
      maxHeight: 200,
    });
    expect(res).toMatchObject({
      width: 320,
      thumbnail_url: 'https://img.example/og.jpg',
      thumbnail_width: 1280,
      thumbnail_height: 720,
    });
  });

  it('omits title and thumbnail when missing', () => {
    const res = buildMediaOEmbed({
      media: { ...media, title: null, thumbnailUrl: null },
      siteUrl: SITE,
      maxWidth: null,
      maxHeight: null,
    });
    expect(res).not.toHaveProperty('title');
    expect(res).not.toHaveProperty('thumbnail_url');
  });
});

describe('oEmbedDiscoveryHref', () => {
  it('encodes the media URL', () => {
    expect(oEmbedDiscoveryHref(SITE, `${SITE}/media/${SHORT}`)).toBe(
      `${SITE}/oembed?url=${encodeURIComponent(`${SITE}/media/${SHORT}`)}&format=json`,
    );
  });
});
