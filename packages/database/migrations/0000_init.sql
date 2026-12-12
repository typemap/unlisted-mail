CREATE TYPE "public"."user_role" AS ENUM('admin');--> statement-breakpoint
CREATE TYPE "public"."domain_status" AS ENUM('pending', 'active', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."provision_status" AS ENUM('pending', 'active', 'failed', 'deleting');--> statement-breakpoint
CREATE TYPE "public"."verification_mode" AS ENUM('local', 'public');--> statement-breakpoint
CREATE TYPE "public"."verification_record_type" AS ENUM('TXT', 'MX', 'CNAME');--> statement-breakpoint
CREATE TYPE "public"."credential_type" AS ENUM('password', 'passkey', 'totp', 'mailbox_jmap');--> statement-breakpoint
CREATE TYPE "public"."bundle_kind" AS ENUM('vault_passphrase_wrap', 'vault_recovery_wrap', 'mailbox_private_key');--> statement-breakpoint
CREATE TYPE "public"."public_key_status" AS ENUM('active', 'retired');--> statement-breakpoint
CREATE TABLE "encrypted_contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "preferences" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "preferences_size_ck" CHECK (octet_length("preferences"."data"::text) <= 16384)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"login" text NOT NULL,
	"role" "user_role" DEFAULT 'admin' NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_login_lower_ck" CHECK ("users"."login" = lower("users"."login") AND length("users"."login") BETWEEN 3 AND 254)
);
--> statement-breakpoint
CREATE TABLE "domain_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"domain_id" uuid NOT NULL,
	"token" text NOT NULL,
	"record_type" "verification_record_type" NOT NULL,
	"record_name" text NOT NULL,
	"checked_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"status" "domain_status" DEFAULT 'pending' NOT NULL,
	"verification_mode" "verification_mode" DEFAULT 'local' NOT NULL,
	"catch_all_enabled" boolean DEFAULT false NOT NULL,
	"stalwart_id" text,
	"provision_status" "provision_status" DEFAULT 'pending' NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "domains_name_lower_ck" CHECK ("domains"."name" = lower("domains"."name") AND length("domains"."name") BETWEEN 1 AND 253)
);
--> statement-breakpoint
CREATE TABLE "aliases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"domain_id" uuid NOT NULL,
	"address" text NOT NULL,
	"target_mailbox_id" uuid NOT NULL,
	"is_catch_all" boolean DEFAULT false NOT NULL,
	"disabled" boolean DEFAULT false NOT NULL,
	"stalwart_id" text,
	"provision_status" "provision_status" DEFAULT 'pending' NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "aliases_address_lower_ck" CHECK ("aliases"."address" = lower("aliases"."address") AND position('@' in "aliases"."address") > 1),
	CONSTRAINT "aliases_catch_all_ck" CHECK ("aliases"."is_catch_all" = ("aliases"."address" LIKE '*@%'))
);
--> statement-breakpoint
CREATE TABLE "mailboxes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"domain_id" uuid NOT NULL,
	"local_part" text NOT NULL,
	"receive_enabled" boolean DEFAULT false NOT NULL,
	"disabled" boolean DEFAULT false NOT NULL,
	"quota_bytes" bigint,
	"stalwart_account_id" text,
	"provision_status" "provision_status" DEFAULT 'pending' NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailboxes_local_part_ck" CHECK ("mailboxes"."local_part" = lower("mailboxes"."local_part") AND length("mailboxes"."local_part") BETWEEN 1 AND 64),
	CONSTRAINT "mailboxes_quota_ck" CHECK ("mailboxes"."quota_bytes" IS NULL OR "mailboxes"."quota_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"mailbox_id" uuid,
	"type" "credential_type" NOT NULL,
	"label" text,
	"secret_hash" text,
	"webauthn_credential_id" "bytea",
	"public_key" "bytea",
	"sign_count" bigint,
	"transports" text[],
	"ciphertext" "bytea",
	"nonce" "bytea",
	"key_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "credentials_shape_ck" CHECK ((
        ("credentials"."type" = 'password' AND "credentials"."secret_hash" IS NOT NULL AND "credentials"."mailbox_id" IS NULL
          AND "credentials"."ciphertext" IS NULL AND "credentials"."public_key" IS NULL)
        OR ("credentials"."type" = 'passkey' AND "credentials"."webauthn_credential_id" IS NOT NULL AND "credentials"."public_key" IS NOT NULL
          AND "credentials"."sign_count" IS NOT NULL AND "credentials"."secret_hash" IS NULL AND "credentials"."ciphertext" IS NULL AND "credentials"."mailbox_id" IS NULL)
        OR ("credentials"."type" = 'totp' AND "credentials"."ciphertext" IS NOT NULL AND "credentials"."nonce" IS NOT NULL AND "credentials"."key_id" IS NOT NULL
          AND "credentials"."secret_hash" IS NULL AND "credentials"."public_key" IS NULL AND "credentials"."mailbox_id" IS NULL)
        OR ("credentials"."type" = 'mailbox_jmap' AND "credentials"."ciphertext" IS NOT NULL AND "credentials"."nonce" IS NOT NULL AND "credentials"."key_id" IS NOT NULL
          AND "credentials"."mailbox_id" IS NOT NULL AND "credentials"."secret_hash" IS NULL AND "credentials"."public_key" IS NULL)
      ))
);
--> statement-breakpoint
CREATE TABLE "devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"label" text NOT NULL,
	"user_agent_family" text,
	"last_seen_day" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "devices_label_ck" CHECK (length("devices"."label") BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "rate_limits" (
	"scope" text NOT NULL,
	"key_hash" "bytea" NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"window_start" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rate_limits_scope_key_hash_pk" PRIMARY KEY("scope","key_hash"),
	CONSTRAINT "rate_limits_key_len_ck" CHECK (octet_length("rate_limits"."key_hash") = 32)
);
--> statement-breakpoint
CREATE TABLE "recovery_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "security_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "security_events_type_ck" CHECK (length("security_events"."type") BETWEEN 1 AND 64),
	CONSTRAINT "security_events_details_ck" CHECK (octet_length("security_events"."details"::text) <= 2048)
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"device_id" uuid,
	"token_hash" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idle_expires_at" timestamp with time zone NOT NULL,
	"absolute_expires_at" timestamp with time zone NOT NULL,
	"rotated_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "sessions_token_hash_len_ck" CHECK (octet_length("sessions"."token_hash") = 32)
);
--> statement-breakpoint
CREATE TABLE "encrypted_key_bundles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" "bundle_kind" NOT NULL,
	"mailbox_id" uuid,
	"ciphertext" "bytea" NOT NULL,
	"kdf_params" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_bundles_version_ck" CHECK ("encrypted_key_bundles"."version" >= 1),
	CONSTRAINT "key_bundles_kind_mailbox_ck" CHECK (("encrypted_key_bundles"."kind" = 'mailbox_private_key') = ("encrypted_key_bundles"."mailbox_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "public_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"armored" text NOT NULL,
	"status" "public_key_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "public_keys_fingerprint_ck" CHECK ("public_keys"."fingerprint" ~ '^[0-9a-f]{40,64}$'),
	CONSTRAINT "public_keys_retired_ck" CHECK (("public_keys"."status" = 'retired') = ("public_keys"."retired_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "encrypted_contacts" ADD CONSTRAINT "encrypted_contacts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preferences" ADD CONSTRAINT "preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domain_verifications" ADD CONSTRAINT "domain_verifications_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domains" ADD CONSTRAINT "domains_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aliases" ADD CONSTRAINT "aliases_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domains"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aliases" ADD CONSTRAINT "aliases_target_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("target_mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mailboxes" ADD CONSTRAINT "mailboxes_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mailboxes" ADD CONSTRAINT "mailboxes_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domains"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_codes" ADD CONSTRAINT "recovery_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_events" ADD CONSTRAINT "security_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "encrypted_key_bundles" ADD CONSTRAINT "encrypted_key_bundles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "encrypted_key_bundles" ADD CONSTRAINT "encrypted_key_bundles_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "public_keys" ADD CONSTRAINT "public_keys_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "encrypted_contacts_user_idx" ON "encrypted_contacts" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "preferences_user_uq" ON "preferences" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_login_uq" ON "users" USING btree ("login");--> statement-breakpoint
CREATE UNIQUE INDEX "domain_verifications_token_uq" ON "domain_verifications" USING btree ("token");--> statement-breakpoint
CREATE UNIQUE INDEX "domain_verifications_record_uq" ON "domain_verifications" USING btree ("domain_id","record_type","record_name");--> statement-breakpoint
CREATE UNIQUE INDEX "domains_name_uq" ON "domains" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "domains_idempotency_key_uq" ON "domains" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "domains_stalwart_id_uq" ON "domains" USING btree ("stalwart_id");--> statement-breakpoint
CREATE INDEX "domains_provision_status_idx" ON "domains" USING btree ("provision_status");--> statement-breakpoint
CREATE UNIQUE INDEX "aliases_address_uq" ON "aliases" USING btree ("address");--> statement-breakpoint
CREATE UNIQUE INDEX "aliases_idempotency_key_uq" ON "aliases" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "aliases_target_idx" ON "aliases" USING btree ("target_mailbox_id");--> statement-breakpoint
CREATE INDEX "aliases_domain_idx" ON "aliases" USING btree ("domain_id");--> statement-breakpoint
CREATE UNIQUE INDEX "aliases_one_catch_all_uq" ON "aliases" USING btree ("domain_id") WHERE "aliases"."is_catch_all";--> statement-breakpoint
CREATE UNIQUE INDEX "mailboxes_local_domain_uq" ON "mailboxes" USING btree ("local_part","domain_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mailboxes_idempotency_key_uq" ON "mailboxes" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "mailboxes_stalwart_account_uq" ON "mailboxes" USING btree ("stalwart_account_id");--> statement-breakpoint
CREATE INDEX "mailboxes_owner_idx" ON "mailboxes" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "mailboxes_domain_idx" ON "mailboxes" USING btree ("domain_id");--> statement-breakpoint
CREATE INDEX "mailboxes_provision_status_idx" ON "mailboxes" USING btree ("provision_status");--> statement-breakpoint
CREATE INDEX "credentials_user_idx" ON "credentials" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "credentials_mailbox_idx" ON "credentials" USING btree ("mailbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credentials_webauthn_id_uq" ON "credentials" USING btree ("webauthn_credential_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credentials_one_password_uq" ON "credentials" USING btree ("user_id") WHERE "credentials"."type" = 'password';--> statement-breakpoint
CREATE UNIQUE INDEX "credentials_one_mailbox_jmap_uq" ON "credentials" USING btree ("mailbox_id") WHERE "credentials"."type" = 'mailbox_jmap';--> statement-breakpoint
CREATE INDEX "devices_user_idx" ON "devices" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "rate_limits_expires_idx" ON "rate_limits" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "recovery_codes_user_hash_uq" ON "recovery_codes" USING btree ("user_id","code_hash");--> statement-breakpoint
CREATE INDEX "security_events_user_created_idx" ON "security_events" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "security_events_type_created_idx" ON "security_events" USING btree ("type","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_token_hash_uq" ON "sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_device_idx" ON "sessions" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "sessions_absolute_expires_idx" ON "sessions" USING btree ("absolute_expires_at");--> statement-breakpoint
CREATE INDEX "key_bundles_user_idx" ON "encrypted_key_bundles" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "key_bundles_mailbox_idx" ON "encrypted_key_bundles" USING btree ("mailbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "key_bundles_vault_version_uq" ON "encrypted_key_bundles" USING btree ("user_id","kind","version") WHERE "encrypted_key_bundles"."mailbox_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "key_bundles_mailbox_version_uq" ON "encrypted_key_bundles" USING btree ("user_id","kind","mailbox_id","version") WHERE "encrypted_key_bundles"."mailbox_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "public_keys_fingerprint_uq" ON "public_keys" USING btree ("fingerprint");--> statement-breakpoint
CREATE INDEX "public_keys_mailbox_idx" ON "public_keys" USING btree ("mailbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "public_keys_one_active_uq" ON "public_keys" USING btree ("mailbox_id") WHERE "public_keys"."status" = 'active';