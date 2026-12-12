import { sql } from "drizzle-orm";
import { boolean, check, index, pgEnum, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { PROVISION_STATUSES, createdAt, pk, tstz, updatedAt } from "./_common.js";
import { users } from "./users.js";

export const provisionStatus = pgEnum("provision_status", PROVISION_STATUSES);
export const domainStatus = pgEnum("domain_status", ["pending", "active", "disabled"]);
export const verificationMode = pgEnum("verification_mode", ["local", "public"]);
export const verificationRecordType = pgEnum("verification_record_type", ["TXT", "MX", "CNAME"]);

export const domains = pgTable(
  "domains",
  {
    id: pk(),
    /** Lower-case ASCII (punycode) domain name. */
    name: text("name").notNull(),
    status: domainStatus("status").notNull().default("pending"),
    verificationMode: verificationMode("verification_mode").notNull().default("local"),
    catchAllEnabled: boolean("catch_all_enabled").notNull().default(false),
    stalwartId: text("stalwart_id"),
    provisionStatus: provisionStatus("provision_status").notNull().default("pending"),
    idempotencyKey: text("idempotency_key").notNull(),
    /** Audit only; deleting the creating admin must not delete domains. */
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("domains_name_uq").on(t.name),
    uniqueIndex("domains_idempotency_key_uq").on(t.idempotencyKey),
    uniqueIndex("domains_stalwart_id_uq").on(t.stalwartId),
    index("domains_provision_status_idx").on(t.provisionStatus),
    check("domains_name_lower_ck", sql`${t.name} = lower(${t.name}) AND length(${t.name}) BETWEEN 1 AND 253`),
  ],
);

export const domainVerifications = pgTable(
  "domain_verifications",
  {
    id: pk(),
    domainId: uuid("domain_id")
      .notNull()
      .references(() => domains.id, { onDelete: "cascade" }),
    /** Public challenge value (published in DNS); not a secret. */
    token: text("token").notNull(),
    recordType: verificationRecordType("record_type").notNull(),
    recordName: text("record_name").notNull(),
    checkedAt: tstz("checked_at"),
    verifiedAt: tstz("verified_at"),
    expiresAt: tstz("expires_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("domain_verifications_token_uq").on(t.token),
    uniqueIndex("domain_verifications_record_uq").on(t.domainId, t.recordType, t.recordName),
  ],
);
