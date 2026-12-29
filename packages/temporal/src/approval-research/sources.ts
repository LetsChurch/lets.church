import type { ApprovalReport } from '../util/approval-report';
import { clipText } from '../util/clip-text';

const LIMITS = {
  summary: 1_200,
  detail: 800,
  label: 120,
  list: 12,
  sources: 5,
};

/** One spelling per page: no fragment, tracking, `www.` or trailing slash. */
export function sourceKey(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  for (const name of [...parsed.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$|igsh$)/i.test(name)) {
      parsed.searchParams.delete(name);
    }
  }
  // Deleting a parameter re-encodes the others, so always use that spelling.
  const query = parsed.searchParams.toString();
  const host = parsed.host.toLowerCase().replace(/^www\./, '');
  return `${host}${parsed.pathname.replace(/\/+$/, '')}${query && `?${query}`}`;
}

/**
 * Every URL the research has come across, so a report can't cite others. Never
 * add one the model wrote: find() hands these out to be opened and shown.
 */
export function createSeenSources() {
  const byKey = new Map<string, string>();
  const byHref = new Map<string, string>();
  return {
    add(...found: string[]) {
      for (const url of found) {
        const key = sourceKey(url);
        if (!key) continue;
        if (!byKey.has(key)) byKey.set(key, url);
        const { href } = new URL(url);
        if (!byHref.has(href)) byHref.set(href, url);
      }
    },
    /**
     * The URL as we saw it, not as the model wrote it. The same spelling if we
     * saw that one (only www.a.org may work, not a.org), else the first.
     */
    find(url: string) {
      const key = sourceKey(url);
      if (key === null) return null;
      return byHref.get(new URL(url).href) ?? byKey.get(key) ?? null;
    },
  };
}
export type SeenSources = ReturnType<typeof createSeenSources>;

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max
    ? `${clipText(flat, max - 1)}…`
    : clipText(flat, max);
};

/**
 * The report with every URL the research never saw taken out, the rest written
 * as they were seen (the model could hide private notes in one), and its sizes
 * bounded. A finding left with no source stays, and the admin page says so.
 */
export function keepSeenSources(
  report: ApprovalReport,
  seen: Pick<SeenSources, 'find'>,
): ApprovalReport {
  const sources = (urls: string[]) =>
    [...new Set(urls.flatMap((u) => seen.find(u) ?? []))].slice(
      0,
      LIMITS.sources,
    );
  const cited = <T extends { detail: string; sourceUrls: string[] }>(c: T) => ({
    ...c,
    detail: clip(c.detail, LIMITS.detail),
    sourceUrls: sources(c.sourceUrls),
  });
  return {
    summary: clip(report.summary, LIMITS.summary),
    verdict: report.verdict,
    ministry: cited(report.ministry),
    submitter: cited(report.submitter),
    beliefs: cited(report.beliefs),
    links: report.links
      .flatMap((l) => {
        const url = seen.find(l.url);
        return url ? [{ ...l, url }] : [];
      })
      .slice(0, LIMITS.list)
      .map((l) => ({
        ...l,
        label: clip(l.label, LIMITS.label),
        note: clip(l.note, LIMITS.detail),
      })),
    leaders: report.leaders.slice(0, LIMITS.list).map((l) => ({
      name: clip(l.name, LIMITS.label),
      role: clip(l.role, LIMITS.label),
      sourceUrls: sources(l.sourceUrls),
    })),
    concerns: report.concerns.slice(0, LIMITS.list).map(cited),
    couldNotCheck: report.couldNotCheck
      .slice(0, LIMITS.list)
      .map((c) => clip(c, LIMITS.detail)),
  };
}
