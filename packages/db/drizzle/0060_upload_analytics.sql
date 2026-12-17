CREATE TYPE "public"."channel_subscription_event_kind" AS ENUM('SUBSCRIBED', 'UNSUBSCRIBED');--> statement-breakpoint
CREATE TYPE "public"."search_impression_surface" AS ENUM('RESULTS', 'ANSWER');--> statement-breakpoint
CREATE TYPE "public"."upload_download_kind" AS ENUM('PODCAST', 'AUDIO', 'VIDEO');--> statement-breakpoint
CREATE TYPE "public"."upload_view_traffic_source" AS ENUM('SEARCH', 'LETS_CHURCH', 'EMBED', 'SEARCH_ENGINE', 'SOCIAL', 'EXTERNAL', 'DIRECT');--> statement-breakpoint
CREATE TABLE "channel_subscription_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" uuid NOT NULL,
	"kind" "channel_subscription_event_kind" NOT NULL,
	"created_at" timestamp (3) DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_impression" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"upload_record_id" uuid NOT NULL,
	"search_log_entry_id" uuid,
	"surface" "search_impression_surface" NOT NULL,
	"searcher_hash" bigint NOT NULL,
	"segment_starts" integer[] NOT NULL,
	"segment_ends" integer[] NOT NULL,
	"created_at" timestamp (3) DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upload_download" (
	"upload_record_id" uuid NOT NULL,
	"kind" "upload_download_kind" NOT NULL,
	"view_hash" bigint NOT NULL,
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	CONSTRAINT "upload_download_pkey" PRIMARY KEY("upload_record_id","kind","view_hash")
);
--> statement-breakpoint
ALTER TABLE "upload_view" ADD COLUMN "played_seconds" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_view" ADD COLUMN "live_seconds" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_view" ADD COLUMN "is_play" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_view" ADD COLUMN "traffic_source" "upload_view_traffic_source";--> statement-breakpoint
ALTER TABLE "upload_view" ADD COLUMN "referrer_host" text;--> statement-breakpoint
ALTER TABLE "upload_view" ADD COLUMN "start_second" integer;--> statement-breakpoint
ALTER TABLE "channel_subscription_event" ADD CONSTRAINT "channel_subscription_event_channel_id_channel_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channel"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "search_impression" ADD CONSTRAINT "search_impression_upload_record_id_upload_record_id_fk" FOREIGN KEY ("upload_record_id") REFERENCES "public"."upload_record"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "search_impression" ADD CONSTRAINT "search_impression_search_log_entry_id_search_log_entry_id_fk" FOREIGN KEY ("search_log_entry_id") REFERENCES "public"."search_log_entry"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "upload_download" ADD CONSTRAINT "upload_download_upload_record_id_upload_record_id_fk" FOREIGN KEY ("upload_record_id") REFERENCES "public"."upload_record"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "channel_subscription_event_channel_id_created_at_idx" ON "channel_subscription_event" USING btree ("channel_id","created_at");--> statement-breakpoint
CREATE INDEX "search_impression_upload_record_id_created_at_idx" ON "search_impression" USING btree ("upload_record_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "search_impression_search_upload_surface_key" ON "search_impression" USING btree ("search_log_entry_id","upload_record_id","surface");--> statement-breakpoint
CREATE INDEX "search_impression_created_at_idx" ON "search_impression" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "upload_download_created_at_idx" ON "upload_download" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "upload_view_play_upload_idx" ON "upload_view" USING btree ("upload_record_id","created_at") WHERE "upload_view"."is_play";--> statement-breakpoint
CREATE INDEX "upload_view_play_created_at_idx" ON "upload_view" USING btree ("created_at") WHERE "upload_view"."is_play";