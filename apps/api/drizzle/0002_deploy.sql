CREATE TABLE "deployment_settings" (
	"deployment_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value_enc" text NOT NULL,
	"secret" boolean DEFAULT true NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deployment_settings_deployment_id_key_pk" PRIMARY KEY("deployment_id","key")
);
--> statement-breakpoint
CREATE TABLE "shared_settings" (
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"value_enc" text NOT NULL,
	"secret" boolean DEFAULT true NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shared_settings_scope_key_pk" PRIMARY KEY("scope","key")
);
--> statement-breakpoint
ALTER TABLE "components" ADD COLUMN "image" text;--> statement-breakpoint
ALTER TABLE "deployment_components" ADD COLUMN "version" text;--> statement-breakpoint
ALTER TABLE "deployment_components" ADD COLUMN "deployed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "server_tasks" ADD COLUMN "deployment_id" uuid;--> statement-breakpoint
ALTER TABLE "deployment_settings" ADD CONSTRAINT "deployment_settings_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_tasks" ADD CONSTRAINT "server_tasks_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
UPDATE "components" SET "image" = 'ghcr.io/varion-technologies/vec-backend' WHERE "key" = 'backend';