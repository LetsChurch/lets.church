import {
  db,
  Organization,
  OrganizationAddress,
  OrganizationChannelAssociation,
  OrganizationLeader,
  OrganizationMembership,
  OrganizationOrganizationAssociation,
  OrganizationTagInstance,
} from '@letschurch/db';
import { PART_SIZE } from '@letschurch/s3';
import { BACKGROUND_QUEUE, PRIORITY_USER } from '@letschurch/temporal/queues';
import { staticMeta } from '@letschurch/temporal/util/dashboard-links';
import { emailHtml, sanitizeForHtml } from '@letschurch/temporal/util/email';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray } from 'drizzle-orm';
import { invariant } from 'es-toolkit';
import { stripIndent } from 'proper-tags';
import { z } from 'zod';

import {
  OrganizationMembershipError,
  organizationMembership,
  type ResendInvitationOutcome,
} from '@/organizations/membership';
import {
  finalizeMultipartUploadSchema,
  multipartUploadSchema,
} from '@/schemas/common';
import {
  addLeaderSchema,
  cancelChurchInvitationSchema,
  channelSearchChurchSchema,
  churchQuerySchema,
  createChurchSchema,
  inviteChurchMemberSchema,
  linkChannelSchema,
  removeChurchMemberSchema,
  removeLeaderSchema,
  resendChurchInvitationSchema,
  unlinkChannelSchema,
  updateChurchSchema,
  updateLeaderSchema,
} from '@/schemas/dashboard';
import {
  completeMultipartMediaUpload,
  geocodeOrganization,
  handleMultipartMediaUpload,
  startBackground,
} from '@/temporal';
import {
  mantineAvatarLg2x,
  mantineAvatarSm2x,
  mantineAvatarXl2x,
} from '@/util/avatar-sizes';
import { creatorEmailLabel } from '@/util/creator-email';
import { enforceImageUploadLimit } from '@/util/image-upload-rate-limit';
import logger from '@/util/logger';
import { multipartKeyTargetId } from '@/util/media-multipart';
import { reindexOrganizations } from '@/util/search-sync';
import { imageUrl } from '@/util/server-env';
import { slugify } from '@/util/slugify';
import { placeImageUpload } from '@/util/storage';

import { authProcedure, participationProcedure, router } from '../../trpc';

const moduleLogger = logger.child({
  module: 'trpc/procedures/dashboard/churches',
});

const { ADMIN_EMAIL, WEB_URL } = z
  .object({
    ADMIN_EMAIL: z.email(),
    WEB_URL: z.url(),
  })
  .parse(process.env);

/**
 * Tell the site admin that a newly created organization is waiting for
 * approval. Mirrors the channel approval request email.
 */
async function sendOrganizationApprovalRequestEmail(
  appUserId: string,
  organization: {
    id: string;
    name: string;
    slug: string;
    websiteUrl: string | null;
    primaryEmail: string | null;
  },
) {
  const user = await db.query.AppUser.findFirst({
    where: (t, { eq }) => eq(t.id, appUserId),
    columns: {
      username: true,
      fullName: true,
    },
    with: {
      emails: {
        columns: { email: true, verifiedAt: true },
      },
    },
  });

  const creator = user?.fullName || user?.username || 'Unknown';
  const creatorEmail = creatorEmailLabel(user?.emails);
  const approvalUrl = `${WEB_URL}/dashboard/admin/organizations?filter=pending`;
  const safeApprovalUrl = sanitizeForHtml(approvalUrl);

  const subject = `New Organization Approval Request: ${organization.name}`;
  const text = stripIndent`
    A new organization has been created and is pending approval.

    Organization Name: ${organization.name}
    Organization Slug: ${organization.slug}
    ${organization.websiteUrl ? `Website: ${organization.websiteUrl}` : ''}
    ${organization.primaryEmail ? `Organization Email: ${organization.primaryEmail}` : ''}
    Creator: ${creator}
    ${creatorEmail ? `Creator Email: ${creatorEmail}` : ''}

    Please visit ${approvalUrl} to review and approve this organization.
  `;
  const html = emailHtml(
    'New Organization Approval Request',
    stripIndent`
      A new organization has been created and is pending approval.

      <b>Organization Name:</b> ${sanitizeForHtml(organization.name)}<br>
      <b>Organization Slug:</b> ${sanitizeForHtml(organization.slug)}<br>
      ${organization.websiteUrl ? `<b>Website:</b> ${sanitizeForHtml(organization.websiteUrl)}<br>` : ''}
      ${organization.primaryEmail ? `<b>Organization Email:</b> ${sanitizeForHtml(organization.primaryEmail)}<br>` : ''}
      <b>Creator:</b> ${sanitizeForHtml(creator)}<br>
      ${creatorEmail ? `<b>Creator Email:</b> ${sanitizeForHtml(creatorEmail)}<br>` : ''}

      Please <a href="${safeApprovalUrl}">click here</a> to review and approve this organization.

      Alternatively, visit: ${safeApprovalUrl}
    `,
  ).html;

  await startBackground('sendEmailWorkflow', {
    ...staticMeta({ summary: 'Organization approval request email' }),
    args: [
      {
        from: 'hello@lets.church',
        to: ADMIN_EMAIL,
        subject,
        text,
        html,
      },
    ],
    workflowId: `organization-approval:${organization.id}`,
    taskQueue: BACKGROUND_QUEUE,
    priority: { priorityKey: PRIORITY_USER },
    retry: { maximumAttempts: 5 },
  });
}

