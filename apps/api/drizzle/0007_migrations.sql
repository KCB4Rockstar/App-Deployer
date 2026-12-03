CREATE TYPE "public"."migration_stage" AS ENUM('review', 'staging', 'verified', 'live');--> statement-breakpoint
CREATE TABLE "migrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deployment_id" uuid NOT NULL,
	"source_server_id" uuid,
	"pm2_name" text NOT NULL,
	"stage" "migration_stage" DEFAULT 'review' NOT NULL,
	"live_hostnames" jsonb NOT NULL,
	"staging_hostnames" jsonb NOT NULL,
	"live_database" text NOT NULL,
	"staging_database" text NOT NULL,
	"live_settings" jsonb NOT NULL,
	"settings_review" jsonb NOT NULL,
	"verified_by" text,
	"verified_at" timestamp with time zone,
	"switched_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "migrations" ADD CONSTRAINT "migrations_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migrations" ADD CONSTRAINT "migrations_source_server_id_servers_id_fk" FOREIGN KEY ("source_server_id") REFERENCES "public"."servers"("id") ON DELETE set null ON UPDATE no action;