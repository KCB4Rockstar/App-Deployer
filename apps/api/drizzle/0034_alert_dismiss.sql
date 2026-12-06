ALTER TABLE "alerts" ADD COLUMN "dismissed_by" text;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "muted" boolean DEFAULT false NOT NULL;