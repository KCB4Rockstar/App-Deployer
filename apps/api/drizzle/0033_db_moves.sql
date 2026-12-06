CREATE TABLE "db_moves" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deployment_id" uuid,
	"codename" text NOT NULL,
	"from" jsonb NOT NULL,
	"to" jsonb NOT NULL,
	"status" "backup_status" DEFAULT 'running' NOT NULL,
	"error" text,
	"previous_settings_enc" text,
	"task_id" uuid,
	"requested_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "db_moves" ADD CONSTRAINT "db_moves_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "db_moves" ADD CONSTRAINT "db_moves_task_id_server_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."server_tasks"("id") ON DELETE set null ON UPDATE no action;