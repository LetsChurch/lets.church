import { type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

// Embedding columns are moving from JSONB to pgvector (see
// UploadRecord.summaryEmbedding in schema.ts). Until the move is done a row
// keeps its vector in one of two columns. Writers set the vector column and
// null the legacy one; only code from before the move writes the legacy
// column, so when both are set the legacy value is the newer one and wins.
//
// Both columns' text forms are JSON arrays ("[0.1, 0.2]" from JSONB,
// "[0.1,0.2]" from pgvector), so one parser reads either.

/** The row's embedding, from whichever column holds it. */
export function embeddingOf(
  vectorColumn: AnyPgColumn,
  legacyColumn: AnyPgColumn,
): SQL<number[] | null> {
  return sql<
    number[] | null
  >`coalesce(${legacyColumn}::text, ${vectorColumn}::text)`.mapWith(
    (value: string) => JSON.parse(value) as number[],
  );
}

/** True when the row has an embedding in either column. */
export function hasEmbedding(
  vectorColumn: AnyPgColumn,
  legacyColumn: AnyPgColumn,
): SQL<boolean> {
  return sql<boolean>`(${vectorColumn} is not null or ${legacyColumn} is not null)`;
}

/** True when the row has no embedding in either column. */
export function lacksEmbedding(
  vectorColumn: AnyPgColumn,
  legacyColumn: AnyPgColumn,
): SQL<boolean> {
  return sql<boolean>`(${vectorColumn} is null and ${legacyColumn} is null)`;
}
