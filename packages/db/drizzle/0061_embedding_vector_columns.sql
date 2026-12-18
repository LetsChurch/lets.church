-- Embeddings move from JSONB to pgvector without a table rewrite: these
-- statements only change the catalog, and backfillEmbeddingVectorsWorkflow
-- copies the vectors across afterwards (see UploadRecord.summaryEmbedding in
-- schema.ts).
--
-- Each ALTER still takes a brief exclusive lock. Give up rather than queue
-- behind a long query, which would block every query on the table meanwhile;
-- a failed migration leaves the running pods serving and is retried.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Prod creates pgvector through its CloudNativePG Database resource: the
-- extension isn't trusted, so the letschurch role can't. This covers dev,
-- where the role is a superuser.
CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
ALTER TABLE "transcript_window" ALTER COLUMN "embedding" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "transcript_paragraph" ADD COLUMN "speaker_embedding_vec" vector(192);--> statement-breakpoint
ALTER TABLE "transcript_paragraph" ADD COLUMN "embedding_vec" vector(1536);--> statement-breakpoint
ALTER TABLE "transcript_window" ADD COLUMN "embedding_vec" vector(1536);--> statement-breakpoint
ALTER TABLE "upload_record" ADD COLUMN "summary_embedding_vec" vector(1536);--> statement-breakpoint
ALTER TABLE "upload_record" ADD COLUMN "search_summary_embedding_vec" vector(1536);--> statement-breakpoint
-- The backfill frees JSONB a batch at a time, and the volume only stays flat
-- if vacuum makes that space reusable promptly. The default threshold (20% of
-- rows dead) would let millions of dead rows pile up on these tables first.
ALTER TABLE "transcript_paragraph" SET (autovacuum_vacuum_scale_factor = 0.01, toast.autovacuum_vacuum_scale_factor = 0.01);--> statement-breakpoint
ALTER TABLE "transcript_window" SET (autovacuum_vacuum_scale_factor = 0.01, toast.autovacuum_vacuum_scale_factor = 0.01);
