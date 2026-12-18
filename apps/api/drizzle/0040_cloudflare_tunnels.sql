CREATE TABLE "cloudflare_tunnels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"account_id" text NOT NULL,
	"tunnel_id" text NOT NULL,
	"name" text NOT NULL,
	"token_enc" text NOT NULL,
	"hostnames" text[] DEFAULT '{}'::text[] NOT NULL,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cloudflare_tunnels" ADD CONSTRAINT "cloudflare_tunnels_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloudflare_tunnels" ADD CONSTRAINT "cloudflare_tunnels_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cloudflare_tunnels_server" ON "cloudflare_tunnels" USING btree ("server_id");