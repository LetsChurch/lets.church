import { ApprovalRequest, db } from '@letschurch/db';
import { BACKGROUND_QUEUE, PRIORITY_USER } from '@letschurch/temporal/queues';
import { staticMeta } from '@letschurch/temporal/util/dashboard-links';
import { getRequest } from '@tanstack/react-start/server';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';

import { makeResearchApprovalWorkflowId, startBackground } from '@/temporal';

import logger from './logger';
import { clientBuckets, consumeTokenBucketWithFallback } from './rate-limit';
import { getClientIpAddress } from './request-ip';

const moduleLogger = logger.child({ module: 'util/approval-request' });

// Every new channel or church starts paid research (docs/approval-research.md)
// and emails the site admin: a burst of 10 per account, then one every 10
// minutes. Attempts that fail (a taken address) count too, hence the room.
const CREATION_LIMIT = { capacity: 10, refillTokensPerSecond: 1 / 600 };
const CREATION_SHARED_IP_MULTIPLIER = 5;

export type ApprovalSubject = { kind: 'channel' | 'organization'; id: string };

/** Refuse someone creating channels and churches too fast. Not site admins. */
export async function enforceCreationLimit(ctx: {
  isSiteAdmin: boolean;
  session: { appUserId: string };
}): Promise<void> {
  if (ctx.isSiteAdmin) return;
  // The account's own bucket first, as in media.createComment.
  for (const bucket of clientBuckets({
    prefix: 'approval-subject-create:v1',
    clientIp: getClientIpAddress(getRequest().headers),
    subject: {
      key: ctx.session.appUserId,
      sharedIpMultiplier: CREATION_SHARED_IP_MULTIPLIER,
    },
    bucket: CREATION_LIMIT,
    cost: 1,
  }).toReversed()) {
    const limit = await consumeTokenBucketWithFallback(bucket.options);
    if (!limit.allowed) {
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: `You've created several of these recently. Try again in ${Math.max(1, Math.ceil(limit.retryAfterSeconds / 60))} minutes.`,
      });
    }
  }
}

/** Throws when research on the same channel or church is already running. */
export async function startApprovalResearch(
  subject: ApprovalSubject,
  { notify }: { notify: boolean },
): Promise<void> {
  await startBackground('researchApprovalWorkflow', {
    ...staticMeta({
      summary: `Approval research (${subject.kind})`,
    }),
    args: [subject, { notify }],
    workflowId: makeResearchApprovalWorkflowId(subject.kind, subject.id),
    workflowIdReusePolicy: 'ALLOW_DUPLICATE',
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
  });
}

/**
 * Research a new channel or church, then ask the site admin to approve it.
 * A failure to start is logged, not thrown: it exists either way, and waits
 * on the approvals page.
 */
export async function requestApproval(subject: ApprovalSubject): Promise<void> {
  try {
    await startApprovalResearch(subject, { notify: true });
  } catch (error) {
    // Otherwise the admin page would say it's still researching.
    await db
      .update(ApprovalRequest)
      .set({ researchStatus: 'FAILED', updatedAt: new Date() })
      .where(
        eq(
          subject.kind === 'channel'
            ? ApprovalRequest.channelId
            : ApprovalRequest.organizationId,
          subject.id,
        ),
      )
      .catch(() => undefined);
    moduleLogger.error(
      {
        context: {
          ...subject,
          error: error instanceof Error ? error.message : String(error),
        },
      },
      'Could not start the approval research; the admin was not emailed',
    );
  }
}
