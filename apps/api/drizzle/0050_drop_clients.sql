ALTER TABLE "deployments" DROP CONSTRAINT IF EXISTS "deployments_client_id_clients_id_fk";--> statement-breakpoint
ALTER TABLE "tunnels" DROP CONSTRAINT IF EXISTS "tunnels_client_id_clients_id_fk";--> statement-breakpoint
DROP INDEX IF EXISTS "deployments_client_app_name";--> statement-breakpoint
ALTER TABLE "deployments" ALTER COLUMN "codename" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "deployments" ALTER COLUMN "display_name" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "deployments_codename" ON "deployments" USING btree ("codename");--> statement-breakpoint
ALTER TABLE "deployments" DROP COLUMN "client_id";--> statement-breakpoint
ALTER TABLE "tunnels" DROP COLUMN "client_id";--> statement-breakpoint
DROP TABLE "clients";