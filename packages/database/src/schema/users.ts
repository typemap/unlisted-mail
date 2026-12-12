import { sql } from "drizzle-orm";
import { check, index, jsonb, pgEnum, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { bytea, createdAt, pk, tstz, updatedAt } from "./_common.js";

/** `admin` is created by the local CLI only; `user` is a self-registered account with no administration rights. */
export const userRole = pgEnum("user_role", ["admin", "user"]);

/** Admins come from the local admin CLI; `user` rows come from public self-registration (`registered_at` set). */
export const users = pgTable(
  "users",
  {
    id: pk(),
    /** Email-like login, stored lower-case. */
    login: text("login").notNull(),
    role: userRole("role").notNull().default("user"),
    disabledAt: tstz("disabled_at"),
    /** Set only by public self-registration; the new-account send limits run for N days from this instant. */
    registeredAt: tstz("registered_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("users_login_uq").on(t.login),
    check("users_login_lower_ck", sql`${t.login} = lower(${t.login}) AND length(${t.login}) BETWEEN 3 AND 254`),
  ],
);

/** Argon2id hash of the normalized 12-word recovery phrase. One row per user; the phrase itself is never stored. */
export const recoveryPhrases = pgTable("recovery_phrases", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  phraseHash: text("phrase_hash").notNull(),
  createdAt: createdAt(),
  rotatedAt: tstz("rotated_at"),
});

/** Non-sensitive preferences only; one row per user. */
export const preferences = pgTable(
  "preferences",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("preferences_user_uq").on(t.userId),
    check("preferences_size_ck", sql`octet_length(${t.data}::text) <= 16384`),
  ],
);

/** Contacts are encrypted client-side; the server only ever sees ciphertext. */
export const encryptedContacts = pgTable(
  "encrypted_contacts",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ciphertext: bytea("ciphertext").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("encrypted_contacts_user_idx").on(t.userId)],
);
