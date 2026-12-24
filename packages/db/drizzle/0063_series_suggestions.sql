ALTER TYPE "public"."notification_kind" ADD VALUE 'SERIES_SUGGESTED';--> statement-breakpoint
CREATE TABLE "upload_series_suggestion" (
	"upload_record_id" uuid PRIMARY KEY NOT NULL,
	"upload_list_id" uuid NOT NULL,
	"probability" double precision NOT NULL,
	"model" text NOT NULL,
	"dismissed_at" timestamp (3),
	"dismissed_by_id" uuid,
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "upload_series_suggestion" ADD CONSTRAINT "upload_series_suggestion_uploadRecord_fkey" FOREIGN KEY ("upload_record_id") REFERENCES "public"."upload_record"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "upload_series_suggestion" ADD CONSTRAINT "upload_series_suggestion_uploadList_fkey" FOREIGN KEY ("upload_list_id") REFERENCES "public"."upload_list"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "upload_series_suggestion" ADD CONSTRAINT "upload_series_suggestion_dismissedBy_fkey" FOREIGN KEY ("dismissed_by_id") REFERENCES "public"."app_user"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "upload_series_suggestion_upload_list_id_idx" ON "upload_series_suggestion" USING btree ("upload_list_id");