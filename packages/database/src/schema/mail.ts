import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, pk, updatedAt } from "./_common.js";
import { domains, provisionStatus } from "./domains.js";
import { users } from "./users.js";

export const mailboxes = pgTable(
  "mailboxes",
  {
    id: pk(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** A domain with mailboxes cannot be deleted by accident. */
    domainId: uuid("domain_id")
      .notNull()
      .references(() => domains.id, { onDelete: "restrict" }),
    localPart: text("local_part").notNull(),
    /** Optional human name shown in the client (plain text, at most 100 characters). */
    displayName: text("display_name"),
    /**
     * True once Stalwart accepts mail for the account. Set on activation: Stalwart cannot create an
     * already-encrypted account, so mail arriving before the at-rest key is registered is stored in plaintext and the
     * client derives each message's state from the message itself (F-16). Does NOT mean "at-rest key registered".
     */
    receiveEnabled: boolean("receive_enabled").notNull().default(false),
    disabled: boolean("disabled").notNull().default(false),
    quotaBytes: bigint("quota_bytes", { mode: "number" }),
    stalwartAccountId: text("stalwart_account_id"),
    provisionStatus: provisionStatus("provision_status").notNull().default("pending"),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("mailboxes_local_domain_uq").on(t.localPart, t.domainId),
    uniqueIndex("mailboxes_idempotency_key_uq").on(t.idempotencyKey),
    uniqueIndex("mailboxes_stalwart_account_uq").on(t.stalwartAccountId),
    index("mailboxes_owner_idx").on(t.ownerUserId),
    index("mailboxes_domain_idx").on(t.domainId),
    index("mailboxes_provision_status_idx").on(t.provisionStatus),
    check("mailboxes_local_part_ck", sql`${t.localPart} = lower(${t.localPart}) AND length(${t.localPart}) BETWEEN 1 AND 64`),
    check("mailboxes_display_name_ck", sql`${t.displayName} IS NULL OR length(${t.displayName}) BETWEEN 1 AND 100`),
    check("mailboxes_quota_ck", sql`${t.quotaBytes} IS NULL OR ${t.quotaBytes} >= 0`),
  ],
);

export const aliases = pgTable(
  "aliases",
  {
    id: pk(),
    domainId: uuid("domain_id")
      .notNull()
      .references(() => domains.id, { onDelete: "restrict" }),
    /** Full lower-case address. Catch-all aliases use `*@domain`. */
    address: text("address").notNull(),
    targetMailboxId: uuid("target_mailbox_id")
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    isCatchAll: boolean("is_catch_all").notNull().default(false),
    disabled: boolean("disabled").notNull().default(false),
    stalwartId: text("stalwart_id"),
    provisionStatus: provisionStatus("provision_status").notNull().default("pending"),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("aliases_address_uq").on(t.address),
    uniqueIndex("aliases_idempotency_key_uq").on(t.idempotencyKey),
    index("aliases_target_idx").on(t.targetMailboxId),
    index("aliases_domain_idx").on(t.domainId),
    // At most one catch-all per domain.
    uniqueIndex("aliases_one_catch_all_uq").on(t.domainId).where(sql`${t.isCatchAll}`),
    check("aliases_address_lower_ck", sql`${t.address} = lower(${t.address}) AND position('@' in ${t.address}) > 1`),
    check("aliases_catch_all_ck", sql`${t.isCatchAll} = (${t.address} LIKE '*@%')`),
  ],
);
