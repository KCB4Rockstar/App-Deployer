CREATE TABLE "apps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"notes" text,
	"sort" integer DEFAULT 100 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "apps_key" ON "apps" USING btree ("key");--> statement-breakpoint
INSERT INTO "apps" ("key", "name", "sort") VALUES ('vec', 'VEC', 1);--> statement-breakpoint
DROP INDEX "deployments_client_name";--> statement-breakpoint
ALTER TABLE "components" ADD COLUMN "app_id" uuid;--> statement-breakpoint
UPDATE "components" SET "app_id" = (SELECT "id" FROM "apps" WHERE "key" = 'vec');--> statement-breakpoint
ALTER TABLE "components" ALTER COLUMN "app_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "components" ADD COLUMN "port" integer;--> statement-breakpoint
ALTER TABLE "components" ADD COLUMN "health_path" text;--> statement-breakpoint
ALTER TABLE "components" ADD COLUMN "volumes" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "components" ADD COLUMN "migrate_command" text[];--> statement-breakpoint
ALTER TABLE "components" ADD COLUMN "needs_database" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "app_id" uuid;--> statement-breakpoint
UPDATE "deployments" SET "app_id" = (SELECT "id" FROM "apps" WHERE "key" = 'vec');--> statement-breakpoint
ALTER TABLE "deployments" ALTER COLUMN "app_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "components" ADD CONSTRAINT "components_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "deployments_client_app_name" ON "deployments" USING btree ("client_id","app_id","name");
