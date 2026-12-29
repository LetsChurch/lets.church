import { db } from '@letschurch/db';
import { escapeHtml } from '@letschurch/util/html-escape';
import type { SendMailOptions } from 'nodemailer';
import { stripIndent } from 'proper-tags';
import { z } from 'zod';

import {
  type ApprovalSubject,
  type ApprovalSubmission,
  loadSubmission,
} from '../../approval-research/submission';
import { screenConcerns } from '../../util/approval-questions';
import {
  APPROVAL_CONCERN_THRESHOLD,
  APPROVAL_STATUS_LABELS,
  APPROVAL_VERDICT_LABELS,
  approvalReportSchema,
} from '../../util/approval-report';
import { creatorEmailLabel } from '../../util/creator-email';
import { emailHtml } from '../../util/email';
import { defangLinks, oneLine, percent } from './moderation-alert';

type StoredResearch = {
  report: unknown;
  screen: Record<string, number> | null;
};

/** The email's facts, in order, as label and text. */
export function approvalEmailLines(
  s: ApprovalSubmission,
  research: StoredResearch | null,
): [label: string, value: string][] {
  // Links disabled in everything a user or the agent wrote (see defangLinks).
  const quote = (value: string, max = 300) => defangLinks(oneLine(value, max));
  const lines: [string, string | null][] = [
    ['Name', quote(s.name)],
    ['Slug', s.slug],
    ['Links', s.links.map((l) => quote(l.url)).join(', ') || 'none given'],
    ['Contact email', s.contactEmail],
    ['Creator', quote(s.creator?.name ?? 'Unknown')],
    ['Creator email', creatorEmailLabel(s.creator?.emails)],
    ['Notes from the creator', s.reviewerNotes && quote(s.reviewerNotes, 1000)],
  ];
  const report = approvalReportSchema.safeParse(research?.report);
  // Whatever its status: an admin may already be running the research again,
  // which leaves the last report in place until there's a new one.
  if (!research || !report.success) {
    lines.push([
      'Research',
      'The automatic research did not finish. You can run it again from the approvals page.',
    ]);
  } else {
    const { verdict, summary, ministry, submitter, concerns } = report.data;
    const flagged = screenConcerns(research.screen, APPROVAL_CONCERN_THRESHOLD);
    lines.push(
      ['Research', APPROVAL_VERDICT_LABELS[verdict]],
      ['Summary', quote(summary, 1200)],
      ['Real ministry', APPROVAL_STATUS_LABELS[ministry.status]],
      ['Creator’s connection to it', APPROVAL_STATUS_LABELS[submitter.status]],
      ['Concerns', concerns.map((c) => quote(c.detail)).join(' / ') || null],
      [
        'Flagged by the page screen',
        flagged
          .map((f) => `${f.label} (${percent(f.probability)})`)
          .join('; ') ||
          (research.screen
            ? null
            : 'The second check of the pages (Jev) did not run.'),
      ],
    );
  }
  return lines.filter((l): l is [string, string] => Boolean(l[1]));
}

/**
 * The email asking the site admin to approve a channel or organization, with
 * whatever the research found, or null when there's nothing left to approve.
 */
export default async function buildApprovalRequestEmail(
  subject: ApprovalSubject,
): Promise<SendMailOptions | null> {
  const { ADMIN_EMAIL, WEB_URL } = z
    .object({ ADMIN_EMAIL: z.email(), WEB_URL: z.string() })
    .parse(process.env);
  const submission = await loadSubmission(subject);
  if (!submission || submission.approved) return null;
  const research = await db.query.ApprovalRequest.findFirst({
    columns: { report: true, screen: true },
    where: (t, { eq }) =>
      eq(
        subject.kind === 'channel' ? t.channelId : t.organizationId,
        subject.id,
      ),
  });

  const { noun } = submission;
  const heading = `New ${noun} waiting for approval`;
  const url = `${WEB_URL}/dashboard/admin/${subject.kind}s?filter=pending`;
  const lines = approvalEmailLines(submission, research ?? null);
  const text = [
    `${heading}.`,
    '',
    ...lines.map(([label, value]) => `${label}: ${value}`),
    '',
    `Review it at ${url}`,
  ].join('\n');
  // Escaped, not sanitizeForHtml'd: that would drop the tags, or keep the
  // entities, that had hidden a link from defangLinks.
  const html = emailHtml(
    heading,
    stripIndent`
      ${lines
        .map(
          ([label, value]) =>
            `<b>${escapeHtml(label)}:</b> ${escapeHtml(value)}<br>`,
        )
        .join('\n')}

      <a href="${escapeHtml(url)}">Review it on the approvals page</a>.
    `,
  ).html;
  return {
    from: 'hello@lets.church',
    to: ADMIN_EMAIL,
    subject: `Approve ${noun}: ${defangLinks(oneLine(submission.name, 120))}`,
    text,
    html,
  };
}
