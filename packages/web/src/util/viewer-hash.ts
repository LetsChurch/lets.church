import { db } from '@letschurch/db';
import { xxh64 } from '@node-rs/xxhash';

import { getClientIpAddress } from '@/util/request-ip';

// xxh64 returns an unsigned 64-bit integer, Postgres bigint is signed.
function u64ToSigned(u: bigint): bigint {
  return u >= 1n << 63n ? u - (1n << 64n) : u;
}

/**
 * An id for whoever made a request that lasts one day: the salt changes daily
 * and old salts are deleted, so afterwards ids can't readily be linked across
 * days or traced back to an IP address. (`upload_view` does say which account a
 * signed-in viewer's id belongs to.) Null when it can't be computed, in which
 * case nothing should be recorded.
 *
 * Always derive it here, never accept one from the client: a caller who could
 * pick their own could inflate counts at will.
 */
export async function getViewerHash(
  headers: Headers,
  appUserId: string | null | undefined,
): Promise<bigint | null> {
  const userAgent = headers.get('user-agent');
  const trackingSalt = await db.query.TrackingSalt.findFirst({
    orderBy: (t, { desc }) => [desc(t.id)],
  });
  if (!trackingSalt || !userAgent) return null;
  return u64ToSigned(
    xxh64(
      appUserId ?? `${getClientIpAddress(headers) ?? ''}${userAgent}`,
      BigInt(trackingSalt.salt),
    ),
  );
}
