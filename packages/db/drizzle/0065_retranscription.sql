CREATE TABLE "retranscription" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" text NOT NULL,
	"upload_record_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"dry_run" boolean NOT NULL,
	"reason" text,
	"stats" jsonb,
	"started_at" timestamp (3) DEFAULT now() NOT NULL,
	"finished_at" timestamp (3)
);
--> statement-breakpoint
CREATE TABLE "transcription_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"upload_record_id" uuid NOT NULL,
	"run_key" text NOT NULL,
	"engine" text NOT NULL,
	"model" text,
	"kind" text NOT NULL,
	"language" text,
	"gpu" text,
	"audio_seconds" double precision,
	"recognize_seconds" double precision,
	"align_seconds" double precision,
	"diarize_seconds" double precision,
	"total_seconds" double precision,
	"finished_at" timestamp (3) DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "channel" ADD COLUMN "always_whisper" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_record" ADD COLUMN "transcript_engine" text;--> statement-breakpoint
ALTER TABLE "retranscription" ADD CONSTRAINT "retranscription_uploadRecord_fkey" FOREIGN KEY ("upload_record_id") REFERENCES "public"."upload_record"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "transcription_run" ADD CONSTRAINT "transcription_run_uploadRecord_fkey" FOREIGN KEY ("upload_record_id") REFERENCES "public"."upload_record"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "retranscription_run_id_upload_record_id_idx" ON "retranscription" USING btree ("run_id","upload_record_id");--> statement-breakpoint
CREATE INDEX "retranscription_upload_record_id_idx" ON "retranscription" USING btree ("upload_record_id");--> statement-breakpoint
CREATE UNIQUE INDEX "transcription_run_upload_record_id_run_key_idx" ON "transcription_run" USING btree ("upload_record_id","run_key");