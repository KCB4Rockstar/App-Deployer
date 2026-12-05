ALTER TABLE "deployments" ADD COLUMN "lan_access" jsonb;--> statement-breakpoint
ALTER TABLE "migrations" ADD COLUMN "staging_mode" text;--> statement-breakpoint
ALTER TABLE "migrations" ADD COLUMN "light_tables" text[];--> statement-breakpoint
ALTER TABLE "migrations" ADD COLUMN "staging_versions" jsonb;