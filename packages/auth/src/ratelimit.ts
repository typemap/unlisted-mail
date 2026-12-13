// F-10 / AU-10 rate limiting on the `rate_limits` table. Rules enforced here:
//  - callers RESERVE an attempt (one atomic upsert) BEFORE any password hashing, never check-then-act;
//  - keys are HMACs (no raw IP or login is stored); the IP key rotates daily;
//  - the account limiter applies a progressive delay and never a permanent lockout;
//  - if the store errors, the request is denied (fail closed): RateLimitUnavailableError.
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import { randomBytes, toHex, utf8 } from "./encoding.js";
import { hkdfSha256, hmacSha256 } from "./kdf.js";

const { rateLimits } = schema;

export const WINDOW_MS = 15 * 60_000;

export type Policy =
  /** Free attempts up to `threshold`, then a delay that doubles with every further failure (sliding window). */
  | { readonly kind: "delay"; readonly threshold: number; readonly baseDelayMs: number; readonly maxDelayMs: number }
  /** At most `max` failures per fixed window; blocked until the window ends. */
  | { readonly kind: "cap"; readonly max: number; /** Window length; defaults to WINDOW_MS (15 min). */ readonly windowMs?: number };

export const POLICIES = {
  /** 5 failures per (account, IP) per 15 min, then 30 s, 60 s, 120 s ... capped at 10 min. No hard lockout. */
  loginAccount: { kind: "delay", threshold: 5, baseDelayMs: 30_000, maxDelayMs: 10 * 60_000 },
  /** Account-wide ceiling over ALL source IPs: 50 failures per hour (fixed window), then wait for the window to end. */
  loginAccountWide: { kind: "cap", max: 50, windowMs: 60 * 60_000 },
  /** 20 failures per IP hash per 15 min. */
  loginIp: { kind: "cap", max: 20 },
  /** 5 second-factor / recovery-code attempts per account per 15 min. */
  secondFactor: { kind: "cap", max: 5 },
} as const satisfies Record<string, Policy>;

export type Scope = "login:account" | "login:acctip" | "login:ip" | "login:2fa" | "totp:confirm" | "jmap:req" | "upload:req" | "admin:req" | "sync:req" | "send:budget" | "send:user" | "register:ip" | "register:global" | "register:pow" | "register:chal" | "register:uname" | "recover:acctip" | "recover:account" | "recover:ip" | "recover:success" | "send:public";

export class RateLimitUnavailableError extends Error {
  constructor() {
    super("Rate limit store unavailable");
    this.name = "RateLimitUnavailableError";
  }
}

export interface LimitTarget {
  readonly scope: Scope;
  readonly keyHash: Uint8Array;
  readonly policy: Policy;
}

export type LimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

const utcDay = (now: Date): string => now.toISOString().slice(0, 10);

/** Stable per-account key: HMAC(HKDF(SESSION_SECRET, account label), identifier). Identifier is lower-cased login or user id. */
export async function accountKeyHash(sessionSecret: string, identifier: string): Promise<Uint8Array> {
  const key = await hkdfSha256(utf8(sessionSecret), "pm:ratelimit:account:v1", 32);
  return hmacSha256(key, utf8(identifier));
}

/** Per-IP key under a secret that rotates every UTC day, so old counters cannot be linked after rotation. */
export async function ipKeyHash(sessionSecret: string, ip: string, now: Date): Promise<Uint8Array> {
  const key = await hkdfSha256(utf8(sessionSecret), `pm:ratelimit:ip:v1:${utcDay(now)}`, 32);
  return hmacSha256(key, utf8(ip));
}

/** Key of one (account, source IP) pair: HMAC under the daily-rotating IP secret, so no raw IP or login is stored. */
export async function accountIpKeyHash(sessionSecret: string, identifier: string, ip: string, now: Date): Promise<Uint8Array> {
  const key = await hkdfSha256(utf8(sessionSecret), `pm:ratelimit:acctip:v1:${utcDay(now)}`, 32);
  return hmacSha256(key, utf8(`${identifier}\u0000${ip}`));
}

interface Row {
  count: number;
  windowStart: Date;
  expiresAt: Date;
}

const retryAfter = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

