CREATE TABLE "upload_translation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"upload_record_id" uuid NOT NULL,
	"language" text NOT NULL,
	"title" text,
	"description" text,
	"summary" text,
	"source_hash" text NOT NULL,
	"search_summary_hash" text,
	"model" text NOT NULL,
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "upload_translation" ADD CONSTRAINT "upload_translation_upload_record_fkey" FOREIGN KEY ("upload_record_id") REFERENCES "public"."upload_record"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "upload_translation_upload_record_language_idx" ON "upload_translation" USING btree ("upload_record_id","language");