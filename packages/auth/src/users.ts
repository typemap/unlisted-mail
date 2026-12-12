import { and, eq } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import { pgErrorCode } from "./context.js";
import { assertPasswordPolicy, hashPassword, type PasswordHasher } from "./password.js";
import { recordSecurityEvent } from "./events.js";
import { revokeAllSessions } from "./sessions.js";

const { users, credentials } = schema;

export class LoginTakenError extends Error {
  constructor() {
    super("Login already exists");
    this.name = "LoginTakenError";
  }
}
export class InvalidLoginError extends Error {
  constructor() {
    super("Login must be an email-like address (3-254 characters)");
    this.name = "InvalidLoginError";
  }
}
export class UserNotFoundError extends Error {
  constructor() {
    super("User not found");
    this.name = "UserNotFoundError";
  }
}

const LOGIN_FORMAT = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** Canonical form used for storage and lookup: trimmed, lower-case. No validation. */
export const normalizeLogin = (login: string): string => login.trim().toLowerCase();

export function assertValidLogin(normalized: string): void {
  if (normalized.length < 3 || normalized.length > 254 || !LOGIN_FORMAT.test(normalized)) throw new InvalidLoginError();
}

export async function adminExists(db: Db): Promise<boolean> {
  const rows = await db.select({ id: users.id }).from(users).where(eq(users.role, "admin")).limit(1);
  return rows.length > 0;
}

/** Creates the user and its password credential atomically (db.batch). Used by the local CLI and tests only. */
export async function createAdminUser(db: Db, input: { login: string; password: string }, hasher?: PasswordHasher): Promise<{ id: string; login: string }> {
  const login = normalizeLogin(input.login);
  assertValidLogin(login);
  assertPasswordPolicy(input.password);
  const secretHash = await hashPassword(input.password, undefined, hasher);
  const id = crypto.randomUUID();
  try {
    await db.batch([
      db.insert(users).values({ id, login, role: "admin" }),
      db.insert(credentials).values({ userId: id, type: "password", secretHash }),
    ]);
  } catch (e) {
    if (pgErrorCode(e) === "23505") throw new LoginTakenError();
    throw e;
  }
  await recordSecurityEvent(db, "admin_created", id);
  return { id, login };
}

/** Replaces the password hash and revokes every session of the user. Local CLI only (no HTTP route). */
export async function resetPassword(db: Db, input: { login: string; password: string }, hasher?: PasswordHasher): Promise<{ id: string }> {
  const login = normalizeLogin(input.login);
  assertPasswordPolicy(input.password);
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.login, login)).limit(1);
  if (!user) throw new UserNotFoundError();
  const secretHash = await hashPassword(input.password, undefined, hasher);
  const updated = await db
    .update(credentials)
    .set({ secretHash })
    .where(and(eq(credentials.userId, user.id), eq(credentials.type, "password")))
    .returning({ id: credentials.id });
  if (updated.length === 0) await db.insert(credentials).values({ userId: user.id, type: "password", secretHash });
  await revokeAllSessions(db, user.id, new Date());
  await recordSecurityEvent(db, "admin_password_reset", user.id);
  return { id: user.id };
}
