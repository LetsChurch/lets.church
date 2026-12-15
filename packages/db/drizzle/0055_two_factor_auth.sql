CREATE TYPE "public"."webauthn_challenge_purpose" AS ENUM('REGISTRATION', 'AUTHENTICATION');--> statement-breakpoint
CREATE TABLE "app_user_passkey" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_user_id" uuid NOT NULL,
	"credential_id" text NOT NULL,
	"public_key" text NOT NULL,
	"counter" bigint DEFAULT 0 NOT NULL,
	"transports" text[],
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"name" varchar(100) NOT NULL,
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"last_used_at" timestamp (3),
	CONSTRAINT "app_user_passkey_credential_id_unique" UNIQUE("credential_id")
);
--> statement-breakpoint
CREATE TABLE "app_user_recovery_code" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_user_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"used_at" timestamp (3),
	CONSTRAINT "app_user_recovery_code_code_hash_unique" UNIQUE("code_hash")
);
--> statement-breakpoint
CREATE TABLE "app_user_totp" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_user_id" uuid NOT NULL,
	"secret" jsonb NOT NULL,
	"last_used_counter" bigint,
	"created_at" timestamp (3) DEFAULT now() NOT NULL,
	"confirmed_at" timestamp (3),
	CONSTRAINT "app_user_totp_app_user_id_unique" UNIQUE("app_user_id")
);
--> statement-breakpoint
CREATE TABLE "webauthn_challenge" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"purpose" "webauthn_challenge_purpose" NOT NULL,
	"challenge" text NOT NULL,
	"app_user_id" uuid,
	"expires_at" timestamp (3) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_user_passkey" ADD CONSTRAINT "app_user_passkey_appUser_fkey" FOREIGN KEY ("app_user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "app_user_recovery_code" ADD CONSTRAINT "app_user_recovery_code_appUser_fkey" FOREIGN KEY ("app_user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "app_user_totp" ADD CONSTRAINT "app_user_totp_appUser_fkey" FOREIGN KEY ("app_user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "webauthn_challenge" ADD CONSTRAINT "webauthn_challenge_appUser_fkey" FOREIGN KEY ("app_user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "app_user_passkey_appUserId_idx" ON "app_user_passkey" USING btree ("app_user_id");--> statement-breakpoint
CREATE INDEX "app_user_recovery_code_appUserId_idx" ON "app_user_recovery_code" USING btree ("app_user_id");--> statement-breakpoint
CREATE INDEX "webauthn_challenge_expiresAt_idx" ON "webauthn_challenge" USING btree ("expires_at");