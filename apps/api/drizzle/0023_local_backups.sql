CREATE TABLE "local_backups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"local_database_id" uuid,
	"server_id" uuid,
	"server_name" text NOT NULL,
	"database_name" text NOT NULL,
	"port" integer NOT NULL,
	"reason" text NOT NULL,
	"file" text,
	"size_bytes" bigint,
	"status" "backup_status" DEFAULT 'running' NOT NULL,
	"error" text,
	"offsite" text DEFAULT 'off' NOT NULL,
	"offsite_error" text,
	"bucket" text,
	"object_key" text,
	"uploaded_at" timestamp with time zone,
	"task_id" uuid,
	"requested_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "local_databases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"pm2_name" text NOT NULL,
	"host" text NOT NULL,
	"port" integer NOT NULL,
	"database" text NOT NULL,
	"label" text,
	"nightly" boolean DEFAULT true NOT NULL,
	"offsite" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "auto_backup" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "local_backups" ADD CONSTRAINT "local_backups_local_database_id_local_databases_id_fk" FOREIGN KEY ("local_database_id") REFERENCES "public"."local_databases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "local_backups" ADD CONSTRAINT "local_backups_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "local_backups" ADD CONSTRAINT "local_backups_task_id_server_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."server_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "local_databases" ADD CONSTRAINT "local_databases_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "local_databases_server_db" ON "local_databases" USING btree ("server_id","host","port","database");