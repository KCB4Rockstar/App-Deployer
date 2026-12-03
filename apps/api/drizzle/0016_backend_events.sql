CREATE TABLE "backend_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"source_name" text NOT NULL,
	"server_id" uuid,
	"cluster_id" uuid,
	"client" text,
	"title" text NOT NULL,
	"detail" text,
	"fingerprint" text NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"duration_ms" integer,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "log_cursors" (
	"server_id" uuid NOT NULL,
	"key" text NOT NULL,
	"cursor" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "log_cursors_server_id_key_pk" PRIMARY KEY("server_id","key")
);
--> statement-breakpoint
ALTER TABLE "backend_events" ADD CONSTRAINT "backend_events_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backend_events" ADD CONSTRAINT "backend_events_cluster_id_db_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."db_clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "log_cursors" ADD CONSTRAINT "log_cursors_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backend_events_last_at" ON "backend_events" USING btree ("last_at");--> statement-breakpoint
CREATE INDEX "backend_events_fingerprint" ON "backend_events" USING btree ("fingerprint","last_at");