import type { Context } from "hono";
import { createDb } from "@pm/database";
import { createKeyring, type AuthContext, type WrapKeyring } from "@pm/auth";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { selectPasswordHasher } from "./remote-hasher.js";

const MIN_SESSION_SECRET_LENGTH = 32;
const keyrings = new Map<string, Promise<WrapKeyring>>();

/**
 * Builds the per-request auth context from bindings. Fails with a generic 503 (never the reason) when auth is not
 * configured, so a misconfigured deployment cannot run with weakened security.
 */
export async function getAuth(c: Context<AppEnv>): Promise<AuthContext> {
  const existing = c.get("auth");
  if (existing) return existing;
  const { DATABASE_URL, SESSION_SECRET, CREDENTIAL_WRAP_KEY } = c.env;
  if (!DATABASE_URL || !SESSION_SECRET || !CREDENTIAL_WRAP_KEY || SESSION_SECRET.length < MIN_SESSION_SECRET_LENGTH) {
    throw new ApiError(503, "auth_unavailable", "Authentication is not available");
  }
  let ring = keyrings.get(CREDENTIAL_WRAP_KEY);
  if (!ring) {
    ring = createKeyring(CREDENTIAL_WRAP_KEY);
    keyrings.set(CREDENTIAL_WRAP_KEY, ring);
  }
  let keyring: WrapKeyring;
  try {
    keyring = await ring;
  } catch {
    keyrings.delete(CREDENTIAL_WRAP_KEY);
    throw new ApiError(503, "auth_unavailable", "Authentication is not available");
  }
  // undefined = in-process Argon2; `gateway` = remote, and a bad configuration throws 503 hasher_unavailable (fail closed).
  const hasher = selectPasswordHasher(c.env, c.get("mailDeps")?.stalwartFetch);
  const auth: AuthContext = { db: createDb(DATABASE_URL), keyring, sessionSecret: SESSION_SECRET, now: c.get("clock"), hasher };
  c.set("auth", auth);
  return auth;
}
