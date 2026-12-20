ALTER TABLE "backend_events" DROP CONSTRAINT IF EXISTS "backend_events_cluster_id_db_clusters_id_fk";--> statement-breakpoint
ALTER TABLE "backups" DROP CONSTRAINT IF EXISTS "backups_db_cluster_id_db_clusters_id_fk";--> statement-breakpoint
ALTER TABLE "deployments" DROP CONSTRAINT IF EXISTS "deployments_db_cluster_id_db_clusters_id_fk";--> statement-breakpoint
ALTER TABLE "backend_events" DROP COLUMN "cluster_id";--> statement-breakpoint
ALTER TABLE "backups" DROP COLUMN "db_cluster_id";--> statement-breakpoint
ALTER TABLE "deployments" DROP COLUMN "db_cluster_id";--> statement-breakpoint
DROP TABLE "cluster_samples" CASCADE;--> statement-breakpoint
DROP TABLE "db_moves" CASCADE;--> statement-breakpoint
DROP TABLE "db_clusters" CASCADE;
