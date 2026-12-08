import { IncomingIdSchema, OutgoingIdSchema } from '@/schemas/common';
import { escapeHtml } from '@/util/html-escape';
import { thumbnailFeatured } from '@/util/image-sizes';

// oEmbed (https://oembed.com) provider helpers. Pure (no DB, no env) so the
// URL matching, sizing and HTML building are unit-testable; the /oembed route
// does the lookup and visibility check.

export const OEMBED_PROVIDER_NAME = "Let's Church";

// Width used when the consumer gives no maxwidth, and the ceiling we clamp
// consumer-supplied sizes to (principle 6: bound client quantities). There is
// no floor beyond 1px: the spec forbids exceeding maxwidth/maxheight.
export const OEMBED_DEFAULT_WIDTH = 640;
const MAX_SIZE = 4096;
// Matches the Share dialog's audio embed, a fixed-height waveform strip.
export const OEMBED_AUDIO_HEIGHT = 150;
// Seconds consumers (and the HTTP cache) may keep a response. Short, so media
// made private or a channel unapproved stops being described within the hour.
export const OEMBED_CACHE_AGE = 3600;

/**
 * Resolve the media id (full lowercase UUID) a consumer's `url` points at, or
 * null when it isn't one of our media URLs. Accepts the watch page
 * (`/media/<id>`) and the player (`/embed/media/<id>`), by short or full id, on
 * our own host (or its `www.` form). Query strings and fragments are ignored.
 */
export function parseOEmbedMediaUrl(
  rawUrl: string,
  siteUrl: string,
): string | null {
  let url: URL;
  let site: URL;
  try {
    url = new URL(rawUrl);
    site = new URL(siteUrl);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const siteHost = site.hostname.toLowerCase();
  if (host !== siteHost && host !== `www.${siteHost}`) {
    return null;
  }

  const match = /^\/(?:embed\/)?media\/([^/]+)\/?$/.exec(url.pathname);
  if (!match?.[1]) {
    return null;
  }

  let segment: string;
  try {
    segment = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const parsed = IncomingIdSchema.safeParse(segment);
  return parsed.success ? parsed.data : null;
}

/** Parse an optional positive-integer `maxwidth`/`maxheight` parameter. */
export function parseOEmbedDimension(
  value: string | null,
): number | null | 'invalid' {
  if (value === null || value === '') {
    return null;
  }
  if (!/^\d{1,6}$/.test(value)) {
    return 'invalid';
  }
  const n = Number(value);
  return n > 0 ? n : 'invalid';
}

const clamp = (n: number) => Math.min(MAX_SIZE, Math.max(1, Math.round(n)));

/**
 * The embed's pixel size: video keeps the media's aspect ratio and fits inside
 * maxwidth × maxheight (and the MAX_SIZE cap); audio is a fixed-height strip as
 * wide as allowed.
 */
export function oEmbedSize({
  kind,
  mediaWidth,
  mediaHeight,
  maxWidth,
  maxHeight,
}: {
  kind: 'video' | 'audio';
  mediaWidth: number | null;
  mediaHeight: number | null;
  maxWidth: number | null;
  maxHeight: number | null;
}): { width: number; height: number } {
  const boundW = Math.min(maxWidth ?? OEMBED_DEFAULT_WIDTH, MAX_SIZE);
  const boundH = Math.min(maxHeight ?? Infinity, MAX_SIZE);

  if (kind === 'audio') {
    return {
      width: clamp(boundW),
      height: clamp(Math.min(OEMBED_AUDIO_HEIGHT, boundH)),
    };
  }

  const ratio =
    mediaWidth && mediaHeight && mediaWidth > 0 && mediaHeight > 0
      ? mediaWidth / mediaHeight
      : 16 / 9;
  // Largest box with this ratio that fits both bounds.
  const width = Math.min(boundW, boundH * ratio);
  return { width: clamp(width), height: clamp(width / ratio) };
}

export type OEmbedMedia = {
  id: string;
  title: string | null;
  width: number | null;
  height: number | null;
  hasVideo: boolean;
  thumbnailUrl: string | null;
  channel: { name: string; slug: string };
};

export type OEmbedResponse = {
  version: '1.0';
  type: 'video' | 'rich';
  title?: string;
  author_name: string;
  author_url: string;
  provider_name: string;
  provider_url: string;
  cache_age: number;
  thumbnail_url?: string;
  thumbnail_width?: number;
  thumbnail_height?: number;
  html: string;
  width: number;
  height: number;
};

/**
 * Build the oEmbed `video` response (or `rich`, for audio-only media) for a
 * media item. The HTML is an iframe of `/embed/media/<id>`, the same player the
 * Share dialog's embed code uses; every interpolated value is HTML-escaped.
 */
export function buildMediaOEmbed({
  media,
  siteUrl,
  maxWidth,
  maxHeight,
}: {
  media: OEmbedMedia;
  siteUrl: string;
  maxWidth: number | null;
  maxHeight: number | null;
}): OEmbedResponse {
  const origin = new URL(siteUrl).origin;
  const kind = media.hasVideo ? 'video' : 'audio';
  const { width, height } = oEmbedSize({
    kind,
    mediaWidth: media.width,
    mediaHeight: media.height,
    maxWidth,
    maxHeight,
  });

  const mediaId = OutgoingIdSchema.parse(media.id);
  const embedUrl = new URL(
    `/embed/media/${encodeURIComponent(mediaId)}`,
    origin,
  );
  embedUrl.searchParams.set('type', kind);

  const title = media.title ?? undefined;
  const html =
    `<iframe src="${escapeHtml(embedUrl.toString())}" width="${width}" height="${height}"` +
    ` title="${escapeHtml(title ?? OEMBED_PROVIDER_NAME)}" frameborder="0"` +
    ` allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`;

  return {
    version: '1.0',
    type: kind === 'video' ? 'video' : 'rich',
    ...(title ? { title } : {}),
    author_name: media.channel.name,
    author_url: `${origin}/channel/${encodeURIComponent(media.channel.slug)}`,
    provider_name: OEMBED_PROVIDER_NAME,
    provider_url: origin,
    cache_age: OEMBED_CACHE_AGE,
    // The og thumbnail is a fixed 1280×720 fill crop. Sent whatever the
    // maxwidth/maxheight, as YouTube does: consumers scale it, and leaving it
    // out (strict spec reading) costs link cards their preview image.
    ...(media.thumbnailUrl
      ? {
          thumbnail_url: media.thumbnailUrl,
          thumbnail_width: thumbnailFeatured.width,
          thumbnail_height: thumbnailFeatured.height,
        }
      : {}),
    html,
    width,
    height,
  };
}

/** The discovery `<link>` href for a media page. */
export function oEmbedDiscoveryHref(siteUrl: string, mediaUrl: string): string {
  const href = new URL('/oembed', new URL(siteUrl).origin);
  href.searchParams.set('url', mediaUrl);
  href.searchParams.set('format', 'json');
  return href.toString();
}
