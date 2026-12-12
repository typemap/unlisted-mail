// TOTP enrolment/verification and recovery codes, on the `credentials` and `recovery_codes` tables.
//
// TOTP credential rows (type=totp): ciphertext/nonce/key_id hold the wrapped 160-bit secret (AAD = credentials + row id +
// "totp", F-08). `last_used_at` doubles as state without a schema change:
//   NULL            -> enrolment started but not confirmed (cannot be used to log in);
//   non-NULL        -> confirmed; the value is the START of the last accepted 30 s step. A code is accepted only for a
//                      strictly later step, and the row is advanced with a single conditional UPDATE, so a code can be used once.
import { and, eq, isNotNull, isNull, lt } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import { recordSecurityEvent } from "./events.js";
import { generateRecoveryCodes, hashRecoveryCode } from "./recovery.js";
import { generateTotpSecret, otpauthUri, verifyTotp, TOTP_PERIOD_SECONDS, base32Encode } from "./totp.js";
import { unwrapSecret, wrapSecret, type WrapKeyring } from "./wrap.js";

const { credentials, recoveryCodes } = schema;

export const TOTP_ISSUER = "Private Mail";

export class TotpAlreadyEnabledError extends Error {
  constructor() {
    super("TOTP is already enabled");
    this.name = "TotpAlreadyEnabledError";
  }
}

const stepStart = (step: number): Date => new Date(step * TOTP_PERIOD_SECONDS * 1000);

async function findTotp(db: Db, userId: string, confirmed: boolean) {
  const [row] = await db
    .select()
    .from(credentials)
    .where(
      and(eq(credentials.userId, userId), eq(credentials.type, "totp"), confirmed ? isNotNull(credentials.lastUsedAt) : isNull(credentials.lastUsedAt)),
    )
    .limit(1);
  return row;
}

export async function hasConfirmedTotp(db: Db, userId: string): Promise<boolean> {
  return (await findTotp(db, userId, true)) !== undefined;
}

type TotpRow = NonNullable<Awaited<ReturnType<typeof findTotp>>>;

async function secretOf(keyring: WrapKeyring, row: TotpRow): Promise<Uint8Array | null> {
  if (!row.ciphertext || !row.nonce || !row.keyId) return null;
  return unwrapSecret(keyring, { table: "credentials", rowId: row.id, purpose: "totp" }, { ciphertext: row.ciphertext, nonce: row.nonce, keyId: row.keyId });
}

/** Starts enrolment. Replaces any earlier unconfirmed secret. The URI (with the secret) is returned once and never stored in clear. */
export async function beginTotpEnrollment(db: Db, keyring: WrapKeyring, user: { id: string; login: string }): Promise<{ otpauthUri: string; secret: string }> {
  if (await findTotp(db, user.id, true)) throw new TotpAlreadyEnabledError();
  const secret = generateTotpSecret();
  const id = crypto.randomUUID();
  const wrapped = await wrapSecret(keyring, { table: "credentials", rowId: id, purpose: "totp" }, secret);
  await db.batch([
    db.delete(credentials).where(and(eq(credentials.userId, user.id), eq(credentials.type, "totp"), isNull(credentials.lastUsedAt))),
    db.insert(credentials).values({ id, userId: user.id, type: "totp", label: "Authenticator app", ciphertext: wrapped.ciphertext, nonce: wrapped.nonce, keyId: wrapped.keyId }),
  ]);
  return { otpauthUri: otpauthUri({ issuer: TOTP_ISSUER, account: user.login, secret }), secret: base32Encode(secret) };
}

/** True when the code matched the pending secret and enrolment is now active. */
export async function confirmTotpEnrollment(db: Db, keyring: WrapKeyring, userId: string, code: string, now: Date): Promise<boolean> {
  const row = await findTotp(db, userId, false);
  if (!row) return false;
  const secret = await secretOf(keyring, row);
  if (!secret) return false;
  const step = await verifyTotp(secret, code, now.getTime());
  if (step === null) return false;
  const claimed = await db
    .update(credentials)
    .set({ lastUsedAt: stepStart(step) })
    .where(and(eq(credentials.id, row.id), isNull(credentials.lastUsedAt)))
    .returning({ id: credentials.id });
  if (claimed.length === 0) return false;
  await recordSecurityEvent(db, "totp_enrolled", userId);
  return true;
}

/** Login-time check. Single use per time step (replay-safe, atomic). */
export async function verifyLoginTotp(db: Db, keyring: WrapKeyring, userId: string, code: string, now: Date): Promise<boolean> {
  const row = await findTotp(db, userId, true);
  if (!row) return false;
  const secret = await secretOf(keyring, row);
  if (!secret) return false;
  const step = await verifyTotp(secret, code, now.getTime());
  if (step === null) return false;
  const start = stepStart(step);
  const claimed = await db
    .update(credentials)
    .set({ lastUsedAt: start })
    .where(and(eq(credentials.id, row.id), isNotNull(credentials.lastUsedAt), lt(credentials.lastUsedAt, start)))
    .returning({ id: credentials.id });
  return claimed.length > 0;
}

/** Consumes a recovery code (single use, atomic). Logs a security event on success. */
export async function consumeRecoveryCode(db: Db, userId: string, code: string, now: Date): Promise<boolean> {
  const codeHash = await hashRecoveryCode(userId, code);
  if (!codeHash) return false;
  const used = await db
    .update(recoveryCodes)
    .set({ usedAt: now })
    .where(and(eq(recoveryCodes.userId, userId), eq(recoveryCodes.codeHash, codeHash), isNull(recoveryCodes.usedAt)))
    .returning({ id: recoveryCodes.id });
  if (used.length === 0) return false;
  await recordSecurityEvent(db, "recovery_code_used", userId);
  return true;
}

/** Replaces the whole set atomically (old codes stop working). Plaintext codes are returned once and never stored. */
export async function regenerateRecoveryCodes(db: Db, userId: string): Promise<string[]> {
  const codes = generateRecoveryCodes();
  const hashes = await Promise.all(codes.map((c) => hashRecoveryCode(userId, c)));
  if (hashes.some((h) => h === null)) throw new Error("generated recovery code failed validation");
  await db.batch([
    db.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)),
    db.insert(recoveryCodes).values(hashes.map((h) => ({ userId, codeHash: h as string }))),
  ]);
  await recordSecurityEvent(db, "recovery_codes_regenerated", userId);
  return codes;
}
