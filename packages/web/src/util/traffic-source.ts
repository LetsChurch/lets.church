import type { UploadViewTrafficSource } from '@letschurch/db';
import { z } from 'zod';

export type TrafficSource = (typeof UploadViewTrafficSource.enumValues)[number];

/**
 * What the browser tells us about how someone reached a video. Only a hostname
 * ever leaves the browser: a full referrer can carry someone's search query or
 * a private URL.
 */
export const visitOriginSchema = z.object({
  /** The page before this one was on this site. */
  internal: z.enum(['SEARCH', 'EMBED', 'OTHER']).nullish(),
  referrerHost: z
    .string()
    .max(253)
    .regex(/^[a-z0-9.-]+$/i)
    .nullish(),
  /** The time the link asked to start at (#t=…). */
  startSecond: z.number().int().nonnegative().max(86_400).nullish(),
});
export type VisitOrigin = z.infer<typeof visitOriginSchema>;

const hasDomain = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

// Google and Yandex, among others, use a domain per country. Other subdomains
// are mostly their other products, such as mail. Android apps send their package
// name, and the last one is Google's search app.
const SEARCH_ENGINE =
  /^((m|search|[a-z]{1,3}\.search|html|lite)\.)?(google|bing|yahoo|yandex|baidu|duckduckgo|ecosia|qwant|startpage|kagi)\.(com?\.)?[a-z]{2,3}$|^[a-z]{2}\.bing\.com$|^search\.brave\.com$|^com\.google\.android\.googlequicksearchbox$/;

const SOCIAL_DOMAINS = [
  'facebook.com',
  'fb.com',
  'instagram.com',
  'threads.net',
  'threads.com',
  'twitter.com',
  'x.com',
  't.co',
  'youtube.com',
  'youtu.be',
  'reddit.com',
  'linkedin.com',
  'lnkd.in',
  'pinterest.com',
  'tiktok.com',
  'telegram.org',
  't.me',
  'whatsapp.com',
  'discord.com',
  'bsky.app',
  'gab.com',
  'truthsocial.com',
];

export function classifyTraffic(
  source: 'WEBSITE' | 'EMBED',
  origin: VisitOrigin | null | undefined,
): { trafficSource: TrafficSource; referrerHost: string | null } {
  const host =
    origin?.referrerHost?.toLowerCase().replace(/^www\./, '') || null;
  // An embed's referrer is the site it's embedded on.
  if (source === 'EMBED') return { trafficSource: 'EMBED', referrerHost: host };
  if (origin?.internal) {
    return {
      trafficSource:
        origin.internal === 'OTHER' ? 'LETS_CHURCH' : origin.internal,
      referrerHost: null,
    };
  }
  if (!host) return { trafficSource: 'DIRECT', referrerHost: null };
  if (SEARCH_ENGINE.test(host)) {
    return { trafficSource: 'SEARCH_ENGINE', referrerHost: host };
  }
  if (SOCIAL_DOMAINS.some((domain) => hasDomain(host, domain))) {
    return { trafficSource: 'SOCIAL', referrerHost: host };
  }
  return { trafficSource: 'EXTERNAL', referrerHost: host };
}
