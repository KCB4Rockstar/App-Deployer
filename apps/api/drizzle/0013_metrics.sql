CREATE TABLE "cluster_samples" (
	"cluster_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"databases" integer NOT NULL,
	"size_bytes" bigint NOT NULL,
	"connections" integer NOT NULL,
	"max_connections" integer NOT NULL,
	CONSTRAINT "cluster_samples_cluster_id_at_pk" PRIMARY KEY("cluster_id","at")
);
--> statement-breakpoint
CREATE TABLE "server_samples" (
	"server_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"mem_used_bytes" bigint NOT NULL,
	"mem_total_bytes" bigint NOT NULL,
	"disk_used_bytes" bigint NOT NULL,
	"disk_total_bytes" bigint NOT NULL,
	CONSTRAINT "server_samples_server_id_at_pk" PRIMARY KEY("server_id","at")
);
--> statement-breakpoint
ALTER TABLE "cluster_samples" ADD CONSTRAINT "cluster_samples_cluster_id_db_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."db_clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_samples" ADD CONSTRAINT "server_samples_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;