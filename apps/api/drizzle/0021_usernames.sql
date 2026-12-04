ALTER TABLE "user" ADD COLUMN "username" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "display_username" text;--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_username_unique" UNIQUE("username");--> statement-breakpoint
-- The first account becomes "admin" (keeping its password, passkeys and authenticator). Any others get the part of
-- their email before the @, plus a few characters of their id so two can't clash.
UPDATE "user" SET "username" = 'admin', "display_username" = 'admin' WHERE "id" = (SELECT "id" FROM "user" ORDER BY "created_at" LIMIT 1);--> statement-breakpoint
UPDATE "user" SET "username" = lower(regexp_replace(split_part("email", '@', 1), '[^a-zA-Z0-9_.]', '', 'g')) || '_' || lower(substr("id", 1, 4)), "display_username" = split_part("email", '@', 1) WHERE "username" IS NULL;
