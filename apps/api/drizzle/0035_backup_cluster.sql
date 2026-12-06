ALTER TABLE "backups" ALTER COLUMN "codename" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "db_cluster_id" uuid;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "cluster_name" text;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_db_cluster_id_db_clusters_id_fk" FOREIGN KEY ("db_cluster_id") REFERENCES "public"."db_clusters"("id") ON DELETE set null ON UPDATE no action;