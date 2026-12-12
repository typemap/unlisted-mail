import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgEnum, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { bytea, createdAt, pk, tstz } from "./_common.js";
import { mailboxes } from "./mail.js";
import { users } from "./users.js";

export const publicKeyStatus = pgEnum("public_key_status", ["active", "retired"]);

export const publicKeys = pgTable(
  "public_keys",
  {
    id: pk(),
    mailboxId: uuid("mailbox_id")
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    /** Lower-case hex OpenPGP fingerprint. */
    fingerprint: text("fingerprint").notNull(),
    armored: text("armored").notNull(),
    status: publicKeyStatus("status").notNull().default("active"),
    createdAt: createdAt(),
    retiredAt: tstz("retired_at"),
  },
  (t) => [
    uniqueIndex("public_keys_fingerprint_uq").on(t.fingerprint),
    index("public_keys_mailbox_idx").on(t.mailboxId),
    // Exactly one active key per mailbox; retired keys are kept for decryption.
    uniqueIndex("public_keys_one_active_uq").on(t.mailboxId).where(sql`${t.status} = 'active'`),
    check("public_keys_fingerprint_ck", sql`${t.fingerprint} ~ '^[0-9a-f]{40,64}$'`),
    check("public_keys_retired_ck", sql`(${t.status} = 'retired') = (${t.retiredAt} IS NOT NULL)`),
  ],
);

export const bundleKind = pgEnum("bundle_kind", [
  "vault_passphrase_wrap",
  "vault_recovery_wrap",
  "mailbox_private_key",
]);

/**
 * Client-encrypted key material only. `version` (F-09) only ever increases per
 * (user, kind, mailbox): the unique indexes forbid reuse, and writers must insert
 * max(version)+1 inside a transaction; clients refuse a lower version than they have seen.
 */
export const encryptedKeyBundles = pgTable(
  "encrypted_key_bundles",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: bundleKind("kind").notNull(),
    mailboxId: uuid("mailbox_id").references(() => mailboxes.id, { onDelete: "cascade" }),
    ciphertext: bytea("ciphertext").notNull(),
    kdfParams: jsonb("kdf_params").$type<Record<string, unknown>>().notNull(),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [
    index("key_bundles_user_idx").on(t.userId),
    index("key_bundles_mailbox_idx").on(t.mailboxId),
    uniqueIndex("key_bundles_vault_version_uq")
      .on(t.userId, t.kind, t.version)
      .where(sql`${t.mailboxId} IS NULL`),
    uniqueIndex("key_bundles_mailbox_version_uq")
      .on(t.userId, t.kind, t.mailboxId, t.version)
      .where(sql`${t.mailboxId} IS NOT NULL`),
    check("key_bundles_version_ck", sql`${t.version} >= 1`),
    check(
      "key_bundles_kind_mailbox_ck",
      sql`(${t.kind} = 'mailbox_private_key') = (${t.mailboxId} IS NOT NULL)`,
    ),
  ],
);
