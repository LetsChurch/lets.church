import { Channel, db, Organization } from '@letschurch/db';
import { and, eq, ilike, isNull, ne, or, sql } from 'drizzle-orm';

import type { ApprovalChecks } from '../util/approval-report';
import { clipText } from '../util/clip-text';

export type ApprovalSubject = {
  kind: 'channel' | 'organization';
  id: string;
};

const LINK_COLUMNS = {
  websiteUrl: 'Website',
  facebookUrl: 'Facebook',
  instagramUrl: 'Instagram',
  xUrl: 'X',
  youtubeUrl: 'YouTube',
  tiktokUrl: 'TikTok',
  linkedinUrl: 'LinkedIn',
  threadsUrl: 'Threads',
  applePodcastsUrl: 'Apple Podcasts',
  spotifyUrl: 'Spotify',
  rssUrl: 'RSS feed',
} as const;

const linkColumns = Object.fromEntries(
  Object.keys(LINK_COLUMNS).map((c) => [c, true]),
) as Record<keyof typeof LINK_COLUMNS, true>;

const creatorWith = {
  columns: { username: true, fullName: true },
  with: { emails: { columns: { email: true, verifiedAt: true } } },
} as const;
const membersWith = {
  columns: { createdAt: true },
  with: {
    appUser: creatorWith,
  },
} as const;

export type ApprovalSubmission = {
  subject: ApprovalSubject;
  /** 'channel', 'church' or 'ministry'. */
  noun: string;
  name: string;
  slug: string;
  description: string | null;
  links: { label: string; url: string }[];
  websiteUrl: string | null;
  contactEmail: string | null;
  phone: string | null;
  addresses: string[];
  reviewerNotes: string | null;
  approved: boolean;
  creator: {
    name: string;
    emails: { email: string; verifiedAt: Date | null }[];
  } | null;
};

/** Everything the creator told us, or null once it's been deleted. */
export async function loadSubmission(
  subject: ApprovalSubject,
): Promise<ApprovalSubmission | null> {
  const request = await db.query.ApprovalRequest.findFirst({
    columns: { reviewerNotes: true, creatorId: true },
    where: (t, { eq }) =>
      eq(
        subject.kind === 'channel' ? t.channelId : t.organizationId,
        subject.id,
      ),
  });
  const creatorId = request?.creatorId;
  const creator = creatorId
    ? await db.query.AppUser.findFirst({
        ...creatorWith,
        where: (t, { eq }) => eq(t.id, creatorId),
      })
    : undefined;
  const base = {
    id: true,
    name: true,
    slug: true,
    description: true,
    approvedAt: true,
    ...linkColumns,
  } as const;
  if (subject.kind === 'channel') {
    const row = await db.query.Channel.findFirst({
      columns: base,
      where: (t, { and, eq, isNull }) =>
        and(eq(t.id, subject.id), isNull(t.deletedAt)),
      with: { memberships: membersWith },
    });
    if (!row) return null;
    return {
      subject,
      noun: 'channel',
      contactEmail: null,
      phone: null,
      addresses: [],
      ...common(row, request, creator),
    };
  }
  const row = await db.query.Organization.findFirst({
    columns: {
      ...base,
      type: true,
      primaryEmail: true,
      primaryPhoneNumber: true,
    },
    where: (t, { eq }) => eq(t.id, subject.id),
    with: { memberships: membersWith, addresses: true },
  });
  if (!row) return null;
  return {
    subject,
    noun: row.type === 'CHURCH' ? 'church' : 'ministry',
    contactEmail: row.primaryEmail,
    phone: row.primaryPhoneNumber,
    addresses: row.addresses
      .map((a) =>
        [a.streetAddress, a.locality, a.region, a.postalCode, a.country]
          .filter(Boolean)
          .join(', '),
      )
      .filter(Boolean),
    ...common(row, request, creator),
  };
}

type Creator = {
  username: string;
  fullName: string | null;
  emails: { email: string; verifiedAt: Date | null }[];
};

type OwnerRow = {
  name: string;
  slug: string;
  description: string | null;
  approvedAt: Date | null;
  memberships: {
    createdAt: Date;
    appUser: Creator;
  }[];
} & Record<keyof typeof LINK_COLUMNS, string | null>;

function common(
  row: OwnerRow,
  request: { reviewerNotes: string | null } | undefined,
  requester: Creator | undefined,
) {
  // One created before we recorded who by: its first member is the best guess.
  // Never guess beside notes, which would be put in someone else's mouth.
  const creator =
    requester || request?.reviewerNotes
      ? requester
      : [...row.memberships].sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
        )[0]?.appUser;
  return {
    name: row.name,
    slug: row.slug,
    description: row.description,
    websiteUrl: row.websiteUrl,
    approved: row.approvedAt !== null,
    links: Object.entries(LINK_COLUMNS).flatMap(([column, label]) => {
      const url = row[column as keyof typeof LINK_COLUMNS];
      return url ? [{ label, url }] : [];
    }),
    reviewerNotes: request?.reviewerNotes ?? null,
    creator: creator
      ? { name: creator.fullName || creator.username, emails: creator.emails }
      : null,
  };
}

