import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import * as schema from "./schema/index.js";

export type Db = ReturnType<typeof createDb>;

/**
 * Workers-compatible client: Neon's HTTP driver (fetch-based, stateless). No sockets or
 * connection pool to leak across requests, no Node APIs; create one per request or per isolate.
 * Limits: no interactive transactions (use `db.batch([...])`, which is atomic, or a
 * single SQL statement). Interactive transactions, if ever needed, need the WebSocket Pool
 * driver (or Hyperdrive + a TCP driver in production, see ARCHITECTURE section 11).
 * Pass the pooled URL at runtime; migrations use the direct URL via drizzle-kit.
 */
export function createDb(databaseUrl: string) {
  if (!databaseUrl) throw new TypeError("DATABASE_URL is required");
  return drizzle(neon(databaseUrl), { schema });
}

/** Cheap connectivity probe. Rejects on failure; callers must not log the error's connection details. */
export async function pingDb(db: Db): Promise<void> {
  await db.execute("select 1");
}
