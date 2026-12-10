CREATE TABLE "api_idempotency_record" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"principal" text NOT NULL,
	"procedure" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb,
	"completed_at" timestamp (3),
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"expires_at" timestamp (3) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_api_key" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"scopes" text[] NOT NULL,
	"channel_ids" uuid[],
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"last_used_at" timestamp (3),
	"expires_at" timestamp (3),
	"revoked_at" timestamp (3),
	CONSTRAINT "app_api_key_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "upload_record" ADD COLUMN "abandon_after" timestamp (3);--> statement-breakpoint
ALTER TABLE "app_api_key" ADD CONSTRAINT "app_api_key_appUser_fkey" FOREIGN KEY ("app_user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "api_idempotency_record_unique_idx" ON "api_idempotency_record" USING btree ("principal","procedure","idempotency_key");--> statement-breakpoint
CREATE INDEX "api_idempotency_record_expiresAt_idx" ON "api_idempotency_record" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "app_api_key_appUserId_idx" ON "app_api_key" USING btree ("app_user_id");