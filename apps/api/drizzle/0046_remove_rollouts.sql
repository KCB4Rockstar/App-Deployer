DROP TABLE "rollout_targets" CASCADE;--> statement-breakpoint
DROP TABLE "rollouts" CASCADE;--> statement-breakpoint
ALTER TABLE "deployments" DROP COLUMN "pinned";--> statement-breakpoint
ALTER TABLE "deployments" DROP COLUMN "rollout_wave";