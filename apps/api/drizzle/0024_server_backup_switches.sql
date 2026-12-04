ALTER TABLE "servers" ADD COLUMN "backup_nightly" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "servers" ADD COLUMN "backup_offsite" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "local_databases" DROP COLUMN "nightly";--> statement-breakpoint
ALTER TABLE "local_databases" DROP COLUMN "offsite";