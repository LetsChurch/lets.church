import { z } from 'zod';

// The approval research report (docs/approval-research.md), shared by the
// agent that writes it, the email, and the admin page. No server imports: the
// web client uses the labels.

const cited = {
  detail: z.string(),
  /** Only URLs the research actually opened or found; see keepSeenSources. */
  sourceUrls: z.array(z.string()),
};

export const approvalReportSchema = z.object({
  summary: z.string(),
  verdict: z.enum(['LOOKS_GOOD', 'NEEDS_REVIEW', 'CONCERNS']),
  ministry: z.object({
    status: z.enum(['CONFIRMED', 'LIKELY', 'UNCLEAR', 'NOT_FOUND']),
    ...cited,
  }),
  submitter: z.object({
    status: z.enum(['CONFIRMED', 'LIKELY', 'UNCLEAR']),
    ...cited,
  }),
  beliefs: z.object(cited),
  links: z.array(
    z.object({
      label: z.string(),
      url: z.string(),
      belongs: z.enum(['YES', 'UNSURE', 'NO']),
      note: z.string(),
    }),
  ),
  leaders: z.array(
    z.object({
      name: z.string(),
      role: z.string(),
      sourceUrls: z.array(z.string()),
    }),
  ),
  concerns: z.array(z.object(cited)),
  couldNotCheck: z.array(z.string()),
});
export type ApprovalReport = z.infer<typeof approvalReportSchema>;

/** Worked out from our own data, not by the agent. */
export const approvalChecksSchema = z.object({
  /**
   * The creator's verified email is at the submitted website's domain. Null
   * when they have no verified email or gave no website of their own.
   */
  emailMatchesWebsite: z.boolean().nullable(),
  similar: z.array(
    z.object({
      kind: z.enum(['channel', 'church', 'ministry']),
      id: z.string(),
      name: z.string(),
      slug: z.string(),
      approved: z.boolean(),
    }),
  ),
});
export type ApprovalChecks = z.infer<typeof approvalChecksSchema>;

export const APPROVAL_VERDICT_LABELS: Record<
  ApprovalReport['verdict'],
  string
> = {
  LOOKS_GOOD: 'Looks good',
  NEEDS_REVIEW: 'Needs a closer look',
  CONCERNS: 'Concerns found',
};

export const APPROVAL_STATUS_LABELS: Record<
  ApprovalReport['ministry']['status'],
  string
> = {
  CONFIRMED: 'Confirmed',
  LIKELY: 'Likely',
  UNCLEAR: 'Unclear',
  NOT_FOUND: 'Not found',
};

/** Jev's probability at which a concern is shown to the admin. */
export const APPROVAL_CONCERN_THRESHOLD = 0.5;
