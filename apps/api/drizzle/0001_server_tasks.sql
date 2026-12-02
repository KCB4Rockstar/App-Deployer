CREATE TYPE "public"."task_status" AS ENUM('running', 'succeeded', 'failed');--> statement-breakpoint
CREATE TABLE "server_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"args" jsonb,
	"status" "task_status" DEFAULT 'running' NOT NULL,
	"output" text DEFAULT '' NOT NULL,
	"error" text,
	"requested_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "server_tasks" ADD CONSTRAINT "server_tasks_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;