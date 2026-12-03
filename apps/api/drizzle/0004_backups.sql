CREATE TYPE "public"."backup_status" AS ENUM('running', 'succeeded', 'failed');--> statement-breakpoint
CREATE TABLE "backups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deployment_id" uuid,
	"codename" text NOT NULL,
	"database_name" text NOT NULL,
	"reason" text NOT NULL,
	"bucket" text NOT NULL,
	"object_key" text NOT NULL,
	"size_bytes" bigint,
	"status" "backup_status" DEFAULT 'running' NOT NULL,
	"error" text,
	"task_id" uuid,
	"requested_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_task_id_server_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."server_tasks"("id") ON DELETE set null ON UPDATE no action;