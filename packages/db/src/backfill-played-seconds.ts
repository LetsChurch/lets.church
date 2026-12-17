/**
 * Fill in `upload_view.played_seconds` and `is_play` from the
 * `upload_view_second` rows recorded before those columns existed. Safe to run
 * again, and with the site up: it only ever raises a count, the app keeps new
 * views current, and each small batch commits on its own, so nobody's playback
 * report waits long for a row.
 */

import { z } from 'zod';

import { createPool } from './pool';
import { PLAY_SECONDS } from './schema';

const UPLOADS_PER_BATCH = 100;

const { DATABASE_URL } = z
  .object({ DATABASE_URL: z.string() })
  .parse(process.env);

const pool = createPool(DATABASE_URL);

try {
  const { rows } = await pool.query<{ id: string }>(
    'SELECT id FROM upload_record ORDER BY id',
  );
  const ids = rows.map(({ id }) => id);
  let updated = 0;
  for (let i = 0; i < ids.length; i += UPLOADS_PER_BATCH) {
    const { rowCount } = await pool.query(
      `
        UPDATE upload_view v
        SET played_seconds = s.seconds,
          -- As \`secondsForPlay\` in packages/web.
          is_play = v.is_play OR s.seconds >= CASE
            WHEN r.length_seconds > 0 AND r.length_seconds < ${PLAY_SECONDS}
              THEN greatest(1, floor(r.length_seconds * 0.9))
            ELSE ${PLAY_SECONDS}
          END
        FROM upload_record r, (
          SELECT upload_record_id, view_hash, count(*)::int AS seconds
          FROM upload_view_second
          WHERE upload_record_id = ANY($1::uuid[])
          GROUP BY upload_record_id, view_hash
        ) s
        WHERE r.id = v.upload_record_id
          AND v.upload_record_id = s.upload_record_id
          AND v.view_hash = s.view_hash
          AND v.played_seconds < s.seconds
      `,
      [ids.slice(i, i + UPLOADS_PER_BATCH)],
    );
    updated += rowCount ?? 0;
  }
  console.log(`Updated ${updated} views.`);
} finally {
  await pool.end();
}
