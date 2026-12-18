import type { Growth, PipelineHealth } from '@letschurch/db/site-stats';

import { dashboardPaths, trimTrailingSlash } from './dashboard-links';
import { emailHtml, sanitizeForHtml } from './email';

/**
 * Pure helpers for the site admin's daily digest: how yesterday went and what
 * processing still owes. Days are US Eastern, matching the 9:00 schedule.
 */

export const SITE_DIGEST_TIME_ZONE = 'America/New_York';

const linkStyle = 'color: #3f46c8; text-decoration: underline;';

/** Minutes east of UTC that the digest's time zone is at `date`. */
function offsetMinutes(date: Date): number {
  const name =
    new Intl.DateTimeFormat('en-US', {
      timeZone: SITE_DIGEST_TIME_ZONE,
      timeZoneName: 'longOffset',
    })
      .formatToParts(date)
      .find((part) => part.type === 'timeZoneName')?.value ?? 'GMT';
  const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  if (!match) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === '-' ? -minutes : minutes;
}

/**
 * The start of the Eastern day `days` days after the one `date` is in.
 * Clocks change at 2:00, so midnight always has the day's own offset.
 */
export function easternDayStart(date: Date, days = 0): Date {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: SITE_DIGEST_TIME_ZONE,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    })
      .formatToParts(date)
      .map((part) => [part.type, Number(part.value)]),
  );
  const midnightUtc = Date.UTC(parts.year, parts.month - 1, parts.day + days);
  // The offset at UTC midnight is the day's offset, a few hours off at most.
  return new Date(midnightUtc - offsetMinutes(new Date(midnightUtc)) * 60_000);
}

export type SiteDigest = {
  /** The day reported on: the day before the digest goes out. */
  day: Date;
  yesterday: Growth & { views: number; watchSeconds: number };
  /** The seven days ending with `day`. */
  week: Growth & { views: number; watchSeconds: number };
  health: PipelineHealth;
};

const number = (value: number) => value.toLocaleString('en-US');

function hours(seconds: number) {
  const value = seconds / 3600;
  return `${value.toLocaleString('en-US', { maximumFractionDigits: value < 10 ? 1 : 0 })}h`;
}

function formatDay(date: Date) {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: SITE_DIGEST_TIME_ZONE,
  }).format(date);
}

/** "3 new accounts", "1 new account". */
function plural(count: number, one: string, many = `${one}s`) {
  return `${number(count)} ${count === 1 ? one : many}`;
}

export function buildSiteDigestEmail(
  { day, yesterday, week, health }: SiteDigest,
  webUrl: string,
) {
  const base = trimTrailingSlash(webUrl);
  const analyticsUrl = `${base}${dashboardPaths.adminAnalytics()}`;
  const adminUrl = `${base}${dashboardPaths.admin()}`;

  const rows = (stats: SiteDigest['yesterday']) => [
    `Views: ${number(stats.views)}`,
    `Watch time: ${hours(stats.watchSeconds)}`,
    `New accounts: ${number(stats.accounts)}`,
    `Uploads: ${number(stats.uploadsFinalized)}`,
    // Reprocessing counts too: an upload counts on its latest run.
    `Processing finished: ${plural(stats.transcoded, 'transcode')}, ${plural(stats.transcribed, 'transcription')}`,
  ];

  const waiting = [
    health.notTranscoded
      ? `${number(health.notTranscoded)} not transcoded`
      : null,
    health.notTranscribed
      ? `${number(health.notTranscribed)} not transcribed`
      : null,
    health.unprobed ? `${number(health.unprobed)} not probed` : null,
    health.staleDrafts ? plural(health.staleDrafts, 'abandoned draft') : null,
  ].filter((line) => line !== null);
  const pipeline =
    waiting.length > 0
      ? `Pipeline: ${waiting.join(', ')}. Counts include uploads processing now.`
      : 'Pipeline: nothing waiting.';

  const sections = [
    { title: formatDay(day), lines: rows(yesterday) },
    { title: 'Last 7 days', lines: rows(week) },
  ];

  const text = [
    ...sections.flatMap(({ title, lines }) => [title, ...lines, '']),
    pipeline,
    '',
    `Analytics: ${analyticsUrl}`,
    `Admin: ${adminUrl}`,
  ].join('\n');

  const html = emailHtml(
    `Let's Church on ${formatDay(day)}`,
    [
      ...sections.map(({ title, lines }) =>
        [
          `<strong>${sanitizeForHtml(title)}</strong>`,
          ...lines.map(sanitizeForHtml),
        ].join('<br>'),
      ),
      sanitizeForHtml(pipeline),
      [
        `<a href="${sanitizeForHtml(analyticsUrl)}" target="_blank" rel="noopener noreferrer" style="${linkStyle}">Analytics</a>`,
        `<a href="${sanitizeForHtml(adminUrl)}" target="_blank" rel="noopener noreferrer" style="${linkStyle}">Admin</a>`,
      ].join(' · '),
    ].join('\n\n'),
  ).html;

  return {
    subject: `${formatDay(day)}: ${plural(yesterday.views, 'view')}, ${hours(yesterday.watchSeconds)} watched, ${plural(yesterday.accounts, 'new account')}`,
    text,
    html,
  };
}
