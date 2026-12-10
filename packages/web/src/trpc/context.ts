import type { FetchCreateContextFnOptions } from '@trpc/server/adapters/fetch';

import type { ApiAuth } from '@/api/auth';
import { getSession } from '@/util/auth';
import type { RateLimitSubject } from '@/util/rate-limit';

export async function createContext({
  req,
  resHeaders,
}: FetchCreateContextFnOptions) {
  const session = await getSession();
  const isSiteAdmin = session?.appUser?.role === 'ADMIN';

  return {
    session,
    req,
    resHeaders,
    isSiteAdmin,
    // Web requests are limited per IP. Callers that verify a finer-grained
    // client identity (the MCP endpoint's signed sessions) set this instead.
    rateLimitSubject: null as RateLimitSubject | null,
    // The public API (/api/v1) sets this so its request bodies never reach
    // the tRPC logging middleware (docs/security.md).
    omitProcedureInputFromLogs: false,
  };
}

export type Context = Awaited<ReturnType<typeof createContext>> & {
  /**
   * Set only on public API requests (api/auth.ts): the bearer credential's
   * owner, scopes and channel restriction. Web and MCP requests leave it
   * unset, so API scope checks can never pass for a cookie session.
   */
  apiAuth?: ApiAuth;
};
