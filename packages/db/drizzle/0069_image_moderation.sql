CREATE TABLE "image_moderation" (
	"path" text PRIMARY KEY NOT NULL,
	"image_type" "upload_state_type" NOT NULL,
	"upload_record_id" uuid,
	"channel_id" uuid,
	"organization_id" uuid,
	"app_user_id" uuid,
	"status" "upload_moderation_status" NOT NULL,
	"policy_version" text NOT NULL,
	"screen_model" text NOT NULL,
	"screen_decision" text NOT NULL,
	"screen_decision_probabilities" jsonb NOT NULL,
	"screen_areas" jsonb NOT NULL,
	"screened_at" timestamp (3) NOT NULL,
	"reviewed_by_id" uuid,
	"reviewed_at" timestamp (3),
	"review_note" text,
	"alerted_at" timestamp (3),
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "image_moderation" ADD CONSTRAINT "image_moderation_uploadRecord_fkey" FOREIGN KEY ("upload_record_id") REFERENCES "public"."upload_record"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "image_moderation" ADD CONSTRAINT "image_moderation_channel_fkey" FOREIGN KEY ("channel_id") REFERENCES "public"."channel"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "image_moderation" ADD CONSTRAINT "image_moderation_organization_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "image_moderation" ADD CONSTRAINT "image_moderation_appUser_fkey" FOREIGN KEY ("app_user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "image_moderation" ADD CONSTRAINT "image_moderation_reviewedBy_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "public"."app_user"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "image_moderation_status_screened_at_idx" ON "image_moderation" USING btree ("status","screened_at");--> statement-breakpoint
CREATE INDEX "image_moderation_upload_record_id_idx" ON "image_moderation" USING btree ("upload_record_id");--> statement-breakpoint
CREATE INDEX "image_moderation_channel_id_idx" ON "image_moderation" USING btree ("channel_id");