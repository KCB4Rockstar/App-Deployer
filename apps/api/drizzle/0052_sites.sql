CREATE TABLE "sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"server_id" uuid NOT NULL,
	"hostnames" text[] DEFAULT '{}'::text[] NOT NULL,
	"take_over" text[] DEFAULT '{}'::text[] NOT NULL,
	"entry" text DEFAULT 'index.html' NOT NULL,
	"spa" boolean DEFAULT false NOT NULL,
	"release" text,
	"previous_release" text,
	"uploads" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'deploying' NOT NULL,
	"deployed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sites_code" ON "sites" USING btree ("code");