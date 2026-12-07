CREATE TABLE "client_samples" (
	"server_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"memory_bytes" bigint,
	"disk_bytes" bigint,
	"database_bytes" bigint,
	CONSTRAINT "client_samples_server_id_kind_name_at_pk" PRIMARY KEY("server_id","kind","name","at")
);
--> statement-breakpoint
ALTER TABLE "client_samples" ADD CONSTRAINT "client_samples_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "client_samples_at" ON "client_samples" USING btree ("at");