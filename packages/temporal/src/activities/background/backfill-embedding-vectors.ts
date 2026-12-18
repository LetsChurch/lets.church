import { db } from '@letschurch/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import logger from '../../util/logger';
import { walArchiveLagBytes } from '../../util/wal';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/backfill-embedding-vectors',
});

// The tables whose embeddings are moving from JSONB to pgvector (see
// UploadRecord.summaryEmbedding in @letschurch/db's schema), in the order the
// backfill walks them: smallest first, so a problem shows up cheaply.
export const EMBEDDING_VECTOR_TABLES = [
  'upload_record',
  'transcript_window',
  'transcript_paragraph',
] as const;
export type EmbeddingVectorTable = (typeof EMBEDDING_VECTOR_TABLES)[number];

const COLUMNS: Record<
  EmbeddingVectorTable,
  ReadonlyArray<{ legacy: string; vector: string; dims: number }>
> = {
  upload_record: [
    {
      legacy: 'summary_embedding',
      vector: 'summary_embedding_vec',
      dims: 1536,
    },
    {
      legacy: 'search_summary_embedding',
      vector: 'search_summary_embedding_vec',
      dims: 1536,
    },
  ],
  transcript_window: [
    { legacy: 'embedding', vector: 'embedding_vec', dims: 1536 },
  ],
  transcript_paragraph: [
    { legacy: 'embedding', vector: 'embedding_vec', dims: 1536 },
    {
      legacy: 'speaker_embedding',
      vector: 'speaker_embedding_vec',
      dims: 192,
    },
  ],
};

export type BackfillEmbeddingVectorsBatchParams = {
  table: EmbeddingVectorTable;
  /** Keyset cursor: the last id of the previous batch. */
  after: string | null;
  batchSize: number;
};

export type BackfillEmbeddingVectorsBatchResult = {
  moved: number;
  lastId: string | null;
  hasMore: boolean;
};

/**
 * Move one batch of rows' embeddings from the legacy JSONB columns to the
 * pgvector ones, nulling the JSONB copy in the same UPDATE so vacuum can
 * reuse its space for the batches that follow. Walks the primary key, so
 * each call is one short transaction and the table is never locked.
 *
 * Idempotent and safe alongside live writers. Current code writes the vector
 * column and nulls the legacy one, so rows it touched have nothing to move.
 * Only code from before the move writes the legacy column, which makes a
 * legacy value the newer of the two, so it wins over an existing vector.
 */
export async function backfillEmbeddingVectorsBatch({
  table,
  after,
  batchSize,
}: BackfillEmbeddingVectorsBatchParams): Promise<BackfillEmbeddingVectorsBatchResult> {
  const columns = COLUMNS[table];
  const t = sql.identifier(table);
  const hasLegacy = sql.join(
    columns.map((c) => sql`${sql.identifier(c.legacy)} is not null`),
    sql` or `,
  );
  const assignments = sql.join(
    columns.flatMap((c) => {
      const legacy = sql.identifier(c.legacy);
      const vector = sql.identifier(c.vector);
      // jsonb has no cast to vector, but its text form is vector input.
      return [
        sql`${vector} = coalesce(t.${legacy}::text::vector(${sql.raw(String(c.dims))}), t.${vector})`,
        sql`${legacy} = null`,
      ];
    }),
    sql`, `,
  );

  const result = await db.execute(sql`
    with batch as (
      select id from ${t}
      where (${hasLegacy})
        ${after ? sql`and id > ${after}::uuid` : sql``}
      order by id
      limit ${batchSize}
    ),
    moved as (
      update ${t} t set ${assignments}
      from batch where t.id = batch.id
      returning t.id
    )
    select
      (select count(*) from moved)::int as moved,
      (select id::text from batch order by id desc limit 1) as "lastId"
  `);
  const row = z
    .object({ moved: z.number(), lastId: z.string().nullable() })
    .parse(result.rows[0]);

  moduleLogger.debug({ context: { table, after, ...row } }, 'moved batch');
  return {
    moved: row.moved,
    lastId: row.lastId,
    hasMore: row.moved === batchSize,
  };
}

export type EmbeddingBackfillHealth = {
  /** Total size of the table, its TOAST data and indexes, in bytes. */
  tableBytes: number;
  /**
   * WAL written but not yet archived, in bytes. Until the archiver ships it,
   * Postgres keeps it on the data volume. Null when archiving is off (dev).
   */
  archiveLagBytes: number | null;
};

/**
 * What the backfill watches to stay clear of filling the database volume:
 * table growth (dead JSONB not yet vacuumed for reuse) and the WAL backlog
 * (the backfill writes a lot of WAL, which stays on disk until archived).
 */
export async function getEmbeddingBackfillHealth(
  table: EmbeddingVectorTable,
): Promise<EmbeddingBackfillHealth> {
  const result = await db.execute(sql`
    select
      pg_total_relation_size(${table}::regclass)::bigint::text as "tableBytes",
      pg_walfile_name(pg_current_wal_lsn()) as "currentWal",
      (select last_archived_wal from pg_stat_archiver) as "lastArchivedWal",
      current_setting('archive_mode') as "archiveMode",
      (select setting::bigint from pg_settings where name = 'wal_segment_size')::text as "segmentBytes"
  `);
  const row = z
    .object({
      tableBytes: z.coerce.number(),
      currentWal: z.string(),
      lastArchivedWal: z.string().nullable(),
      archiveMode: z.string(),
      segmentBytes: z.coerce.number(),
    })
    .parse(result.rows[0]);

  return {
    tableBytes: row.tableBytes,
    archiveLagBytes:
      row.archiveMode === 'off'
        ? null
        : walArchiveLagBytes(
            row.currentWal,
            row.lastArchivedWal,
            row.segmentBytes,
          ),
  };
}
