CREATE TABLE "comment_moderation" (
	"comment_id" uuid PRIMARY KEY NOT NULL,
	"status" "upload_moderation_status" NOT NULL,
	"policy_version" text NOT NULL,
	"screen_model" text NOT NULL,
	"screen_decision" text NOT NULL,
	"screen_decision_probabilities" jsonb NOT NULL,
	"screen_areas" jsonb NOT NULL,
	"screened_at" timestamp (3) NOT NULL,
	"llm_model" text,
	"llm_decision" text,
	"llm_areas" jsonb,
	"llm_confidence" double precision,
	"llm_rationale" text,
	"llm_judged_at" timestamp (3),
	"reviewed_by_id" uuid,
	"reviewed_at" timestamp (3),
	"review_note" text,
	"alerted_at" timestamp (3),
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "upload_user_comment" ADD COLUMN "hidden_at" timestamp (3);--> statement-breakpoint
ALTER TABLE "comment_moderation" ADD CONSTRAINT "comment_moderation_comment_fkey" FOREIGN KEY ("comment_id") REFERENCES "public"."upload_user_comment"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "comment_moderation" ADD CONSTRAINT "comment_moderation_reviewedBy_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "public"."app_user"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "comment_moderation_status_screened_at_idx" ON "comment_moderation" USING btree ("status","screened_at");