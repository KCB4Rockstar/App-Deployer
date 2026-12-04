ALTER TABLE "user" ADD COLUMN "role" text DEFAULT 'member' NOT NULL;--> statement-breakpoint
-- Everyone who could sign in before roles existed could do everything, so they all start as admins.
UPDATE "user" SET "role" = 'admin';
