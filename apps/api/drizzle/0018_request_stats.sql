CREATE TABLE "request_samples" (
	"server_id" uuid NOT NULL,
	"host" text NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"requests" integer DEFAULT 0 NOT NULL,
	"s3" integer DEFAULT 0 NOT NULL,
	"s4" integer DEFAULT 0 NOT NULL,
	"s5" integer DEFAULT 0 NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"timed" integer DEFAULT 0 NOT NULL,
	"ms_sum" double precision DEFAULT 0 NOT NULL,
	"ms_max" double precision DEFAULT 0 NOT NULL,
	"peak_minute" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "request_samples_server_id_host_bucket_pk" PRIMARY KEY("server_id","host","bucket")
);
--> statement-breakpoint
CREATE TABLE "server_traffic" (
	"server_id" uuid NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"rx_bytes" bigint DEFAULT 0 NOT NULL,
	"tx_bytes" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "server_traffic_server_id_bucket_pk" PRIMARY KEY("server_id","bucket")
);
--> statement-breakpoint
ALTER TABLE "request_samples" ADD CONSTRAINT "request_samples_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_traffic" ADD CONSTRAINT "server_traffic_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "request_samples_bucket" ON "request_samples" USING btree ("bucket");