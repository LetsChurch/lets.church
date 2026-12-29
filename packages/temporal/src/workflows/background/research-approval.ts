import {
  isCancellation,
  log,
  ParentClosePolicy,
  proxyActivities,
  setCurrentDetails,
  startChild,
} from '@temporalio/workflow';

import type * as backgroundActivities from '../../activities/background';
import type { ApprovalSubject } from '../../approval-research/submission';
import { BACKGROUND_QUEUE, PRIORITY_USER, RESEARCH_QUEUE } from '../../queues';

// The admin is waiting on this: two tries, then the email goes out without it.
// An hour at most, which leaves time to wait behind a burst of others.
const { researchApproval } = proxyActivities<typeof backgroundActivities>({
  taskQueue: RESEARCH_QUEUE,
  startToCloseTimeout: '12 minutes',
  scheduleToCloseTimeout: '1 hour',
  heartbeatTimeout: '2 minutes',
  retry: { initialInterval: '15 seconds', maximumAttempts: 2 },
});

const { failApprovalResearch } = proxyActivities<typeof backgroundActivities>({
  taskQueue: BACKGROUND_QUEUE,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 8 },
});

// Nothing else tells the admin, so outlast a mail or database outage.
const { buildApprovalRequestEmail, sendEmail } = proxyActivities<
  typeof backgroundActivities
>({
  taskQueue: BACKGROUND_QUEUE,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '1 day',
  retry: { maximumInterval: '10 minutes' },
});

export type ResearchApprovalOptions = {
  /** Then ask the site admin to approve it. Set on creation, not on re-runs. */
  notify?: boolean;
};

/**
 * Research a new channel or organization, then email the site admin that it's
 * waiting for approval. The email goes out whether or not the research worked.
 */
export async function researchApprovalWorkflow(
  subject: ApprovalSubject,
  { notify = false }: ResearchApprovalOptions = {},
) {
  setCurrentDetails('Researching');
  let outcome: 'complete' | 'missing' | 'failed';
  try {
    ({ outcome } = await researchApproval(subject));
  } catch (error) {
    if (isCancellation(error)) throw error;
    outcome = 'failed';
    log.warn('Approval research failed', {
      ...subject,
      error: error instanceof Error ? error.message : String(error),
    });
    // Best-effort: the email matters more than the status on the admin page.
    await failApprovalResearch(subject).catch((err: unknown) => {
      if (isCancellation(err)) throw err;
      log.warn('Could not record the failed research', subject);
    });
  }
  setCurrentDetails(`Research: ${outcome}`);
  if (notify && outcome !== 'missing') {
    // Its own workflow: it can wait out a mail outage while an admin runs the
    // research again, which needs this one to have ended.
    await startChild(approvalRequestEmailWorkflow, {
      args: [subject],
      workflowId: `approvalRequestEmail:${subject.kind}:${subject.id}`,
      taskQueue: BACKGROUND_QUEUE,
      priority: { priorityKey: PRIORITY_USER },
      parentClosePolicy: ParentClosePolicy.ABANDON,
      staticSummary: 'Approval request email',
    });
  }
  return { outcome };
}

/** Ask the site admin to approve it, unless that's done or it's gone. */
export async function approvalRequestEmailWorkflow(subject: ApprovalSubject) {
  const email = await buildApprovalRequestEmail(subject);
  if (email) await sendEmail({ kind: 'plaintext', email });
}
