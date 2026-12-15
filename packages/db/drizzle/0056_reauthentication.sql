ALTER TYPE "public"."webauthn_challenge_purpose" ADD VALUE 'REAUTHENTICATION';--> statement-breakpoint
ALTER TABLE "app_session" ADD COLUMN "authenticated_at" timestamp (3) DEFAULT now() NOT NULL;