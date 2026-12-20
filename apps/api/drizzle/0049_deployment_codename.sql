ALTER TABLE "deployments" ADD COLUMN "codename" text;--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "display_name" text;--> statement-breakpoint
UPDATE "deployments" d SET "codename" = c."codename", "display_name" = c."display_name" FROM "clients" c WHERE c."id" = d."client_id";