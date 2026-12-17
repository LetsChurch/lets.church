import { PLAY_SECONDS, UploadView } from '@letschurch/db';
import { sql } from 'drizzle-orm';

/**
 * Whether an `upload_view` row is a play (what the site calls a "view"), rather
 * than someone opening the page.
 */
export const isPlay = sql`${UploadView.isPlay}`;

/**
 * How many seconds of something this long make a play: a clip shorter than
 * PLAY_SECONDS counts once nearly all of it has played. The backfill
 * (packages/db/src/backfill-played-seconds.ts) does the same.
 */
export function secondsForPlay(lengthSeconds: number | null): number {
  return lengthSeconds && lengthSeconds > 0 && lengthSeconds < PLAY_SECONDS
    ? Math.max(1, Math.floor(lengthSeconds * 0.9))
    : PLAY_SECONDS;
}
