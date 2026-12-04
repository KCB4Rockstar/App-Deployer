CREATE TABLE "tunnels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"name" text NOT NULL,
	"client_id" uuid,
	"frontend_port" integer NOT NULL,
	"backend_port" integer NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "servers" ADD COLUMN "kind" text DEFAULT 'droplet' NOT NULL;--> statement-breakpoint
ALTER TABLE "servers" ADD COLUMN "location" text;--> statement-breakpoint
ALTER TABLE "tunnels" ADD CONSTRAINT "tunnels_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tunnels" ADD CONSTRAINT "tunnels_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tunnels_name" ON "tunnels" USING btree ("name");--> statement-breakpoint
CREATE INDEX "tunnels_server" ON "tunnels" USING btree ("server_id");