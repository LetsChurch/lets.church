-- Custom SQL migration file, put your code below! ---- Sessions from before 0056 last proved their user at sign-in, not when the
-- column was added, so they don't count as freshly authenticated.
UPDATE "app_session" SET "authenticated_at" = "created_at";
