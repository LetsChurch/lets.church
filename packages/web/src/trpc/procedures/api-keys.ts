/**
 * Managing the signed-in user's API keys (see `util/api-key.ts`).
 *
 * These procedures are reachable only through `/trpc`, whose context comes
 * from the `lc-session` cookie. The public API never routes to them, so a key
 * can't list, create, or revoke keys: a leaked key can't be used to mint a
 * replacement for itself.
 */
import { AppApiKey, AppSession, ChannelMembership, db } from '@letschurch/db';
import { TRPCError } from '@trpc/server';
import { and, asc, count, eq, gt, inArray, isNull, or } from 'drizzle-orm';

import { normalizeScopes } from '@/api/scopes';
import {
  API_KEY_MAX_ACTIVE,
  createApiKeySchema,
  revokeApiKeySchema,
} from '@/schemas/api-keys';
import {
  generateApiKey,
  lockApiKeysForUser,
  usableApiKeyFilter,
} from '@/util/api-key';
import logger from '@/util/logger';
import { consumeTokenBucketWithFallback } from '@/util/rate-limit';
import {
  isRecentlyAuthenticated,
  REAUTH_REQUIRED,
} from '@/util/two-factor/reauth-window';

import { authProcedure } from '../trpc';

const moduleLogger = logger.child({
  module: 'trpc/procedures/api-keys',
});

// Creating keys is rare. This only stops a script from churning through them:
// a burst of 10, refilling one every ten minutes.
const CREATE_BUCKET = { capacity: 10, refillTokensPerSecond: 1 / 600 };

const DAY_MS = 86_400_000;

export const apiKeyProcedures = {
  /** The user's keys that haven't been deleted, oldest first. Never the token. */
  list: authProcedure.query(async ({ ctx }) => {
    const now = new Date();
    const keys = await db
      .select({
        id: AppApiKey.id,
        name: AppApiKey.name,
        tokenPrefix: AppApiKey.tokenPrefix,
        scopes: AppApiKey.scopes,
        channelIds: AppApiKey.channelIds,
        createdAt: AppApiKey.createdAt,
        lastUsedAt: AppApiKey.lastUsedAt,
        expiresAt: AppApiKey.expiresAt,
      })
      .from(AppApiKey)
      .where(
        and(
          eq(AppApiKey.appUserId, ctx.session.appUserId),
          isNull(AppApiKey.revokedAt),
        ),
      )
      .orderBy(asc(AppApiKey.createdAt), asc(AppApiKey.id));

    return keys.map((key) => ({
      ...key,
      // Listed until deleted so the owner can see why a client stopped working.
      expired: key.expiresAt !== null && key.expiresAt <= now,
    }));
  }),

  /** Create a key. The response is the only time its token is available. */
  create: authProcedure
    .input(createApiKeySchema)
    .mutation(async ({ ctx, input }) => {
      const appUserId = ctx.session.appUserId;

      // A key outlives the session that made it (signing other sessions out
      // keeps keys), so a stolen session must not be able to mint one.
      if (!isRecentlyAuthenticated(ctx.session)) return REAUTH_REQUIRED;

      const limit = await consumeTokenBucketWithFallback({
        key: `api-key-create:${appUserId}`,
        cost: 1,
        ...CREATE_BUCKET,
      });
      if (!limit.allowed) {
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: `Too many API keys created. Try again in ${Math.ceil(limit.retryAfterSeconds / 60)} minutes.`,
        });
      }

      // A key may only be limited to channels its owner can upload to; an id
      // outside that set reads as not found, like any other channel.
      const channelIds = input.channelIds
        ? [...new Set(input.channelIds)]
        : null;
      if (channelIds) {
        const memberships = await db
          .select({ channelId: ChannelMembership.channelId })
          .from(ChannelMembership)
          .where(
            and(
              eq(ChannelMembership.appUserId, appUserId),
              inArray(ChannelMembership.channelId, channelIds),
              or(
                eq(ChannelMembership.canUpload, true),
                eq(ChannelMembership.isAdmin, true),
              ),
            ),
          );
        if (memberships.length !== channelIds.length) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Channel not found',
          });
        }
      }

      const now = new Date();
      const { token, tokenHash, tokenPrefix } = generateApiKey();
      const expiresAt =
        input.expiresInDays === null
          ? null
          : new Date(now.getTime() + input.expiresInDays * DAY_MS);

      const key = await db.transaction(async (tx) => {
        // Same lock as revokeApiKeysForUser: serialize creates with each
        // other and with account-wide revocation (password reset / takeover).
        await lockApiKeysForUser(tx, appUserId);

        // Fresh clock after the lock: a create that waited past the session's
        // expiresAt must not still pass on the pre-lock `now`.
        const checkedAt = new Date();

        // ctx.session was resolved at request start. If recovery revoked it
        // (or it expired) while we waited on the lock, refuse rather than mint
        // a key for a session that is no longer valid.
        const [session] = await tx
          .select({ id: AppSession.id })
          .from(AppSession)
          .where(
            and(
              eq(AppSession.id, ctx.session.id),
              eq(AppSession.appUserId, appUserId),
              isNull(AppSession.deletedAt),
              gt(AppSession.expiresAt, checkedAt),
            ),
          )
          .limit(1);
        if (!session) {
          throw new TRPCError({ code: 'UNAUTHORIZED' });
        }

        const [active] = await tx
          .select({ value: count() })
          .from(AppApiKey)
          .where(
            and(
              eq(AppApiKey.appUserId, appUserId),
              usableApiKeyFilter(checkedAt),
            ),
          );
        if ((active?.value ?? 0) >= API_KEY_MAX_ACTIVE) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `You can have at most ${API_KEY_MAX_ACTIVE} API keys. Delete one you no longer use first.`,
          });
        }

        const [created] = await tx
          .insert(AppApiKey)
          .values({
            appUserId,
            name: input.name,
            tokenHash,
            tokenPrefix,
            scopes: [...normalizeScopes(input.scopes)],
            channelIds,
            expiresAt,
          })
          .returning({
            id: AppApiKey.id,
            name: AppApiKey.name,
            tokenPrefix: AppApiKey.tokenPrefix,
            scopes: AppApiKey.scopes,
            channelIds: AppApiKey.channelIds,
            createdAt: AppApiKey.createdAt,
            expiresAt: AppApiKey.expiresAt,
          });
        if (!created) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to create API key',
          });
        }
        return created;
      });

      moduleLogger.info(
        { appUserId, context: { apiKeyId: key.id } },
        'Created API key',
      );

      return { ...key, token };
    }),

  /** Delete a key: it stops working immediately and leaves the list. */
  revoke: authProcedure
    .input(revokeApiKeySchema)
    .mutation(async ({ ctx, input }) => {
      const [revoked] = await db
        .update(AppApiKey)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(AppApiKey.id, input.keyId),
            // Only the owner's own key; another user's id reads as not found.
            eq(AppApiKey.appUserId, ctx.session.appUserId),
            isNull(AppApiKey.revokedAt),
          ),
        )
        .returning({ id: AppApiKey.id });

      if (!revoked) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'API key not found',
        });
      }

      moduleLogger.info(
        { appUserId: ctx.session.appUserId, context: { apiKeyId: revoked.id } },
        'Revoked API key',
      );

      return { id: revoked.id };
    }),
};
