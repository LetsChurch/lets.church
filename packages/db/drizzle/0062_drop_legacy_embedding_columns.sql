-- The last step of moving embeddings from JSONB to pgvector: the backfill
-- has copied every vector into the `*_vec` columns and nulled the JSONB, so
-- the JSONB columns are empty. Dropping a column only updates the catalog;
-- the space was already freed by the backfill and reused through vacuum.
--
-- Refuse to drop data the backfill hasn't copied yet. Deploying this before
-- backfillEmbeddingVectorsWorkflow finished would otherwise lose those
-- embeddings; failing here leaves the running pods serving.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "upload_record" WHERE "summary_embedding" IS NOT NULL OR "search_summary_embedding" IS NOT NULL)
    OR EXISTS (SELECT 1 FROM "transcript_window" WHERE "embedding" IS NOT NULL)
    OR EXISTS (SELECT 1 FROM "transcript_paragraph" WHERE "embedding" IS NOT NULL OR "speaker_embedding" IS NOT NULL)
  THEN
    RAISE EXCEPTION 'JSONB embeddings remain; let backfillEmbeddingVectorsWorkflow finish before dropping them';
  END IF;
END $$;--> statement-breakpoint
-- Each DROP takes a brief exclusive lock. Give up rather than queue behind a
-- long query, which would block every query on the table meanwhile.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "transcript_paragraph" DROP COLUMN "speaker_embedding";--> statement-breakpoint
ALTER TABLE "transcript_paragraph" DROP COLUMN "embedding";--> statement-breakpoint
ALTER TABLE "transcript_window" DROP COLUMN "embedding";--> statement-breakpoint
ALTER TABLE "upload_record" DROP COLUMN "summary_embedding";--> statement-breakpoint
ALTER TABLE "upload_record" DROP COLUMN "search_summary_embedding";--> statement-breakpoint
-- The backfill's aggressive autovacuum thresholds (0061) aren't needed now.
ALTER TABLE "transcript_paragraph" RESET (autovacuum_vacuum_scale_factor, toast.autovacuum_vacuum_scale_factor);--> statement-breakpoint
ALTER TABLE "transcript_window" RESET (autovacuum_vacuum_scale_factor, toast.autovacuum_vacuum_scale_factor);