const MAX_NAME_CHARS = 300;
const MAX_DESCRIPTION_CHARS = 4_000;
const MAX_URL_CHARS = 2_000;

/** What both models are told it is. Bounded: older rows may hold anything. */
export function describeSubmission(s: ApprovalSubmission) {
  return {
    type: s.noun,
    name: clipText(s.name, MAX_NAME_CHARS),
    description:
      s.description && clipText(s.description, MAX_DESCRIPTION_CHARS),
    links: s.links.filter((l) => l.url.length <= MAX_URL_CHARS),
  };
}

/** `www.` aside, the host of a URL, or null if it isn't one. */
export function siteHost(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '') || null;
  } catch {
    return null;
  }
}

/** Sites where anyone can have a page: sharing one says nothing. */
const SHARED_HOSTS =
  /(^|\.)((facebook|fb|instagram|youtube|x|twitter|tiktok|linkedin|threads|spotify|apple|google|wixsite|wordpress|blogspot|weebly|squarespace|substack|gmail|googlemail|yahoo|outlook|hotmail|icloud|sermonaudio|podbean|buzzsprout|libsyn|simplecast|castos|spreaker|soundcloud|vimeo|rumble|patreon|faithlife|subsplash)\.com|(google|blogspot|yahoo|hotmail|outlook)\.(com?\.)?[a-z]{2}|threads\.net|transistor\.fm|linktr\.ee|youtu\.be|fb\.me)$/;

export function emailMatchesWebsite(
  emails: ReadonlyArray<{ email: string; verifiedAt: Date | null }>,
  websiteUrl: string | null,
): boolean | null {
  const host = siteHost(websiteUrl);
  if (!host || SHARED_HOSTS.test(host)) return null;
  const verified = emails.filter((e) => e.verifiedAt);
  if (verified.length === 0) return null;
  return verified.some(({ email }) => {
    const domain = email.split('@').at(-1)?.toLowerCase();
    if (!domain || !domain.includes('.')) return false;
    return (
      domain === host ||
      domain.endsWith(`.${host}`) ||
      host.endsWith(`.${domain}`)
    );
  });
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/** What our own data says about a submission. */
export async function runChecks(
  submission: ApprovalSubmission,
): Promise<ApprovalChecks> {
  const { subject, name, websiteUrl, creator } = submission;
  const host = siteHost(websiteUrl);
  const nameOf = (table: typeof Channel | typeof Organization) =>
    sql`lower(trim(${table.name}))`;
  // The same name first, so sites sharing a host can't crowd it out.
  const nameFirst = (table: typeof Channel | typeof Organization) =>
    sql`${nameOf(table)} = ${name.trim().toLowerCase()} desc`;
  const matches = (table: typeof Channel | typeof Organization) =>
    or(
      eq(nameOf(table), name.trim().toLowerCase()),
      host && !SHARED_HOSTS.test(host)
        ? or(
            ...['', 'www.'].flatMap((www) => {
              const site = `%://${www}${escapeLike(host)}`;
              return [
                ilike(table.websiteUrl, site),
                ilike(table.websiteUrl, `${site}/%`),
              ];
            }),
          )
        : undefined,
    );
  const [channels, organizations] = await Promise.all([
    db
      .select({
        id: Channel.id,
        name: Channel.name,
        slug: Channel.slug,
        approvedAt: Channel.approvedAt,
      })
      .from(Channel)
      .where(
        and(
          matches(Channel),
          isNull(Channel.deletedAt),
          subject.kind === 'channel' ? ne(Channel.id, subject.id) : undefined,
        ),
      )
      .orderBy(nameFirst(Channel), Channel.createdAt)
      .limit(5),
    db
      .select({
        type: Organization.type,
        id: Organization.id,
        name: Organization.name,
        slug: Organization.slug,
        approvedAt: Organization.approvedAt,
      })
      .from(Organization)
      .where(
        and(
          matches(Organization),
          subject.kind === 'organization'
            ? ne(Organization.id, subject.id)
            : undefined,
        ),
      )
      .orderBy(nameFirst(Organization), Organization.createdAt)
      .limit(5),
  ]);
  return {
    emailMatchesWebsite: emailMatchesWebsite(creator?.emails ?? [], websiteUrl),
    similar: [
      ...channels.map(({ approvedAt, ...row }) => ({
        ...row,
        kind: 'channel' as const,
        approved: approvedAt !== null,
      })),
      ...organizations.map(({ approvedAt, type, ...row }) => ({
        ...row,
        kind: type === 'CHURCH' ? ('church' as const) : ('ministry' as const),
        approved: approvedAt !== null,
      })),
    ],
  };
}