const churchProcedure = authProcedure
  .input(churchQuerySchema)
  .use(async ({ ctx, input, next }) => {
    // Site admins have full access to all churches
    if (ctx.isSiteAdmin) {
      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          context: {
            churchId: input.churchId,
          },
        },
        'Site admin accessing church',
      );

      // Create a virtual admin membership for site admins
      return next({
        ctx: {
          ...ctx,
          membership: {
            appUserId: ctx.session.appUserId,
            organizationId: input.churchId,
            isAdmin: true,
            canEdit: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        },
      });
    }

    const membership = await db.query.OrganizationMembership.findFirst({
      where: (t, { and, eq }) =>
        and(
          eq(t.appUserId, ctx.session.appUserId),
          eq(t.organizationId, input.churchId),
        ),
    });

    if (!membership) {
      moduleLogger.warn(
        {
          appUserId: ctx.session.appUserId,
        },
        'No membership found for church procedure',
      );

      throw new TRPCError({ code: 'UNAUTHORIZED' });
    }

    return next({ ctx: { ...ctx, membership } });
  });

const churchAdminProcedure = churchProcedure.use(async ({ ctx, next }) => {
  if (!ctx.membership.isAdmin) {
    moduleLogger.warn(
      {
        appUserId: ctx.session.appUserId,
      },
      'User is not admin of church',
    );

    throw new TRPCError({ code: 'FORBIDDEN' });
  }

  return next();
});

