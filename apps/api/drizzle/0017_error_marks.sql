CREATE TABLE "error_marks" (
	"fingerprint" text PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"note" text,
	"by" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
