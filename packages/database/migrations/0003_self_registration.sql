ALTER TYPE "public"."user_role" ADD VALUE 'user';--> statement-breakpoint
CREATE TABLE "recovery_phrases" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"phrase_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "registered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recovery_phrases" ADD CONSTRAINT "recovery_phrases_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;