/** Used only to compute `Retry-After` for a blocked attempt; the allow/deny decision itself is made inside the upsert. */
function decide(policy: Policy, row: Row, now: Date): LimitDecision {
  if (row.expiresAt.getTime() <= now.getTime()) return { allowed: true };
  if (policy.kind === "cap") {
    if (row.count < policy.max) return { allowed: true };
    return { allowed: false, retryAfterSeconds: retryAfter(row.expiresAt.getTime() - now.getTime()) };
  }
  if (row.count < policy.threshold) return { allowed: true };
  const delay = Math.min(policy.baseDelayMs * 2 ** Math.min(row.count - policy.threshold, 20), policy.maxDelayMs);
  const retryAt = row.windowStart.getTime() + delay; // windowStart is the LAST counted attempt for delay policies
  if (retryAt <= now.getTime()) return { allowed: true };
  return { allowed: false, retryAfterSeconds: retryAfter(retryAt - now.getTime()) };
}

const newTicket = (): string => toHex(randomBytes(12));

type ReservedRow = Row & { ticket: string | null };

const RETURNING = { ticket: rateLimits.ticket, count: rateLimits.count, windowStart: rateLimits.windowStart, expiresAt: rateLimits.expiresAt } as const;

/**
 * Reserve BEFORE hashing, so parallel requests cannot all pass a check and then hash. One atomic upsert per target decides and counts in the same statement (Neon-http has no
 * interactive transaction; a single statement is atomic): the counter only advances when the attempt is allowed, and the
 * returned `ticket` says whether THIS statement advanced it. A parallel burst therefore gets exactly the free attempts the
 * policy grants, however many requests are in flight. Callers refund (`refundReservation`) when the attempt turns out not to
 * count, or clear the counter on success. Throws RateLimitUnavailableError on any store failure (fail closed).
 */
export async function reserveAttempt(db: Db, now: Date, target: LimitTarget): Promise<LimitDecision> {
  const { policy } = target;
  const ticket = newTicket();
  const nowTs = sql`${now.toISOString()}::timestamptz`;
  const windowEnd = new Date(now.getTime() + (policy.kind === "cap" ? (policy.windowMs ?? WINDOW_MS) : WINDOW_MS));
  const endTs = sql`${windowEnd.toISOString()}::timestamptz`;
  const expired = sql`${rateLimits.expiresAt} <= ${nowTs}`;
  const allowedNow =
    policy.kind === "cap"
      ? sql`${rateLimits.count} < ${policy.max}::int`
      : sql`(${rateLimits.count} < ${policy.threshold}::int OR ${rateLimits.windowStart} + (LEAST(${policy.baseDelayMs}::double precision * power(2, LEAST(${rateLimits.count} - ${policy.threshold}::int, 20)), ${policy.maxDelayMs}::double precision) * interval '1 millisecond') <= ${nowTs})`;
  const advance = sql`(${expired} OR ${allowedNow})`;
  const sliding = policy.kind === "delay";
  let row: ReservedRow | undefined;
  try {
    const rows = await db
      .insert(rateLimits)
      .values({ scope: target.scope, keyHash: target.keyHash as Uint8Array, count: 1, windowStart: now, expiresAt: windowEnd, ticket })
      .onConflictDoUpdate({
        target: [rateLimits.scope, rateLimits.keyHash],
        set: {
          count: sql`CASE WHEN ${expired} THEN 1 WHEN ${allowedNow} THEN ${rateLimits.count} + 1 ELSE ${rateLimits.count} END`,
          // Delay policies slide (the window restarts at every counted attempt); cap policies keep a fixed window.
          windowStart: sliding
            ? sql`CASE WHEN ${advance} THEN ${nowTs} ELSE ${rateLimits.windowStart} END`
            : sql`CASE WHEN ${expired} THEN ${nowTs} ELSE ${rateLimits.windowStart} END`,
          expiresAt: sliding
            ? sql`CASE WHEN ${advance} THEN ${endTs} ELSE ${rateLimits.expiresAt} END`
            : sql`CASE WHEN ${expired} THEN ${endTs} ELSE ${rateLimits.expiresAt} END`,
          ticket: sql`CASE WHEN ${advance} THEN ${ticket} ELSE ${rateLimits.ticket} END`,
        },
      })
      .returning(RETURNING);
    row = rows[0];
  } catch {
    throw new RateLimitUnavailableError();
  }
  if (!row) throw new RateLimitUnavailableError();
  if (row.ticket === ticket) return { allowed: true };
  const d = decide(policy, row, now);
  return { allowed: false, retryAfterSeconds: d.allowed ? 1 : d.retryAfterSeconds };
}

