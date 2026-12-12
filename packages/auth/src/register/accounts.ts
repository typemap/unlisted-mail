// Public self-registration and recovery-phrase recovery, auth side (users, credentials, phrase hashes, limits).
// Mailbox provisioning is orchestrated by @pm/mail (registerAccount), which calls these building blocks.
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import { pgErrorCode, type AuthContext } from "../context.js";
import { recordSecurityEvent } from "../events.js";
import { hashPassword, verifyDummyPassword } from "../password.js";
import {
  POLICIES,
  accountIpKeyHash,
  accountKeyHash,
  clearLimit,
  consumeBudget,
  ipKeyHash,
  refundReservation,
  reserveAttempt,
  type LimitDecision,
  type LimitTarget,
  type Scope,
} from "../ratelimit.js";
import { revokeAllSessions } from "../sessions.js";
import { LoginTakenError, normalizeLogin } from "../users.js";
import { generatePhrase, hashPhrase, normalizePhrase, verifyPhrase } from "./phrase.js";

const { users, credentials, recoveryPhrases, rateLimits } = schema;

const DAY_MS = 24 * 60 * 60_000;
export const REGISTRATIONS_PER_IP_PER_DAY = 3;
export const REGISTRATIONS_PER_DAY = 300;
/** Successful recoveries per account per 24 h. */
export const RECOVERY_SUCCESSES_PER_DAY = 3;

/** Fixed-window public endpoint limit per client IP (HMAC key, no raw IP stored). Unknown IPs share one bucket. */
export async function takeIpBudget(ctx: Pick<AuthContext, "db" | "sessionSecret" | "now">, scope: Scope, ip: string | null, max: number, windowMs: number): Promise<LimitDecision> {
  const keyHash = await accountKeyHash(ctx.sessionSecret, `${scope}:${ip ?? "unknown"}`);
  return consumeBudget(ctx.db, ctx.now(), { scope, keyHash, amount: 1, max, windowMs });
}

export type RegistrationSlot = { ok: true; release: () => Promise<void> } | { ok: false; retryAfterSeconds: number };

/** 3 registrations per IP and 300 per day overall. `release` gives the slot back when the account was not created. */
export async function reserveRegistrationSlot(ctx: Pick<AuthContext, "db" | "sessionSecret" | "now">, ip: string | null): Promise<RegistrationSlot> {
  const { db } = ctx;
  const perIp = { scope: "register:ip", keyHash: await accountKeyHash(ctx.sessionSecret, `register:ip:${ip ?? "unknown"}`) } as const;
  const global = { scope: "register:global", keyHash: await accountKeyHash(ctx.sessionSecret, "register:global") } as const;
  const now = ctx.now();
  const a = await consumeBudget(db, now, { ...perIp, amount: 1, max: REGISTRATIONS_PER_IP_PER_DAY, windowMs: DAY_MS });
  if (!a.allowed) return { ok: false, retryAfterSeconds: a.retryAfterSeconds };
  const b = await consumeBudget(db, now, { ...global, amount: 1, max: REGISTRATIONS_PER_DAY, windowMs: DAY_MS });
  if (!b.allowed) {
    await refundReservation(db, perIp);
    return { ok: false, retryAfterSeconds: b.retryAfterSeconds };
  }
  return { ok: true, release: () => Promise.all([refundReservation(db, perIp), refundReservation(db, global)]).then(() => undefined) };
}

export interface RegisteredUser {
  id: string;
  login: string;
  role: "user";
}

/** User + password credential + phrase hash in ONE atomic batch. Throws LoginTakenError on a duplicate login. */
export async function createRegisteredUser(
  db: Db,
  input: { login: string; passwordHash: string; phraseHash: string; now: Date },
): Promise<RegisteredUser> {
  const id = crypto.randomUUID();
  try {
    await db.batch([
      db.insert(users).values({ id, login: input.login, role: "user", registeredAt: input.now }),
      db.insert(credentials).values({ userId: id, type: "password", secretHash: input.passwordHash }),
      db.insert(recoveryPhrases).values({ userId: id, phraseHash: input.phraseHash }),
    ]);
  } catch (e) {
    if (pgErrorCode(e) === "23505") throw new LoginTakenError();
    throw e;
  }
  return { id, login: input.login, role: "user" };
}

