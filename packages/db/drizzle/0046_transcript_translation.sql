CREATE TABLE "transcript_paragraph_translation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"paragraph_id" uuid NOT NULL,
	"language" text NOT NULL,
	"text" text NOT NULL,
	"words" jsonb NOT NULL,
	"annotations" jsonb NOT NULL,
	"model" text NOT NULL,
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "upload_record" ADD COLUMN "transcript_language" text;--> statement-breakpoint
ALTER TABLE "transcript_paragraph_translation" ADD CONSTRAINT "transcript_paragraph_translation_paragraph_fkey" FOREIGN KEY ("paragraph_id") REFERENCES "public"."transcript_paragraph"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "transcript_paragraph_translation_paragraph_language_idx" ON "transcript_paragraph_translation" USING btree ("paragraph_id","language");