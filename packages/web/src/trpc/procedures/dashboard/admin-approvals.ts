import { ApprovalRequest, Channel, db, Organization } from '@letschurch/db';
import { screenConcerns } from '@letschurch/temporal/util/approval-questions';
import {
  APPROVAL_CONCERN_THRESHOLD,
  approvalChecksSchema,
  approvalReportSchema,
} from '@letschurch/temporal/util/approval-report';
import { TRPCError } from '@trpc/server';
import { and, eq, isNull } from 'drizzle-orm';

import { approvalSubjectSchema } from '@/schemas/dashboard/approval';
import {
  type ApprovalSubject,
  startApprovalResearch,
} from '@/util/approval-request';

import { authProcedure, router } from '../../trpc';

const adminProcedure = authProcedure.use(({ ctx, next }) => {
  if (!ctx.isSiteAdmin) throw new TRPCError({ code: 'FORBIDDEN' });
  return next();
});

const linkColumns = {
  websiteUrl: true,
  facebookUrl: true,
  instagramUrl: true,
  xUrl: true,
  youtubeUrl: true,
  tiktokUrl: true,
  linkedinUrl: true,
  threadsUrl: true,
  applePodcastsUrl: true,
  spotifyUrl: true,
  rssUrl: true,
} as const;

async function findSubject({ kind, id }: ApprovalSubject) {
  const row =
    kind === 'channel'
      ? await db.query.Channel.findFirst({
          columns: linkColumns,
          where: and(eq(Channel.id, id), isNull(Channel.deletedAt)),
        })
      : await db.query.Organization.findFirst({
          columns: linkColumns,
          where: eq(Organization.id, id),
        });
  if (!row) throw new TRPCError({ code: 'NOT_FOUND' });
  return row;
}

const ownerIs = ({ kind, id }: ApprovalSubject) =>
  eq(
    kind === 'channel'
      ? ApprovalRequest.channelId
      : ApprovalRequest.organizationId,
    id,
  );

export const adminApprovalsRouter = router({
  /** What the creator submitted and what the research found. */
  get: adminProcedure.input(approvalSubjectSchema).query(async ({ input }) => {
    const [links, request] = await Promise.all([
      findSubject(input),
      db.query.ApprovalRequest.findFirst({ where: ownerIs(input) }),
    ]);
    return {
      submittedLinks: Object.values(links).filter((l) => l !== null),
      reviewerNotes: request?.reviewerNotes ?? null,
      // Null: created before research existed, and never researched.
      status: request?.researchStatus ?? null,
      researchedAt: request?.researchedAt ?? null,
      report: approvalReportSchema.safeParse(request?.report).data ?? null,
      checks: approvalChecksSchema.safeParse(request?.checks).data ?? null,
      // Null when Jev had no pages to read.
      screened: request?.screen
        ? screenConcerns(request.screen, APPROVAL_CONCERN_THRESHOLD)
        : null,
    };
  }),

  /** Research it (again), e.g. after its links change. Sends no email. */
  research: adminProcedure
    .input(approvalSubjectSchema)
    .mutation(async ({ input }) => {
      await findSubject(input);
      try {
        await startApprovalResearch(input, { notify: false });
      } catch (error) {
        // Matched by name: web must not value-import Temporal error classes.
        if (
          error instanceof Error &&
          error.name === 'WorkflowExecutionAlreadyStartedError'
        ) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Research is already running',
          });
        }
        throw error;
      }
      const owner =
        input.kind === 'channel'
          ? { channelId: input.id }
          : { organizationId: input.id };
      const set = { researchStatus: 'PENDING' as const, updatedAt: new Date() };
      await db
        .insert(ApprovalRequest)
        .values({ ...owner, ...set })
        .onConflictDoUpdate({
          target:
            input.kind === 'channel'
              ? ApprovalRequest.channelId
              : ApprovalRequest.organizationId,
          set,
        });
      return { success: true };
    }),
});
