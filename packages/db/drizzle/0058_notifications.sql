CREATE TYPE "public"."notification_kind" AS ENUM('NEW_UPLOAD', 'COMMENT_REPLY', 'UPLOAD_COMMENT', 'PROCESSING_FAILED');--> statement-breakpoint
CREATE TYPE "public"."push_platform" AS ENUM('WEB', 'IOS');--> statement-breakpoint
CREATE TYPE "public"."upload_announcement" AS ENUM('PENDING', 'ANNOUNCED', 'SUPPRESSED');--> statement-breakpoint
CREATE TABLE "notification" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_user_id" uuid NOT NULL,
	"kind" "notification_kind" NOT NULL,
	"in_app" boolean DEFAULT true NOT NULL,
	"channel_id" uuid NOT NULL,
	"upload_record_id" uuid,
	"upload_record_ids" uuid[],
	"comment_id" uuid,
	"actor_id" uuid,
	"dedupe_key" text NOT NULL,
	"email_due_at" timestamp (3),
	"push_due_at" timestamp (3),
	"read_at" timestamp (3),
	"created_at" timestamp (3) DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_preference" (
	"app_user_id" uuid NOT NULL,
	"kind" "notification_kind" NOT NULL,
	"in_app" boolean NOT NULL,
	"email" boolean NOT NULL,
	"push" boolean NOT NULL,
	"updated_at" timestamp (3) DEFAULT now() NOT NULL,
	CONSTRAINT "NotificationPreference_cpk" PRIMARY KEY("app_user_id","kind")
);
--> statement-breakpoint
CREATE TABLE "push_subscription" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"platform" "push_platform" NOT NULL,
	"endpoint" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) DEFAULT now() NOT NULL,
	CONSTRAINT "push_subscription_endpoint_unique" UNIQUE("endpoint")
);
--> statement-breakpoint
ALTER TABLE "upload_moderation" ADD COLUMN "transcript_screened_at" timestamp (3);--> statement-breakpoint
ALTER TABLE "upload_record" ADD COLUMN "announcement" "upload_announcement" DEFAULT 'SUPPRESSED' NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_record" ADD COLUMN "awaiting_details" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_record" ADD COLUMN "announceable_since" timestamp (3);--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_appUser_fkey" FOREIGN KEY ("app_user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_channel_fkey" FOREIGN KEY ("channel_id") REFERENCES "public"."channel"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_uploadRecord_fkey" FOREIGN KEY ("upload_record_id") REFERENCES "public"."upload_record"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_comment_fkey" FOREIGN KEY ("comment_id") REFERENCES "public"."upload_user_comment"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_actor_fkey" FOREIGN KEY ("actor_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "notification_preference" ADD CONSTRAINT "notification_preference_appUser_fkey" FOREIGN KEY ("app_user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "push_subscription" ADD CONSTRAINT "push_subscription_appUser_fkey" FOREIGN KEY ("app_user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "push_subscription" ADD CONSTRAINT "push_subscription_session_fkey" FOREIGN KEY ("session_id") REFERENCES "public"."app_session"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_appUserId_dedupeKey_key" ON "notification" USING btree ("app_user_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "notification_appUserId_createdAt_idx" ON "notification" USING btree ("app_user_id","created_at","id");--> statement-breakpoint
CREATE INDEX "notification_unread_idx" ON "notification" USING btree ("app_user_id") WHERE "notification"."read_at" is null and "notification"."in_app";--> statement-breakpoint
CREATE INDEX "notification_emailDueAt_idx" ON "notification" USING btree ("email_due_at") WHERE "notification"."email_due_at" is not null;--> statement-breakpoint
CREATE INDEX "notification_pushDueAt_idx" ON "notification" USING btree ("push_due_at") WHERE "notification"."push_due_at" is not null;--> statement-breakpoint
CREATE INDEX "notification_uploadRecordId_idx" ON "notification" USING btree ("upload_record_id");--> statement-breakpoint
CREATE INDEX "notification_channelId_idx" ON "notification" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "notification_commentId_idx" ON "notification" USING btree ("comment_id");--> statement-breakpoint
CREATE INDEX "notification_createdAt_idx" ON "notification" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "push_subscription_appUserId_idx" ON "push_subscription" USING btree ("app_user_id");--> statement-breakpoint
CREATE INDEX "upload_record_announcement_pending_idx" ON "upload_record" USING btree ("published_at") WHERE "upload_record"."announcement" = 'PENDING';