import { sql } from "drizzle-orm";
import { check, integer, pgTable, uuid } from "drizzle-orm/pg-core";
import { bytea, tstz } from "./_common.js";
import { users } from "./users.js";

/** Largest stored blob (decoded bytes). The Worker enforces it first; the check constraint is the backstop. */
export const BROWSER_SYNC_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Opt-in browser sync: one opaque blob per user, encrypted by the desktop browser before upload (the server never sees
 * plaintext and never parses it). `revision` starts at 1 and is bumped by an atomic compare-and-set on every write.
 * Deleted with the account; a password reset or recovery leaves it alone (the client handles data it cannot decrypt).
 */
export const browserSync = pgTable(
  "browser_sync",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    data: bytea("data").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    check("browser_sync_revision_ck", sql`${t.revision} >= 1`),
    check("browser_sync_size_ck", sql`octet_length(${t.data}) BETWEEN 1 AND 4194304`),
  ],
);