export const churchRouter = router({
  getOrganizationTags: authProcedure.query(async ({ ctx }) => {
    moduleLogger.info(
      {
        appUserId: ctx.session.appUserId,
      },
      'Fetching organization tags',
    );

    const tags = await db.query.OrganizationTag.findMany({
      columns: {
        slug: true,
        label: true,
        category: true,
      },
      orderBy: (t, { asc }) => [asc(t.category), asc(t.label)],
    });

    return tags;
  }),

  createChurch: participationProcedure
    .input(createChurchSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          context: {
            name: input.name,
          },
        },
        'Creating church',
      );

      const slug = input.slug || slugify(input.name);

      // Get the tag slugs from the single tags array
      const allTagSlugs = input.tags || [];

      let church: {
        id: string;
        name: string;
        slug: string;
        websiteUrl: string | null;
        primaryEmail: string | null;
      };
      try {
        church = await db.transaction(async (tx) => {
          const [newChurch] = await tx
            .insert(Organization)
            .values({
              name: input.name,
              slug,
              description: input.description || null,
              type: 'CHURCH',
              websiteUrl: input.websiteUrl || null,
              primaryEmail: input.primaryEmail || null,
              primaryPhoneNumber: input.primaryPhoneNumber || null,
              automaticallyApproveOrganizationAssociations: false,
              updatedAt: new Date(),
            })
            .returning({
              id: Organization.id,
              name: Organization.name,
              slug: Organization.slug,
              websiteUrl: Organization.websiteUrl,
              primaryEmail: Organization.primaryEmail,
            });

          if (!newChurch) {
            throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
          }

          await tx.insert(OrganizationMembership).values({
            organizationId: newChurch.id,
            appUserId: ctx.session.appUserId,
            isAdmin: true,
            canEdit: true,
            updatedAt: new Date(),
          });

          if (allTagSlugs.length > 0) {
            await tx.insert(OrganizationTagInstance).values(
              allTagSlugs.map((tagSlug) => ({
                organizationId: newChurch.id,
                tagSlug,
              })),
            );
          }

          if (input.addresses && input.addresses.length > 0) {
            await tx.insert(OrganizationAddress).values(
              input.addresses.map((address) => ({
                organizationId: newChurch.id,
                type: address.type,
                name: address.name || null,
                streetAddress: address.streetAddress || null,
                locality: address.locality || null,
                region: address.region || null,
                postalCode: address.postalCode || null,
                country: address.country || null,
                postOfficeBoxNumber: address.postOfficeBoxNumber || null,
              })),
            );
          }

          if (
            input.associatedOrganizations &&
            input.associatedOrganizations.length > 0
          ) {
            await tx.insert(OrganizationOrganizationAssociation).values(
              input.associatedOrganizations.map((upstreamOrgId) => ({
                upstreamOrganizationId: upstreamOrgId,
                downstreamOrganizationId: newChurch.id,
                downstreamApproved: true,
                upstreamApproved: false,
                updatedAt: new Date(),
              })),
            );
          }

          return newChurch;
        });
      } catch (error) {
        moduleLogger.error(
          {
            appUserId: ctx.session.appUserId,
            context: {
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Church database mutation failed',
        );

        if (error instanceof TRPCError) {
          throw error;
        }

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create church',
        });
      }

      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          context: {
            churchId: church.id,
          },
        },
        'Church created successfully',
      );

      // Index now rather than relying on the geocode workflow, which only
      // indexes when it geocoded an address (so an address-less church would
      // never reach lc_organizations).
      await reindexOrganizations([church.id]);

      try {
        await sendOrganizationApprovalRequestEmail(
          ctx.session.appUserId,
          church,
        );
        moduleLogger.info(
          {
            appUserId: ctx.session.appUserId,
            organizationId: church.id,
          },
          'Organization approval request email workflow started',
        );
      } catch (error) {
        // Log but don't fail church creation if the email fails
        moduleLogger.error(
          {
            appUserId: ctx.session.appUserId,
            organizationId: church.id,
            context: {
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to send organization approval request email',
        );
      }

      if (input.addresses && input.addresses.length > 0) {
        try {
          await geocodeOrganization(church.id);
          moduleLogger.info(
            {
              appUserId: ctx.session.appUserId,
              context: {
                churchId: church.id,
              },
            },
            'Geocoding workflow triggered for new church addresses',
          );
        } catch (error) {
          moduleLogger.error(
            {
              appUserId: ctx.session.appUserId,
              context: {
                churchId: church.id,
                error: error instanceof Error ? error.message : String(error),
              },
            },
            'Geocoding start failed after church creation commit',
          );
        }
      }

      return { id: church.id };
    }),

  getChurches: authProcedure.query(async ({ ctx }) => {
    moduleLogger.info(
      {
        appUserId: ctx.session.appUserId,
      },
      'Fetching churches for user',
    );

    // Get memberships for this user
    const memberships = await db.query.OrganizationMembership.findMany({
      where: (t, { eq }) => eq(t.appUserId, ctx.session.appUserId),
    });

    const orgIds = memberships.map((m) => m.organizationId);
    if (orgIds.length === 0) return [];

    const churches = await db.query.Organization.findMany({
      columns: {
        id: true,
        name: true,
        type: true,
        description: true,
      },
      where: (t, { and, eq, inArray }) =>
        and(eq(t.type, 'CHURCH'), inArray(t.id, orgIds)),
    });

    return churches.map((church) => {
      const membership = memberships.find(
        (m) => m.organizationId === church.id,
      );
      return {
        ...church,
        memberships: membership
          ? [{ isAdmin: membership.isAdmin, canEdit: membership.canEdit }]
          : [],
      };
    });
  }),

  getChurchDetails: churchProcedure.query(async ({ ctx, input }) => {
    moduleLogger.info(
      {
        appUserId: ctx.session.appUserId,
      },
      'Fetching church details',
    );

    const church = await db.query.Organization.findFirst({
      where: (t, { and, eq }) =>
        and(eq(t.id, input.churchId), eq(t.type, 'CHURCH')),
      with: {
        memberships: {
          with: {
            appUser: {
              with: {
                emails: {
                  columns: { email: true, verifiedAt: true },
                },
              },
              columns: {
                id: true,
                username: true,
                fullName: true,
                avatarPath: true,
                avatarLocation: true,
              },
            },
          },
        },
        channelAssociations: {
          with: {
            channel: {
              columns: {
                id: true,
                name: true,
                visibility: true,
                createdAt: true,
              },
            },
          },
          columns: {
            officialChannel: true,
          },
        },
        leaders: {
          columns: {
            id: true,
            type: true,
            name: true,
            email: true,
            phoneNumber: true,
          },
        },
        addresses: {
          columns: {
            id: true,
            type: true,
            name: true,
            streetAddress: true,
            locality: true,
            region: true,
            postalCode: true,
            country: true,
          },
        },
      },
    });

    if (!church) {
      moduleLogger.warn(
        {
          appUserId: ctx.session.appUserId,
        },
        'Church not found',
      );

      throw new TRPCError({ code: 'NOT_FOUND' });
    }

    // Sort memberships: isAdmin desc, createdAt asc
    const sortedMemberships = [...church.memberships].sort((a, b) => {
      if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });

    const { avatarPath, avatarLocation, ...churchWithoutPath } = church;
    const avatarUrl = imageUrl(avatarLocation, avatarPath, {
      resize: mantineAvatarXl2x,
    });

    // Member email addresses are admin-only; ordinary members can call this too.
    const canSeeMemberEmails = ctx.isSiteAdmin || !!ctx.membership?.isAdmin;
    const membershipsWithAvatarUrl = sortedMemberships.map((membership) => {
      const {
        avatarPath: userAvatarPath,
        avatarLocation: userAvatarLocation,
        ...userWithoutPath
      } = membership.appUser;
      const userAvatarUrl = imageUrl(userAvatarLocation, userAvatarPath, {
        resize: mantineAvatarSm2x,
      });

      return {
        ...membership,
        appUser: {
          ...userWithoutPath,
          emails: canSeeMemberEmails ? userWithoutPath.emails : [],
          avatarUrl: userAvatarUrl,
        },
      };
    });

    return {
      ...churchWithoutPath,
      avatarUrl,
      memberships: membershipsWithAvatarUrl,
      _count: {
        memberships: church.memberships.length,
        channelAssociations: church.channelAssociations.length,
        leaders: church.leaders.length,
      },
      userMembership: ctx.membership,
    };
  }),

  getChurchMembers: churchProcedure.query(async ({ ctx, input }) => {
    const church = await db.query.Organization.findFirst({
      columns: {
        id: true,
        name: true,
        slug: true,
      },
      where: (t, { and, eq }) =>
        and(eq(t.id, input.churchId), eq(t.type, 'CHURCH')),
      with: {
        memberships: {
          with: {
            appUser: {
              columns: {
                id: true,
                username: true,
                fullName: true,
                avatarPath: true,
                avatarLocation: true,
              },
            },
          },
        },
      },
    });

    if (!church) {
      moduleLogger.warn('Church not found for members');

      throw new TRPCError({ code: 'NOT_FOUND' });
    }

    // Sort memberships: isAdmin desc, createdAt asc
    const sortedMemberships = [...church.memberships].sort((a, b) => {
      if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });

    const membershipsWithAvatarUrl = sortedMemberships.map((membership) => {
      const { avatarPath, avatarLocation, ...userWithoutPath } =
        membership.appUser;
      const avatarUrl = imageUrl(avatarLocation, avatarPath, {
        resize: mantineAvatarSm2x,
      });

      return {
        ...membership,
        appUser: {
          ...userWithoutPath,
          avatarUrl,
        },
      };
    });

    return {
      ...church,
      memberships: membershipsWithAvatarUrl,
      userMembership: ctx.membership,
    };
  }),

  inviteToChurch: churchAdminProcedure
    .input(inviteChurchMemberSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          context: {
            churchId: input.churchId,
            isAdmin: input.isAdmin,
            canEdit: input.canEdit,
          },
        },
        'Inviting user to church',
      );

      const outcome = await organizationMembership.inviteMember({
        organizationId: input.churchId,
        actorId: ctx.session.appUserId,
        email: input.email,
        isAdmin: input.isAdmin,
        canEdit: input.canEdit,
      });

      if (outcome.kind === 'INVITATION_ISSUED') {
        const logContext = {
          appUserId: ctx.session.appUserId,
          context: {
            churchId: input.churchId,
            invitationId: outcome.invitationId,
          },
        };

        if (outcome.emailDispatch.status === 'FAILED') {
          moduleLogger.error(
            {
              ...logContext,
              context: {
                ...logContext.context,
                error:
                  outcome.emailDispatch.error instanceof Error
                    ? outcome.emailDispatch.error.message
                    : String(outcome.emailDispatch.error),
              },
            },
            'Church invitation created but email start failed',
          );
        } else {
          moduleLogger.info(
            logContext,
            'Church invitation created and email sent',
          );
        }
      }

      return { success: true, message: 'Invitation sent successfully' };
    }),

  getChurchInvitations: churchAdminProcedure
    .input(churchQuerySchema)
    .query(({ input }) =>
      organizationMembership.listInvitations({
        organizationId: input.churchId,
      }),
    ),

  cancelChurchInvitation: churchAdminProcedure
    .input(cancelChurchInvitationSchema)
    .mutation(async ({ input }) => {
      try {
        await organizationMembership.cancelInvitation({
          organizationId: input.churchId,
          invitationId: input.invitationId,
        });
      } catch (error) {
        if (
          error instanceof OrganizationMembershipError &&
          error.code === 'INVITATION_NOT_FOUND'
        ) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Invitation not found',
          });
        }
        throw error;
      }

      return { success: true };
    }),

  resendChurchInvitation: churchAdminProcedure
    .input(resendChurchInvitationSchema)
    .mutation(async ({ ctx, input }) => {
      let outcome: ResendInvitationOutcome;
      try {
        outcome = await organizationMembership.resendInvitation({
          organizationId: input.churchId,
          invitationId: input.invitationId,
        });
      } catch (error) {
        if (error instanceof OrganizationMembershipError) {
          if (error.code === 'INVITATION_NOT_FOUND') {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Invitation not found',
            });
          }
          if (error.code === 'INVITATION_NOT_PENDING') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Can only resend pending invitations',
            });
          }
        }
        throw error;
      }

      const logContext = {
        appUserId: ctx.session.appUserId,
        context: {
          churchId: input.churchId,
          invitationId: outcome.invitationId,
        },
      };
      if (outcome.emailDispatch.status === 'FAILED') {
        moduleLogger.error(
          {
            ...logContext,
            context: {
              ...logContext.context,
              error:
                outcome.emailDispatch.error instanceof Error
                  ? outcome.emailDispatch.error.message
                  : String(outcome.emailDispatch.error),
            },
          },
          'Church invitation expiration updated but email start failed',
        );
      } else {
        moduleLogger.info(logContext, 'Church invitation resent');
      }

      return { success: true };
    }),

  removeChurchMember: churchAdminProcedure
    .input(removeChurchMemberSchema)
    .mutation(async ({ ctx, input }) => {
      const logContext = {
        context: {
          churchId: input.churchId,
          memberToRemove: input.appUserId,
          removedBy: ctx.session.appUserId,
        },
      };
      moduleLogger.info(logContext, 'Removing church member');

      try {
        const outcome = await organizationMembership.removeMember({
          organizationId: input.churchId,
          appUserId: input.appUserId,
        });

        moduleLogger.info(
          {
            context: {
              churchId: input.churchId,
              memberRemoved: input.appUserId,
              removedBy: ctx.session.appUserId,
              wasAdmin: outcome.wasAdmin,
            },
          },
          'Church member removed successfully',
        );

        return { success: true };
      } catch (error) {
        if (error instanceof OrganizationMembershipError) {
          if (error.code === 'MEMBERSHIP_NOT_FOUND') {
            moduleLogger.warn(logContext, 'Membership not found');
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Membership not found',
            });
          }
          if (error.code === 'LAST_ADMIN') {
            moduleLogger.warn(
              logContext,
              'Cannot remove last admin from church',
            );
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Cannot remove the last admin from the church',
            });
          }
        }

        moduleLogger.error(
          {
            context: {
              ...logContext.context,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to remove church member',
        );
        throw error;
      }
    }),

  searchChannels: churchAdminProcedure
    .input(channelSearchChurchSchema)
    .query(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          context: {
            churchId: input.churchId,
            query: input.query,
          },
        },
        'Searching channels for church',
      );

      // Get channel IDs already associated with this church
      const existingAssociations =
        await db.query.OrganizationChannelAssociation.findMany({
          where: (t, { eq }) => eq(t.organizationId, input.churchId),
          columns: { channelId: true },
        });
      const associatedChannelIds = existingAssociations.map((a) => a.channelId);

      const channelsQuery = db.query.Channel.findMany({
        columns: {
          id: true,
          name: true,
          slug: true,
          visibility: true,
          description: true,
        },
        where: (t, { and, eq, notInArray, ilike, isNotNull, isNull }) => {
          const escapedQuery = input.query
            .replace(/\\/g, '\\\\')
            .replace(/%/g, '\\%')
            .replace(/_/g, '\\_');
          // Only public, approved, non-deleted channels can be linked. A church
          // admin must not be able to discover or endorse private/unapproved
          // channels (which would also expose their metadata publicly).
          const baseCondition = and(
            ilike(t.name, `%${escapedQuery}%`),
            eq(t.visibility, 'PUBLIC'),
            isNotNull(t.approvedAt),
            isNull(t.deletedAt),
          );
          if (associatedChannelIds.length > 0) {
            return and(baseCondition, notInArray(t.id, associatedChannelIds));
          }
          return baseCondition;
        },
        limit: 10,
      });

      const channels = await channelsQuery;

      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          context: {
            churchId: input.churchId,
            query: input.query,
            resultCount: channels.length,
          },
        },
        'Channel search completed',
      );

      return channels;
    }),

  linkChannel: churchAdminProcedure
    .input(linkChannelSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          channelId: input.channelId,
          context: {
            churchId: input.churchId,
            officialChannel: input.officialChannel,
            linkedBy: ctx.session.appUserId,
          },
        },
        'Linking channel to church',
      );

      try {
        // Only allow linking public, approved, non-deleted channels. Without
        // this, a church admin could associate (and thereby publicly surface) an
        // arbitrary private/unapproved channel by id.
        const channel = await db.query.Channel.findFirst({
          columns: { id: true },
          where: (t, { and, eq, isNotNull, isNull }) =>
            and(
              eq(t.id, input.channelId),
              eq(t.visibility, 'PUBLIC'),
              isNotNull(t.approvedAt),
              isNull(t.deletedAt),
            ),
        });

        if (!channel) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Channel not found',
          });
        }

        await db.insert(OrganizationChannelAssociation).values({
          organizationId: input.churchId,
          channelId: input.channelId,
          officialChannel: input.officialChannel,
          updatedAt: new Date(),
        });

        moduleLogger.info(
          {
            channelId: input.channelId,
            context: {
              churchId: input.churchId,
              officialChannel: input.officialChannel,
              linkedBy: ctx.session.appUserId,
            },
          },
          'Channel linked to church successfully',
        );

        return { success: true };
      } catch (error) {
        moduleLogger.error(
          {
            channelId: input.channelId,
            context: {
              churchId: input.churchId,
              linkedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to link channel to church',
        );
        throw error;
      }
    }),

  unlinkChannel: churchAdminProcedure
    .input(unlinkChannelSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          channelId: input.channelId,
          context: {
            churchId: input.churchId,
            unlinkedBy: ctx.session.appUserId,
          },
        },
        'Unlinking channel from church',
      );

      try {
        const association =
          await db.query.OrganizationChannelAssociation.findFirst({
            where: (t, { and, eq }) =>
              and(
                eq(t.organizationId, input.churchId),
                eq(t.channelId, input.channelId),
              ),
            columns: { organizationId: true },
          });

        if (!association) {
          moduleLogger.warn(
            {
              channelId: input.channelId,
              context: {
                churchId: input.churchId,
                unlinkedBy: ctx.session.appUserId,
              },
            },
            'Channel association not found',
          );
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Channel association not found',
          });
        }

        await db
          .delete(OrganizationChannelAssociation)
          .where(
            and(
              eq(OrganizationChannelAssociation.organizationId, input.churchId),
              eq(OrganizationChannelAssociation.channelId, input.channelId),
            ),
          );

        moduleLogger.info(
          {
            channelId: input.channelId,
            context: {
              churchId: input.churchId,
              unlinkedBy: ctx.session.appUserId,
            },
          },
          'Channel unlinked from church successfully',
        );

        return { success: true };
      } catch (error) {
        moduleLogger.error(
          {
            channelId: input.channelId,
            context: {
              churchId: input.churchId,
              unlinkedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to unlink channel from church',
        );
        throw error;
      }
    }),

  addLeader: churchAdminProcedure
    .input(addLeaderSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          context: {
            churchId: input.churchId,
            leaderType: input.type,
            leaderName: input.name,
            addedBy: ctx.session.appUserId,
          },
        },
        'Adding church leader',
      );

      try {
        const [leader] = await db
          .insert(OrganizationLeader)
          .values({
            organizationId: input.churchId,
            type: input.type,
            name: input.name,
            email: input.email || null,
            phoneNumber: input.phoneNumber || null,
          })
          .returning();

        moduleLogger.info(
          {
            context: {
              churchId: input.churchId,
              leaderId: leader?.id,
              leaderType: input.type,
              leaderName: input.name,
              addedBy: ctx.session.appUserId,
            },
          },
          'Church leader added successfully',
        );

        return { success: true };
      } catch (error) {
        moduleLogger.error(
          {
            context: {
              churchId: input.churchId,
              leaderType: input.type,
              leaderName: input.name,
              addedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to add church leader',
        );
        throw error;
      }
    }),

  updateLeader: churchAdminProcedure
    .input(updateLeaderSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          context: {
            leaderId: input.leaderId,
            leaderType: input.type,
            leaderName: input.name,
            updatedBy: ctx.session.appUserId,
          },
        },
        'Updating church leader',
      );

      try {
        const [updatedLeader] = await db
          .update(OrganizationLeader)
          .set({
            type: input.type,
            name: input.name,
            email: input.email || null,
            phoneNumber: input.phoneNumber || null,
          })
          .where(
            and(
              eq(OrganizationLeader.id, input.leaderId),
              eq(OrganizationLeader.organizationId, input.churchId),
            ),
          )
          .returning({ id: OrganizationLeader.id });

        if (!updatedLeader) {
          throw new TRPCError({ code: 'NOT_FOUND' });
        }

        moduleLogger.info(
          {
            context: {
              leaderId: input.leaderId,
              leaderType: input.type,
              leaderName: input.name,
              updatedBy: ctx.session.appUserId,
            },
          },
          'Church leader updated successfully',
        );

        return { success: true };
      } catch (error) {
        moduleLogger.error(
          {
            context: {
              leaderId: input.leaderId,
              leaderType: input.type,
              leaderName: input.name,
              updatedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to update church leader',
        );
        throw error;
      }
    }),

  removeLeader: churchAdminProcedure
    .input(removeLeaderSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          context: {
            leaderId: input.leaderId,
            removedBy: ctx.session.appUserId,
          },
        },
        'Removing church leader',
      );

      try {
        // Scope the lookup and delete to the authorized church. The caller only
        // proved admin rights to input.churchId, so a leader id from another
        // church must not be deletable here.
        const leader = await db.query.OrganizationLeader.findFirst({
          where: (t, { and, eq }) =>
            and(eq(t.id, input.leaderId), eq(t.organizationId, input.churchId)),
          columns: { id: true },
        });

        if (!leader) {
          moduleLogger.warn(
            {
              context: {
                leaderId: input.leaderId,
                removedBy: ctx.session.appUserId,
              },
            },
            'Church leader not found',
          );
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Leader not found',
          });
        }

        await db
          .delete(OrganizationLeader)
          .where(
            and(
              eq(OrganizationLeader.id, input.leaderId),
              eq(OrganizationLeader.organizationId, input.churchId),
            ),
          );

        moduleLogger.info(
          {
            context: {
              leaderId: input.leaderId,
              removedBy: ctx.session.appUserId,
            },
          },
          'Church leader removed successfully',
        );

        return { success: true };
      } catch (error) {
        moduleLogger.error(
          {
            context: {
              leaderId: input.leaderId,
              removedBy: ctx.session.appUserId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Failed to remove church leader',
        );
        throw error;
      }
    }),

  getChurchForEdit: churchAdminProcedure.query(async ({ ctx, input }) => {
    moduleLogger.info(
      {
        appUserId: ctx.session.appUserId,
      },
      'Fetching church for edit',
    );

    const church = await db.query.Organization.findFirst({
      columns: {
        id: true,
        name: true,
        description: true,
        websiteUrl: true,
        primaryEmail: true,
        primaryPhoneNumber: true,
        avatarPath: true,
        avatarLocation: true,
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
      },
      where: (t, { and, eq }) =>
        and(eq(t.id, input.churchId), eq(t.type, 'CHURCH')),
      with: {
        tags: {
          columns: { tagSlug: true },
        },
        upstreamOrganizationAssociations: {
          columns: {
            upstreamOrganizationId: true,
            upstreamApproved: true,
          },
        },
        addresses: {
          columns: {
            type: true,
            name: true,
            streetAddress: true,
            locality: true,
            region: true,
            postalCode: true,
            country: true,
            postOfficeBoxNumber: true,
          },
        },
      },
    });

    if (!church) {
      moduleLogger.warn(
        {
          appUserId: ctx.session.appUserId,
        },
        'Church not found for edit',
      );

      throw new TRPCError({ code: 'NOT_FOUND' });
    }

    const { avatarPath, avatarLocation, ...restChurch } = church;
    const avatarUrl = imageUrl(avatarLocation, avatarPath, {
      resize: mantineAvatarLg2x,
    });

    // Transform tags to a flat array of strings and associated organizations
    return {
      ...restChurch,
      avatarUrl,
      tags: church.tags.map((tag) => tag.tagSlug),
      associatedOrganizations: church.upstreamOrganizationAssociations.map(
        (assoc) => assoc.upstreamOrganizationId,
      ),
      associatedOrganizationsWithStatus:
        church.upstreamOrganizationAssociations.map((assoc) => ({
          organizationId: assoc.upstreamOrganizationId,
          upstreamApproved: assoc.upstreamApproved,
        })),
    };
  }),

  updateChurch: churchAdminProcedure
    .input(updateChurchSchema)
    .mutation(async ({ ctx, input }) => {
      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          context: {
            churchId: input.churchId,
          },
        },
        'Updating church',
      );

      // Upstream partners removed below drop this church from their indexed
      // association arrays, so they need re-indexing too.
      const previousUpstreamIds =
        input.associatedOrganizations !== undefined
          ? (
              await db.query.OrganizationOrganizationAssociation.findMany({
                columns: { upstreamOrganizationId: true },
                where: (t, { eq }) =>
                  eq(t.downstreamOrganizationId, input.churchId),
              })
            ).map((a) => a.upstreamOrganizationId)
          : [];

      let hasNewAddresses: boolean;
      try {
        hasNewAddresses = await db.transaction(async (tx) => {
          let createdNewAddress = false;
          // Handle tag updates if provided
          if (input.tags !== undefined) {
            // First, delete all existing tags
            await tx
              .delete(OrganizationTagInstance)
              .where(
                eq(OrganizationTagInstance.organizationId, input.churchId),
              );

            // Then, create new tag instances if tags are provided
            if (input.tags.length > 0) {
              await tx.insert(OrganizationTagInstance).values(
                input.tags.map((tagSlug) => ({
                  organizationId: input.churchId,
                  tagSlug,
                })),
              );
            }
          }

          // Handle organization associations if provided. Diff against the
          // existing links rather than replacing them: a partner the church
          // keeps must keep its approval, and only newly added partners start
          // out pending.
          if (input.associatedOrganizations !== undefined) {
            const desired = new Set(input.associatedOrganizations);
            const existing = new Set(
              (
                await tx.query.OrganizationOrganizationAssociation.findMany({
                  columns: { upstreamOrganizationId: true },
                  where: (t, { eq }) =>
                    eq(t.downstreamOrganizationId, input.churchId),
                })
              ).map((a) => a.upstreamOrganizationId),
            );

            const removed = [...existing].filter((id) => !desired.has(id));
            if (removed.length > 0) {
              await tx
                .delete(OrganizationOrganizationAssociation)
                .where(
                  and(
                    eq(
                      OrganizationOrganizationAssociation.downstreamOrganizationId,
                      input.churchId,
                    ),
                    inArray(
                      OrganizationOrganizationAssociation.upstreamOrganizationId,
                      removed,
                    ),
                  ),
                );
            }

            const added = [...desired].filter((id) => !existing.has(id));
            if (added.length > 0) {
              await tx.insert(OrganizationOrganizationAssociation).values(
                added.map((upstreamOrgId) => ({
                  upstreamOrganizationId: upstreamOrgId,
                  downstreamOrganizationId: input.churchId,
                  downstreamApproved: true, // Church automatically approves being downstream
                  upstreamApproved: false, // Upstream organization needs to approve
                  updatedAt: new Date(),
                })),
              );
            }
          }

          // Handle addresses if provided
          if (input.addresses !== undefined) {
            // Fetch existing addresses with their geocoding data
            const existingAddresses =
              await tx.query.OrganizationAddress.findMany({
                where: (t, { eq }) => eq(t.organizationId, input.churchId),
              });

            // Input omits blank optional fields while Postgres returns them as
            // null. Compare their persisted representation so an unchanged
            // address retains its geocoding data.
            const nullableAddressFields = [
              'name',
              'streetAddress',
              'locality',
              'region',
              'postalCode',
              'country',
              'postOfficeBoxNumber',
            ] as const;
            const addressesMatch = (
              a: Record<string, unknown>,
              b: Record<string, unknown>,
            ): boolean =>
              a.type === b.type &&
              nullableAddressFields.every(
                (field) => (a[field] || null) === (b[field] || null),
              );

            // Track which existing addresses we're keeping
            const existingAddressIdsToKeep = new Set<string>();

            // Process each input address
            for (const inputAddress of input.addresses) {
              // Check if this address already exists
              const matchingExisting = existingAddresses.find(
                (existing) =>
                  !existingAddressIdsToKeep.has(existing.id) &&
                  addressesMatch(inputAddress, existing),
              );

              if (matchingExisting) {
                // Address unchanged, keep it with its geocoding data
                existingAddressIdsToKeep.add(matchingExisting.id);
              } else {
                // New or changed address, create it
                await tx.insert(OrganizationAddress).values({
                  organizationId: input.churchId,
                  type: inputAddress.type,
                  name: inputAddress.name || null,
                  streetAddress: inputAddress.streetAddress || null,
                  locality: inputAddress.locality || null,
                  region: inputAddress.region || null,
                  postalCode: inputAddress.postalCode || null,
                  country: inputAddress.country || null,
                  postOfficeBoxNumber: inputAddress.postOfficeBoxNumber || null,
                });
                createdNewAddress = true;
              }
            }

            // Delete addresses that are no longer in the input
            const addressIdsToDelete = existingAddresses
              .filter((existing) => !existingAddressIdsToKeep.has(existing.id))
              .map((addr) => addr.id);

            if (addressIdsToDelete.length > 0) {
              await tx
                .delete(OrganizationAddress)
                .where(inArray(OrganizationAddress.id, addressIdsToDelete));
            }
          }

          await tx
            .update(Organization)
            .set({
              name: input.name,
              description: input.description || null,
              websiteUrl: input.websiteUrl || null,
              primaryEmail: input.primaryEmail || null,
              primaryPhoneNumber: input.primaryPhoneNumber || null,
              facebookUrl: input.facebookUrl || null,
              instagramUrl: input.instagramUrl || null,
              xUrl: input.xUrl || null,
              youtubeUrl: input.youtubeUrl || null,
              tiktokUrl: input.tiktokUrl || null,
              linkedinUrl: input.linkedinUrl || null,
              threadsUrl: input.threadsUrl || null,
              applePodcastsUrl: input.applePodcastsUrl || null,
              spotifyUrl: input.spotifyUrl || null,
              rssUrl: input.rssUrl || null,
              updatedAt: new Date(),
            })
            .where(eq(Organization.id, input.churchId));
          return createdNewAddress;
        });
      } catch (error) {
        moduleLogger.error(
          {
            appUserId: ctx.session.appUserId,
            context: {
              churchId: input.churchId,
              error: error instanceof Error ? error.message : String(error),
            },
          },
          'Church database mutation failed',
        );

        if (error instanceof TRPCError) {
          throw error;
        }

        return { error: 'Error updating church, please try again!' };
      }

      moduleLogger.info(
        {
          appUserId: ctx.session.appUserId,
          context: {
            churchId: input.churchId,
          },
        },
        'Church updated successfully',
      );

      // Name, description, tags, addresses, and associations are all indexed;
      // the geocode workflow below only re-indexes when it geocodes something.
      await reindexOrganizations([input.churchId, ...previousUpstreamIds]);

      if (hasNewAddresses) {
        try {
          await geocodeOrganization(input.churchId);
          moduleLogger.info(
            {
              appUserId: ctx.session.appUserId,
              context: {
                churchId: input.churchId,
              },
            },
            'Geocoding workflow triggered for new church addresses',
          );
        } catch (error) {
          moduleLogger.error(
            {
              appUserId: ctx.session.appUserId,
              context: {
                churchId: input.churchId,
                error: error instanceof Error ? error.message : String(error),
              },
            },
            'Geocoding start failed after church update commit',
          );
        }
      }

      return { error: false };
    }),

  createMultipartUpload: churchAdminProcedure
    .input(multipartUploadSchema)
    .mutation(async ({ ctx, input: { churchId, uploadMimeType, bytes } }) => {
      await enforceImageUploadLimit(ctx.session.appUserId);

      // The organization avatar always belongs to the authorized church. Ignore
      // any client-supplied targetId: trusting it would let a church admin
      // overwrite another organization's avatar by passing its id.
      const targetId = churchId;

      const location = await placeImageUpload(bytes);

      const { uploadKey, uploadId } =
        await location.ingest.createMultipartUpload(targetId, uploadMimeType);

      await handleMultipartMediaUpload(
        targetId,
        location.id,
        uploadId,
        uploadKey,
        'organizationAvatar',
      );

      const urls = await location.ingest.createPresignedPartUploadUrls(
        uploadId,
        uploadKey,
        bytes,
      );

      return {
        s3UploadKey: uploadKey,
        s3UploadId: uploadId,
        partSize: PART_SIZE,
        urls,
      };
    }),

  finalizeMultipartUpload: churchAdminProcedure
    .input(finalizeMultipartUploadSchema)
    .mutation(
      async ({
        ctx,
        input: { churchId, s3UploadId, s3UploadKey, s3PartETags },
      }) => {
        const userId = ctx.session?.appUserId;
        invariant(userId, 'No user found');
        // Only this church's avatar upload (createMultipartUpload keys it
        // under the church id), not another route's upload.
        if (multipartKeyTargetId(s3UploadKey) !== churchId.toLowerCase()) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Upload not found',
          });
        }
        await completeMultipartMediaUpload(
          s3UploadId,
          s3UploadKey,
          s3PartETags,
          userId,
        );

        return true;
      },
    ),
});
