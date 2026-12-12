import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { bytea, createdAt, pk, tstz } from "./_common.js";
import { mailboxes } from "./mail.js";
import { users } from "./users.js";

/** Deliberately coarse: label and UA family only, day-granular last seen. */
export const devices = pgTable(
  "devices",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    userAgentFamily: text("user_agent_family"),
    lastSeenDay: date("last_seen_day", { mode: "string" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("devices_user_idx").on(t.userId),
    check("devices_label_ck", sql`length(${t.label}) BETWEEN 1 AND 100`),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deviceId: uuid("device_id").references(() => devices.id, { onDelete: "cascade" }),
    /** SHA-256 of the 256-bit session token (32 bytes). The raw token is never stored. */
    tokenHash: bytea("token_hash").notNull(),
    createdAt: createdAt(),
    lastSeenAt: tstz("last_seen_at").defaultNow().notNull(),
    idleExpiresAt: tstz("idle_expires_at").notNull(),
    absoluteExpiresAt: tstz("absolute_expires_at").notNull(),
    rotatedAt: tstz("rotated_at"),
    revokedAt: tstz("revoked_at"),
  },
  (t) => [
    uniqueIndex("sessions_token_hash_uq").on(t.tokenHash),
    index("sessions_user_idx").on(t.userId),
    index("sessions_device_idx").on(t.deviceId),
    index("sessions_absolute_expires_idx").on(t.absoluteExpiresAt),
    check("sessions_token_hash_len_ck", sql`octet_length(${t.tokenHash}) = 32`),
  ],
);

export const credentialType = pgEnum("credential_type", ["password", "passkey", "totp", "mailbox_jmap"]);

/**
 * One table, four shapes (enforced by the check constraint):
 * - password:     secret_hash (Argon2id string)
 * - passkey:      webauthn_credential_id + public_key + sign_count (+ transports)
 * - totp:         ciphertext + nonce + key_id (AES-256-GCM under a derived subkey, F-08)
 * - mailbox_jmap: same ciphertext triple, plus mailbox_id
 * AAD for ciphertext rows = table + row id + purpose (not stored; derived from type/id).
 */
export const credentials = pgTable(
  "credentials",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    mailboxId: uuid("mailbox_id").references(() => mailboxes.id, { onDelete: "cascade" }),
    type: credentialType("type").notNull(),
    label: text("label"),
    secretHash: text("secret_hash"),
    webauthnCredentialId: bytea("webauthn_credential_id"),
    publicKey: bytea("public_key"),
    signCount: bigint("sign_count", { mode: "number" }),
    transports: text("transports").array(),
    ciphertext: bytea("ciphertext"),
    nonce: bytea("nonce"),
    keyId: text("key_id"),
    createdAt: createdAt(),
    lastUsedAt: tstz("last_used_at"),
  },
  (t) => [
    index("credentials_user_idx").on(t.userId),
    index("credentials_mailbox_idx").on(t.mailboxId),
    uniqueIndex("credentials_webauthn_id_uq").on(t.webauthnCredentialId),
    uniqueIndex("credentials_one_password_uq").on(t.userId).where(sql`${t.type} = 'password'`),
    uniqueIndex("credentials_one_mailbox_jmap_uq").on(t.mailboxId).where(sql`${t.type} = 'mailbox_jmap'`),
    check(
      "credentials_shape_ck",
      sql`(
        (${t.type} = 'password' AND ${t.secretHash} IS NOT NULL AND ${t.mailboxId} IS NULL
          AND ${t.ciphertext} IS NULL AND ${t.publicKey} IS NULL)
        OR (${t.type} = 'passkey' AND ${t.webauthnCredentialId} IS NOT NULL AND ${t.publicKey} IS NOT NULL
          AND ${t.signCount} IS NOT NULL AND ${t.secretHash} IS NULL AND ${t.ciphertext} IS NULL AND ${t.mailboxId} IS NULL)
        OR (${t.type} = 'totp' AND ${t.ciphertext} IS NOT NULL AND ${t.nonce} IS NOT NULL AND ${t.keyId} IS NOT NULL
          AND ${t.secretHash} IS NULL AND ${t.publicKey} IS NULL AND ${t.mailboxId} IS NULL)
        OR (${t.type} = 'mailbox_jmap' AND ${t.ciphertext} IS NOT NULL AND ${t.nonce} IS NOT NULL AND ${t.keyId} IS NOT NULL
          AND ${t.mailboxId} IS NOT NULL AND ${t.secretHash} IS NULL AND ${t.publicKey} IS NULL)
      )`,
    ),
  ],
);

/** Hash + used_at only. Plaintext codes are shown once and never stored. */
export const recoveryCodes = pgTable(
  "recovery_codes",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    usedAt: tstz("used_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("recovery_codes_user_hash_uq").on(t.userId, t.codeHash)],
);

/**
 * Audit trail. Deliberately no IP, user agent or message data. Events outlive
 * the user (SET NULL) so the trail survives account deletion.
 */
export const securityEvents = pgTable(
  "security_events",
  {
    id: pk(),
    type: text("type").notNull(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    details: jsonb("details").$type<Record<string, string | number | boolean | null>>().notNull().default({}),
  },
  (t) => [
    index("security_events_user_created_idx").on(t.userId, t.createdAt),
    index("security_events_type_created_idx").on(t.type, t.createdAt),
    check("security_events_type_ck", sql`length(${t.type}) BETWEEN 1 AND 64`),
    check("security_events_details_ck", sql`octet_length(${t.details}::text) <= 2048`),
  ],
);

/**
 * F-10 counters. Separate from security_events: high-churn, TTL-purged, and
 * must never be mixed into the audit trail. key_hash = HMAC(rotating secret, scope input);
 * no raw IP or account identifier is stored.
 */
export const rateLimits = pgTable(
  "rate_limits",
  {
    scope: text("scope").notNull(),
    keyHash: bytea("key_hash").notNull(),
    count: integer("count").notNull().default(0),
    windowStart: tstz("window_start").defaultNow().notNull(),
    expiresAt: tstz("expires_at").notNull(),
    /** Random id of the attempt that last incremented the counter (lets one atomic upsert tell "reserved" from "blocked"). */
    ticket: text("ticket"),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.keyHash] }),
    index("rate_limits_expires_idx").on(t.expiresAt),
    check("rate_limits_key_len_ck", sql`octet_length(${t.keyHash}) = 32`),
  ],
);
