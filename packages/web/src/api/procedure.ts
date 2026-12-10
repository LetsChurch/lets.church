/**
 * The base for every public API procedure (api/router.ts).
 *
 * It runs after the usual logging and maintenance middleware and enforces, in
 * one place so no procedure can forget:
 *
 * - an API credential (`ctx.apiAuth`, set only by the /api/v1 handler; a
 *   cookie session never satisfies it),
 * - the scope the procedure declares in `meta.scope`, which every API
 *   procedure must declare (a missing scope fails closed),
 * - the credential's channel restriction, for any input with a `channelId`.
 *
 * What the owner may do in a channel is still decided by the dashboard
 * procedures underneath; this only narrows it.
 */
import { TRPCError } from '@trpc/server';

import { IncomingIdSchema } from '@/schemas/common';
import { middleware, publicProcedure } from '@/trpc/trpc';

import type { ApiAuth } from './auth';

/** Whether `auth` may act in `channelId` (always, unless restricted). */
export function credentialAllowsChannel(auth: ApiAuth, channelId: string) {
  return auth.channelIds === null || auth.channelIds.has(channelId);
}

const apiGuard = middleware(async ({ ctx, meta, path, getRawInput, next }) => {
  const auth = ctx.apiAuth;
  if (!auth || !ctx.session) {
    throw new TRPCError({ code: 'UNAUTHORIZED' });
  }

  const scope = meta?.scope;
  if (!scope) {
    // A procedure in the API router without a scope is a bug; refuse rather
    // than expose it to every credential.
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: `API procedure ${path} declares no scope.`,
    });
  }
  if (!auth.scopes.has(scope)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: `This credential is missing the "${scope}" scope.`,
    });
  }

  // Checked against the raw input so it runs before, and independently of,
  // each procedure's own parsing. An id that doesn't parse is left for the
  // input schema to reject.
  if (auth.channelIds !== null) {
    const raw = await getRawInput();
    const rawChannelId =
      raw && typeof raw === 'object' && 'channelId' in raw
        ? raw.channelId
        : undefined;
    if (rawChannelId !== undefined) {
      const parsed = IncomingIdSchema.safeParse(rawChannelId);
      if (parsed.success && !credentialAllowsChannel(auth, parsed.data)) {
        // Same answer as a channel the owner can't see at all.
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Not found.' });
      }
    }
  }

  const result = await next({
    ctx: { ...ctx, session: ctx.session, apiAuth: auth },
  });
  // The credential is valid by now. The dashboard procedures underneath
  // answer UNAUTHORIZED for "not a member of this channel"; over the API
  // that must not read as a bad credential (401), or clients would refresh
  // or discard a working token. It is a permission failure.
  if (!result.ok && result.error.code === 'UNAUTHORIZED') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You do not have access to this channel.',
      cause: result.error,
    });
  }
  return result;
});

export const apiProcedure = publicProcedure.use(apiGuard);