/** Rollback of a registration that did not complete (cascades to credentials, phrase, mailbox rows, sessions). */
export async function deleteRegisteredUser(db: Db, userId: string): Promise<void> {
  await db.delete(users).where(eq(users.id, userId));
}

/** Keeps the rows (an upstream account may exist) but makes the account unusable until an operator repairs it. */
export async function disableUser(db: Db, userId: string, now: Date): Promise<void> {
  await db.update(users).set({ disabledAt: now }).where(eq(users.id, userId));
}

/** Registrations counted in the current global 24 h window (0 when the window has expired). Drives the adaptive proof of work. */
export async function getRegistrationGlobalUsage(ctx: Pick<AuthContext, "db" | "sessionSecret" | "now">): Promise<number> {
  const keyHash = await accountKeyHash(ctx.sessionSecret, "register:global");
  const [row] = await ctx.db
    .select({ count: rateLimits.count, expiresAt: rateLimits.expiresAt })
    .from(rateLimits)
    .where(and(eq(rateLimits.scope, "register:global"), eq(rateLimits.keyHash, keyHash)))
    .limit(1);
  return row && row.expiresAt.getTime() > ctx.now().getTime() ? row.count : 0;
}

/** `registered_at + days`, or null for accounts that were not self-registered. */
export function newAccountUntil(registeredAt: Date | null, days: number): Date | null {
  return registeredAt ? new Date(registeredAt.getTime() + days * DAY_MS) : null;
}

export async function getNewAccountUntil(db: Db, userId: string, days: number): Promise<Date | null> {
  const [row] = await db.select({ registeredAt: users.registeredAt }).from(users).where(eq(users.id, userId)).limit(1);
  return newAccountUntil(row?.registeredAt ?? null, days);
}

export interface SendThrottle {
  /** True for every account that is not an administrator, including a missing user row (fail closed). */
  readonly publicUser: boolean;
  /** True while the new-account limits apply: within `days` of registration, or no registration time at all. */
  readonly newAccount: boolean;
}

/** Pure decision of the send throttle for a user row (null = no row). */
export function sendThrottleFor(row: { role: "admin" | "user"; registeredAt: Date | null } | null, days: number, now: Date): SendThrottle {
  if (row && row.role === "admin") return { publicUser: false, newAccount: false };
  const until = newAccountUntil(row?.registeredAt ?? null, days);
  return { publicUser: true, newAccount: until === null || until.getTime() > now.getTime() };
}

