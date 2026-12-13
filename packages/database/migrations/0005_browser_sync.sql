CREATE TABLE "browser_sync" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"data" "bytea" NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "browser_sync_revision_ck" CHECK ("browser_sync"."revision" >= 1),
	CONSTRAINT "browser_sync_size_ck" CHECK (octet_length("browser_sync"."data") BETWEEN 1 AND 4194304)
);
--> statement-breakpoint
ALTER TABLE "browser_sync" ADD CONSTRAINT "browser_sync_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;