import type { Db } from "@pm/database";
import type { PasswordHasher } from "./password.js";
import type { WrapKeyring } from "./wrap.js";

/** Everything the DB-backed auth services need. `now` is injectable so tests can move the clock. */
export interface AuthContext {
  readonly db: Db;
  readonly keyring: WrapKeyring;
  /** SESSION_SECRET. Only ever used as HKDF input material (never as a key directly). */
  readonly sessionSecret: string;
  readonly now: () => Date;
  /** Where Argon2id runs. Unset: in-process (tests, local development). */
  readonly hasher?: PasswordHasher | undefined;
}

/** Postgres error code, unwrapping the driver/drizzle error chain. Never exposes the message. */
export function pgErrorCode(e: unknown): string | undefined {
  for (let cur: unknown = e, i = 0; cur && i < 5; i++, cur = (cur as { cause?: unknown }).cause) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}
