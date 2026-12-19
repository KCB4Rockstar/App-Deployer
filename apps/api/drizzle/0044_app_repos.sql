ALTER TABLE "apps" ADD COLUMN "repo" text;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "manifest" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "apps_repo" ON "apps" USING btree ("repo");