/** Gives back reserved units (an attempt that does not count after all). Never goes below zero. */
export async function refundReservation(db: Db, target: Pick<LimitTarget, "scope" | "keyHash">, amount = 1): Promise<void> {
  try {
    await db
      .update(rateLimits)
      .set({ count: sql`GREATEST(${rateLimits.count} - ${amount}::int, 0)` })
      .where(and(eq(rateLimits.scope, target.scope), eq(rateLimits.keyHash, target.keyHash as Uint8Array)));
  } catch {
    throw new RateLimitUnavailableError();
  }
}

export interface BudgetTarget {
  readonly scope: Scope;
  readonly keyHash: Uint8Array;
  /** Units used by this request (requests, recipients ...). */
  readonly amount: number;
  /** Units allowed per fixed window. */
  readonly max: number;
  readonly windowMs: number;
}

/**
 * Atomic fixed-window budget: adds `amount` only if the total stays within `max` (one upsert, no read-then-write).
 * Used for per-session request limits and the per-mailbox send budget. Throws RateLimitUnavailableError if the store fails.
 */
export async function consumeBudget(db: Db, now: Date, target: BudgetTarget): Promise<LimitDecision> {
  if (target.amount > target.max) return { allowed: false, retryAfterSeconds: retryAfter(target.windowMs) };
  const ticket = newTicket();
  const nowTs = sql`${now.toISOString()}::timestamptz`;
  const windowEnd = new Date(now.getTime() + target.windowMs);
  const expired = sql`${rateLimits.expiresAt} <= ${nowTs}`;
  const fits = sql`${rateLimits.count} + ${target.amount}::int <= ${target.max}::int`;
  let row: ReservedRow | undefined;
  try {
    const rows = await db
      .insert(rateLimits)
      .values({ scope: target.scope, keyHash: target.keyHash as Uint8Array, count: target.amount, windowStart: now, expiresAt: windowEnd, ticket })
      .onConflictDoUpdate({
        target: [rateLimits.scope, rateLimits.keyHash],
        set: {
          count: sql`CASE WHEN ${expired} THEN ${target.amount}::int WHEN ${fits} THEN ${rateLimits.count} + ${target.amount}::int ELSE ${rateLimits.count} END`,
          windowStart: sql`CASE WHEN ${expired} THEN ${nowTs} ELSE ${rateLimits.windowStart} END`,
          expiresAt: sql`CASE WHEN ${expired} THEN ${windowEnd.toISOString()}::timestamptz ELSE ${rateLimits.expiresAt} END`,
          ticket: sql`CASE WHEN ${expired} OR ${fits} THEN ${ticket} ELSE ${rateLimits.ticket} END`,
        },
      })
      .returning(RETURNING);
    row = rows[0];
  } catch {
    throw new RateLimitUnavailableError();
  }
  if (!row) throw new RateLimitUnavailableError();
  if (row.ticket === ticket) return { allowed: true };
  return { allowed: false, retryAfterSeconds: retryAfter(row.expiresAt.getTime() - now.getTime()) };
}

export async function clearLimit(db: Db, target: Pick<LimitTarget, "scope" | "keyHash">): Promise<void> {
  try {
    await db.delete(rateLimits).where(and(eq(rateLimits.scope, target.scope), eq(rateLimits.keyHash, target.keyHash as Uint8Array)));
  } catch {
    throw new RateLimitUnavailableError();
  }
}

/** TTL purge. Deletes only rows whose window ended. */
export async function purgeExpiredRateLimits(db: Db, now: Date): Promise<void> {
  await db.delete(rateLimits).where(lt(rateLimits.expiresAt, now));
}

/** Test/cleanup helper: removes counters for the given keys. */
export async function deleteLimitRows(db: Db, scope: Scope, keyHashes: readonly Uint8Array[]): Promise<void> {
  if (keyHashes.length === 0) return;
  await db.delete(rateLimits).where(and(eq(rateLimits.scope, scope), inArray(rateLimits.keyHash, keyHashes as Uint8Array[])));
}