export async function getSendThrottle(db: Db, userId: string, days: number, now: Date): Promise<SendThrottle> {
  const [row] = await db.select({ role: users.role, registeredAt: users.registeredAt }).from(users).where(eq(users.id, userId)).limit(1);
  return sendThrottleFor(row ?? null, days, now);
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery

export interface RecoverInput {
  login: string;
  recoveryPhrase: string;
  newPassword: string;
  ip: string | null;
}

export type RecoverResult =
  | { ok: true; userId: string; recoveryPhrase: string[] }
  | { ok: false; reason: "invalid_recovery" }
  | { ok: false; reason: "rate_limited"; retryAfterSeconds: number };

/**
 * Same discipline as login: reserve per-IP, per-(account, IP) and account-wide attempts BEFORE hashing; a mismatch of any
 * kind (unknown account, no phrase, disabled, wrong phrase, malformed phrase) is the same `invalid_recovery` and does
 * the same Argon2 work. On success: new password, all sessions revoked, phrase rotated, counters cleared.
 * The caller validates the new password policy before calling.
 */
export async function recoverAccount(ctx: AuthContext, input: RecoverInput): Promise<RecoverResult> {
  const { db } = ctx;
  const now = ctx.now();
  const loginName = normalizeLogin(input.login);
  const ipTarget: LimitTarget = { scope: "recover:ip", keyHash: await ipKeyHash(ctx.sessionSecret, input.ip ?? "unknown", now), policy: POLICIES.loginIp };
  const acct: LimitTarget = { scope: "recover:acctip", keyHash: await accountIpKeyHash(ctx.sessionSecret, loginName, input.ip ?? "unknown", now), policy: POLICIES.loginAccount };
  const wide: LimitTarget = { scope: "recover:account", keyHash: await accountKeyHash(ctx.sessionSecret, `recover:${loginName}`), policy: POLICIES.loginAccountWide };

  const ipGate = await reserveAttempt(db, now, ipTarget);
  if (!ipGate.allowed) return { ok: false, reason: "rate_limited", retryAfterSeconds: ipGate.retryAfterSeconds };
  const acctGate = await reserveAttempt(db, now, acct);
  if (!acctGate.allowed) {
    await refundReservation(db, ipTarget);
    return { ok: false, reason: "rate_limited", retryAfterSeconds: acctGate.retryAfterSeconds };
  }
  const wideGate = await reserveAttempt(db, now, wide);
  if (!wideGate.allowed) {
    await Promise.all([refundReservation(db, ipTarget), refundReservation(db, acct)]);
    return { ok: false, reason: "rate_limited", retryAfterSeconds: wideGate.retryAfterSeconds };
  }

  const [found] = await db
    .select({ id: users.id, disabledAt: users.disabledAt, phraseHash: recoveryPhrases.phraseHash })
    .from(users)
    .leftJoin(recoveryPhrases, eq(recoveryPhrases.userId, users.id))
    .where(eq(users.login, loginName))
    .limit(1);
  const normalized = normalizePhrase(input.recoveryPhrase);
  const usable = found !== undefined && found.phraseHash !== null && found.disabledAt === null && normalized !== null;
  const matches = usable ? await verifyPhrase(normalized, found.phraseHash as string, ctx.hasher) : await verifyDummyPassword(input.recoveryPhrase, ctx.hasher);
  if (!usable || !matches) {
    await recordSecurityEvent(db, "recovery_failed", found?.id ?? null, { reason: "bad_recovery" }); // reservations stay counted
    return { ok: false, reason: "invalid_recovery" };
  }

  // Successes are capped per account per 24 h (each one costs three Argon2 runs and four writes).
  const successGate = await consumeBudget(db, now, { scope: "recover:success", keyHash: await accountKeyHash(ctx.sessionSecret, `recover:success:${loginName}`), amount: 1, max: RECOVERY_SUCCESSES_PER_DAY, windowMs: DAY_MS });
  if (!successGate.allowed) return { ok: false, reason: "rate_limited", retryAfterSeconds: successGate.retryAfterSeconds };

  const fresh = generatePhrase();
  const [secretHash, phraseHash] = await Promise.all([hashPassword(input.newPassword, undefined, ctx.hasher), hashPhrase(fresh.join(" "), ctx.hasher)]);
  const hasPassword = (await db.select({ id: credentials.id }).from(credentials).where(and(eq(credentials.userId, found.id), eq(credentials.type, "password"))).limit(1)).length > 0;
  await db.batch([
    hasPassword
      ? db.update(credentials).set({ secretHash }).where(and(eq(credentials.userId, found.id), eq(credentials.type, "password")))
      : db.insert(credentials).values({ userId: found.id, type: "password", secretHash }),
    db.update(recoveryPhrases).set({ phraseHash, rotatedAt: now }).where(eq(recoveryPhrases.userId, found.id)),
  ]);
  await revokeAllSessions(db, found.id, now);
  await Promise.all([clearLimit(db, acct), refundReservation(db, wide)]); // the IP reservation stays counted
  await recordSecurityEvent(db, "account_recovered", found.id);
  return { ok: true, userId: found.id, recoveryPhrase: fresh };
}

