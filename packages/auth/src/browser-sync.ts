// Storage of the opt-in browser sync blob: one opaque, client-encrypted value per user. The server never decodes or parses
// the plaintext; it only moves base64 text in and out. Base64 <-> bytea conversion happens inside Postgres
// (decode/encode), so a 4 MiB blob costs no per-byte JavaScript work in the Worker and travels as base64, not hex.
import { eq, sql } from "drizzle-orm";
import { schema, type Db } from "@pm/database";

const { browserSync } = schema;

/** Largest postgres `integer`; a revision never goes past it. */
export const BROWSER_SYNC_MAX_REVISION = 2_147_483_647;

export interface BrowserSyncRecord {
  revision: number;
  updatedAt: Date;
  /** Standard base64 with padding, no line breaks. */
  data: string;
}

export type BrowserSyncWrite = { ok: true; revision: number; updatedAt: Date } | { ok: false; currentRevision: number };

export async function getBrowserSync(db: Db, userId: string): Promise<BrowserSyncRecord | null> {
  const [row] = await db
    .select({
      revision: browserSync.revision,
      updatedAt: browserSync.updatedAt,
      // encode(.., 'base64') wraps every 76 characters; the contract is unwrapped base64.
      data: sql<string>`translate(encode(${browserSync.data}, 'base64'), E'\\n', '')`,
    })
    .from(browserSync)
    .where(eq(browserSync.userId, userId));
  return row ?? null;
}

/**
 * Compare-and-set in ONE statement: baseRevision 0 inserts revision 1 only if no row exists (ON CONFLICT DO NOTHING);
 * any other value updates only the row whose revision still equals it. No row returned = lost race or stale base.
 * `base64` must already be validated (strict standard base64, size checked) by the caller.
 */
export async function putBrowserSync(db: Db, userId: string, baseRevision: number, base64: string, now: Date): Promise<BrowserSyncWrite> {
  const data = sql`decode(${base64}, 'base64')`;
  const written =
    baseRevision === 0
      ? await db
          .insert(browserSync)
          .values({ userId, revision: 1, data, updatedAt: now })
          .onConflictDoNothing({ target: browserSync.userId })
          .returning({ revision: browserSync.revision, updatedAt: browserSync.updatedAt })
      : await db
          .update(browserSync)
          .set({ revision: sql`${browserSync.revision} + 1`, data, updatedAt: now })
          .where(sql`${browserSync.userId} = ${userId} AND ${browserSync.revision} = ${baseRevision}`)
          .returning({ revision: browserSync.revision, updatedAt: browserSync.updatedAt });
  const row = written[0];
  if (row) return { ok: true, revision: row.revision, updatedAt: row.updatedAt };
  // Informational only (the write already failed atomically): 0 when nothing is stored (anymore).
  const [current] = await db.select({ revision: browserSync.revision }).from(browserSync).where(eq(browserSync.userId, userId));
  return { ok: false, currentRevision: current?.revision ?? 0 };
}

/** Idempotent. */
export async function deleteBrowserSync(db: Db, userId: string): Promise<void> {
  await db.delete(browserSync).where(eq(browserSync.userId, userId));
}
