CREATE TYPE "public"."approval_research_status" AS ENUM('PENDING', 'COMPLETE', 'FAILED');--> statement-breakpoint
CREATE TABLE "approval_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" uuid,
	"organization_id" uuid,
	"reviewer_notes" text,
	"research_status" "approval_research_status" DEFAULT 'PENDING' NOT NULL,
	"report" jsonb,
	"checks" jsonb,
	"screen" jsonb,
	"research_model" text,
	"browser_provider" text,
	"researched_at" timestamp (3),
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) NOT NULL,
	CONSTRAINT "approval_request_channel_id_key" UNIQUE("channel_id"),
	CONSTRAINT "approval_request_organization_id_key" UNIQUE("organization_id"),
	CONSTRAINT "approval_request_one_owner" CHECK (num_nonnulls("approval_request"."channel_id", "approval_request"."organization_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "approval_request" ADD CONSTRAINT "approval_request_channel_fkey" FOREIGN KEY ("channel_id") REFERENCES "public"."channel"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "approval_request" ADD CONSTRAINT "approval_request_organization_fkey" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE cascade;