import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { Context } from '@/trpc/context';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
});

vi.mock('@/util/maintenance', () => ({
  getMaintenanceConfig: async () => ({ maintenanceMode: false }),
}));
vi.mock('@/util/logger', () => {
  const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  return { default: { ...log, child: () => log } };
});

const { router } = await import('@/trpc/trpc');
const { apiProcedure } = await import('./procedure');
type ApiAuth = import('./auth').ApiAuth;

const USER_ID = '22222222-2222-4222-8222-222222222222';
const ALLOWED = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';

const run = vi.fn();
const testRouter = router({
  read: apiProcedure
    .meta({ scope: 'uploads:read' })
    .input(z.object({ channelId: z.string() }).optional())
    .query(({ ctx }) => {
      run();
      return ctx.apiAuth.credentialId;
    }),
  unscoped: apiProcedure.query(() => {
    run();
    return 'reached';
  }),
  // A dashboard procedure saying "not a member of this channel".
  notMember: apiProcedure.meta({ scope: 'uploads:read' }).query(() => {
    throw new TRPCError({ code: 'UNAUTHORIZED' });
  }),
});

function caller(auth: Partial<ApiAuth> | null) {
  const apiAuth: ApiAuth | undefined = auth
    ? {
        kind: 'api-key',
        credentialId: 'key:k',
        appUser: {
          id: USER_ID,
          statementOfTheologyAcceptedAt: null,
          termsAcceptedAt: null,
        },
        scopes: new Set(['uploads:read']),
        channelIds: null,
        createdAt: new Date(),
        expiresAt: null,
        ...auth,
      }
    : undefined;
  const ctx: Context = {
    session: {
      id: 'key:k',
      appUserId: USER_ID,
      createdAt: new Date(),
      authenticatedAt: new Date(0),
      updatedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      deletedAt: null,
      appUser: {
        id: USER_ID,
        role: 'USER',
        bannedAt: null,
        deletedAt: null,
        statementOfTheologyAcceptedAt: null,
        termsAcceptedAt: null,
      },
    },
    req: new Request('https://lets.church/api/v1/x'),
    resHeaders: new Headers(),
    isSiteAdmin: false,
    rateLimitSubject: null,
    omitProcedureInputFromLogs: true,
    apiAuth,
  };
  return testRouter.createCaller(ctx);
}

async function code(promise: Promise<unknown>) {
  const error = await promise.catch((e: unknown) => e);
  return error instanceof TRPCError ? error.code : 'OK';
}

beforeEach(() => run.mockClear());

describe('apiProcedure', () => {
  it('runs with a credential that has the scope', async () => {
    await expect(caller({}).read()).resolves.toBe('key:k');
  });

  it('refuses a cookie session (no API credential)', async () => {
    expect(await code(caller(null).read())).toBe('UNAUTHORIZED');
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a credential without the scope', async () => {
    expect(
      await code(caller({ scopes: new Set(['series:read']) }).read()),
    ).toBe('FORBIDDEN');
    expect(run).not.toHaveBeenCalled();
  });

  it('fails closed for a procedure that declares no scope', async () => {
    expect(await code(caller({}).unscoped())).toBe('INTERNAL_SERVER_ERROR');
    expect(run).not.toHaveBeenCalled();
  });

  it('reports a post-authentication UNAUTHORIZED as FORBIDDEN', async () => {
    // A 401 would tell clients their (valid) credential is bad.
    expect(await code(caller({}).notMember())).toBe('FORBIDDEN');
  });

  describe('channel restriction', () => {
    const restricted = () => caller({ channelIds: new Set([ALLOWED]) });

    it('allows a listed channel', async () => {
      expect(await code(restricted().read({ channelId: ALLOWED }))).toBe('OK');
    });

    it('allows a listed channel by its upper-cased id', async () => {
      expect(
        await code(restricted().read({ channelId: ALLOWED.toUpperCase() })),
      ).toBe('OK');
    });

    it('hides other channels as not found', async () => {
      expect(await code(restricted().read({ channelId: OTHER }))).toBe(
        'NOT_FOUND',
      );
      expect(run).not.toHaveBeenCalled();
    });

    it('does not restrict an unrestricted credential', async () => {
      expect(await code(caller({}).read({ channelId: OTHER }))).toBe('OK');
    });

    it('does not apply to input without a channel', async () => {
      expect(await code(restricted().read())).toBe('OK');
    });
  });
});
