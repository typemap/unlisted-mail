import { and, eq } from "drizzle-orm";
import { schema, type Db } from "@pm/database";

const { sessions, users } = schema;

/**
 * Read-only liveness check for a long-lived stream (F-11): does not slide the idle window, so an open stream cannot
 * keep an otherwise idle session alive. Mirrors validateSession's rules: revocation, idle and absolute expiry, disabled user.
 */
export async function isSessionLive(db: Db, sessionId: string, now: Date): Promise<boolean> {
  const [row] = await db
    .select({ s: sessions, disabledAt: users.disabledAt })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, sessionId)))
    .limit(1);
  if (!row) return false;
  const { s, disabledAt } = row;
  if (s.revokedAt !== null && s.revokedAt.getTime() <= now.getTime()) return false;
  if (s.idleExpiresAt.getTime() <= now.getTime() || s.absoluteExpiresAt.getTime() <= now.getTime()) return false;
  return disabledAt === null;
}
