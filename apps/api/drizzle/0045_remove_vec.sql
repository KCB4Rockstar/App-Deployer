DROP TABLE "migrations" CASCADE;--> statement-breakpoint
DROP TYPE "public"."migration_stage";--> statement-breakpoint
-- VEC's app and its components: nothing of VEC is deployed, and nothing in the dashboard uses them any more.
DELETE FROM "components" WHERE "app_id" IN (SELECT "id" FROM "apps" WHERE "key" = 'vec');--> statement-breakpoint
DELETE FROM "apps" WHERE "key" = 'vec';
