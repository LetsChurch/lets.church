/**
 * Safe retries for API mutations that create things (docs/api.md,
 * "Retrying requests").
 *
 * A client sends the same optional `idempotencyKey` (a UUID it generates) on
 * every retry of one operation. The first request records a compact result;
 * a retry with the same key gets a response built from that result instead
 * of creating a second upload, series or speaker. It's an input field rather
 * than the usual `Idempotency-Key` header so it lands in the generated
 * OpenAPI document and in every generated client.
 *
 * - Same key, first request still running: 409 CONFLICT; retry shortly.
 * - Same key, different request body: 422; that is a client bug.
 * - A claim left unfinished for `IDEMPOTENCY_STALE_CLAIM_MS` is reclaimed.
 * - Records expire after `IDEMPOTENCY_TTL_MS`; the stale-upload sweeper
 *   deletes expired rows.
 */
import { createHash } from 'node:crypto';

import { ApiIdempotencyRecord, db } from '@letschurch/db';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import logger from '@/util/logger';

const moduleLogger = logger.child({ module: 'api/idempotency' });

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

// An unfinished claim this old belongs to a request that died (a restart
// mid-request) rather than one still running: every API procedure finishes
// well within it. It's reclaimed so the client's retry can go through rather
// than getting 409 until the record expires. The cost is at most one orphan,
// such as an upload with no file, which the stale-upload sweeper deletes.
export const IDEMPOTENCY_STALE_CLAIM_MS = 5 * 60 * 1000;

export const IdempotencyKeySchema = z.uuid().meta({
  description:
    'A UUID you generate once per operation and resend unchanged on every retry of it. A retry with the same key returns the original result instead of creating a duplicate. Keys expire after 24 hours.',
});

/** JSON with object keys sorted, so equal inputs hash equally. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) =>
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? Object.fromEntries(
          Object.entries(nested as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : nested,
  );
}

export function hashIdempotentRequest(input: unknown): string {
  return createHash('sha256').update(canonicalJson(input)).digest('hex');
}

type Scope = {
  /** Owner of the credential; keys and tokens of one user share records. */
  appUserId: string;
  /** Procedure path, so one key can't collide across operations. */
  procedure: string;
  /** The client's key, or undefined to run without replay protection. */
  idempotencyKey: string | undefined;
  /** The request, without `idempotencyKey`, for the mismatch check. */
  request: unknown;
};

/**
 * Run `run` at most once per idempotency key and return `present(result)`.
 * `result` must survive a JSON round trip (it is stored as jsonb); `present`
 * turns it into the response on both the first call and every replay, so it
 * can refresh anything short-lived, such as presigned URLs.
 */
export async function withIdempotency<TStored, TResponse>(
  { appUserId, procedure, idempotencyKey, request }: Scope,
  run: () => Promise<TStored>,
  present: (stored: TStored) => Promise<TResponse> | TResponse,
): Promise<TResponse> {
  if (!idempotencyKey) {
    return present(await run());
  }

  const principal = `user:${appUserId}`;
  const requestHash = hashIdempotentRequest(request);
  const match = and(
    eq(ApiIdempotencyRecord.principal, principal),
    eq(ApiIdempotencyRecord.procedure, procedure),
    eq(ApiIdempotencyRecord.idempotencyKey, idempotencyKey),
  );

  // Two passes: the second only after deleting an expired or stale record.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const now = new Date();
    const [claimed] = await db
      .insert(ApiIdempotencyRecord)
      .values({
        principal,
        procedure,
        idempotencyKey,
        requestHash,
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
      })
      .onConflictDoNothing()
      .returning({ id: ApiIdempotencyRecord.id });

    if (claimed) {
      let stored: TStored;
      try {
        stored = await run();
      } catch (error) {
        // Nothing was created (or the procedure cleaned up after itself), so
        // let a retry with the same key try again.
        await db
          .delete(ApiIdempotencyRecord)
          .where(eq(ApiIdempotencyRecord.id, claimed.id));
        throw error;
      }
      try {
        await db
          .update(ApiIdempotencyRecord)
          .set({ response: stored as never, completedAt: new Date() })
          .where(eq(ApiIdempotencyRecord.id, claimed.id));
      } catch (error) {
        // The operation succeeded, so the client gets its result: a 500
        // here would send it to retry something that already happened.
        // Replays of this key then miss the stored result (409, then a rerun
        // once the claim is stale), which is the lesser risk.
        moduleLogger.error(
          {
            err: error instanceof Error ? error : new Error(String(error)),
            context: { procedure },
          },
          'Failed to record an idempotent result',
        );
      }
      return present(stored);
    }

    const existing = await db.query.ApiIdempotencyRecord.findFirst({
      where: match,
    });
    if (!existing) {
      // Deleted between our insert and read (a failed first attempt); claim
      // it on the next pass.
      continue;
    }
    const staleClaim =
      !existing.completedAt &&
      existing.createdAt.getTime() <=
        now.getTime() - IDEMPOTENCY_STALE_CLAIM_MS;
    if (existing.expiresAt <= now || staleClaim) {
      await db
        .delete(ApiIdempotencyRecord)
        .where(eq(ApiIdempotencyRecord.id, existing.id));
      continue;
    }
    if (existing.requestHash !== requestHash) {
      throw new TRPCError({
        code: 'UNPROCESSABLE_CONTENT',
        message:
          'This idempotencyKey was already used for a different request. Generate a new key for each operation.',
      });
    }
    if (!existing.completedAt) {
      throw new TRPCError({
        code: 'CONFLICT',
        message:
          'A request with this idempotencyKey is still being processed. Retry shortly.',
      });
    }
    return present(existing.response as TStored);
  }

  throw new TRPCError({
    code: 'CONFLICT',
    message:
      'A request with this idempotencyKey is still being processed. Retry shortly.',
  });
}
