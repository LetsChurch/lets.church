import { ApprovalRequest, db } from '@letschurch/db';
import { Context } from '@temporalio/activity';

import { researchSubmission } from '../../approval-research/agent';
import { screenPages } from '../../approval-research/screen';
import {
  type ApprovalSubject,
  loadSubmission,
  runChecks,
} from '../../approval-research/submission';
import { hostedBrowserProvider } from '../../browser';
import { createPageReader } from '../../browser/page-reader';
import { whileHeartbeating } from '../../util/heartbeat';
import { APPROVAL_RESEARCH_MODEL } from '../../util/llm';
import logger from '../../util/logger';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/research-approval',
});

/** Leaves room to store the result inside the workflow's activity timeout. */
const RESEARCH_TIMEOUT_MS = 8 * 60 * 1000;

function save(
  { kind, id }: ApprovalSubject,
  values: Partial<typeof ApprovalRequest.$inferInsert>,
) {
  const owner = kind === 'channel' ? { channelId: id } : { organizationId: id };
  const set = { ...values, updatedAt: new Date() };
  return db
    .insert(ApprovalRequest)
    .values({ ...owner, ...set })
    .onConflictDoUpdate({
      target:
        kind === 'channel'
          ? ApprovalRequest.channelId
          : ApprovalRequest.organizationId,
      set,
    });
}

/**
 * Research a new channel or organization for the admin approving it, and
 * store the report (docs/approval-research.md). Advisory: it never approves
 * or rejects anything.
 */
export default function researchApproval(
  subject: ApprovalSubject,
): Promise<{ outcome: 'complete' | 'missing' }> {
  return whileHeartbeating(async () => {
    const submission = await loadSubmission(subject);
    if (!submission) return { outcome: 'missing' };
    const checks = await runChecks(submission);

    const signal = AbortSignal.any([
      Context.current().cancellationSignal,
      AbortSignal.timeout(RESEARCH_TIMEOUT_MS),
    ]);
    const provider = hostedBrowserProvider();
    if (!provider) {
      moduleLogger.warn('No hosted browser is configured; searching only');
    }
    const reader = provider ? createPageReader(provider, signal) : null;
    let result;
    try {
      result = await researchSubmission(submission, checks, { reader, signal });
    } finally {
      await reader?.close();
    }

    // A failed screen isn't worth paying for the research again.
    const screen = await screenPages(submission, result.pages).catch(
      (error: unknown) => {
        moduleLogger.error(
          { err: error instanceof Error ? error : new Error(String(error)) },
          'Jev could not screen the approval research',
        );
        return null;
      },
    );
    await save(subject, {
      researchStatus: 'COMPLETE',
      report: result.report,
      checks,
      screen,
      researchModel: APPROVAL_RESEARCH_MODEL,
      browserProvider: provider?.id ?? null,
      researchedAt: new Date(),
    });
    return { outcome: 'complete' };
  });
}

/** Say on the admin page that the research gave up. */
export async function failApprovalResearch(
  subject: ApprovalSubject,
): Promise<void> {
  // Deleted while it was being researched: nothing to mark.
  if (!(await loadSubmission(subject))) return;
  await save(subject, { researchStatus: 'FAILED' });
}
