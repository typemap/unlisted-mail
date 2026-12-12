// Duplicate-send guard (API_MAIL.md): the client tags a draft with the keyword `$pm-idem-<uuid>`; the first submission
// of that key claims it for 10 minutes and a repeat is rejected. The claim is one atomic upsert on `rate_limits`
// (scope `send:idem`), so it holds across Worker isolates, unlike an in-memory map. Keys are HMACs: no raw key or
// mailbox id is stored.
import { and, eq, sql } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import { consumeBudget, hkdfSha256, hmacSha256, refundReservation, utf8, type LimitDecision } from "@pm/auth";

const { rateLimits } = schema;

export const IDEM_SCOPE = "send:idem";
export const IDEM_TTL_MS = 10 * 60_000;
export const IDEM_KEYWORD = /^\$pm-idem-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function findIdempotencyKeyword(keywords: unknown): string | null {
  if (typeof keywords !== "object" || keywords === null) return null;
  const found = Object.entries(keywords).filter(([k, v]) => v === true && IDEM_KEYWORD.test(k)).map(([k]) => k.toLowerCase());
  return found.length === 1 ? (found[0] as string) : null;
}

async function keyHash(sessionSecret: string, mailboxId: string, keyword: string): Promise<Uint8Array> {
  const key = await hkdfSha256(utf8(sessionSecret), "pm:send-idem:v1", 32);
  return hmacSha256(key, utf8(`${mailboxId}|${keyword}`));
}

export interface SendClaim {
  readonly keyHash: Uint8Array;
}

/** Returns a claim, or null when the same key was already claimed within the last 10 minutes (duplicate). */
export async function claimSend(db: Db, sessionSecret: string, mailboxId: string, keyword: string, now: Date): Promise<SendClaim | null> {
  const hash = await keyHash(sessionSecret, mailboxId, keyword);
  const nowTs = sql`${now.toISOString()}::timestamptz`;
  const rows = await db
    .insert(rateLimits)
    .values({ scope: IDEM_SCOPE, keyHash: hash, count: 1, windowStart: now, expiresAt: new Date(now.getTime() + IDEM_TTL_MS) })
    .onConflictDoUpdate({
      target: [rateLimits.scope, rateLimits.keyHash],
      set: { count: 1, windowStart: now, expiresAt: new Date(now.getTime() + IDEM_TTL_MS) },
      // Only an expired claim may be taken over; a live one means "duplicate".
      setWhere: sql`${rateLimits.expiresAt} <= ${nowTs}`,
    })
    .returning({ scope: rateLimits.scope });
  return rows.length > 0 ? { keyHash: hash } : null;
}

/** Frees a claim after a send that definitely did not happen, so the user can retry. */
export async function releaseSend(db: Db, claim: SendClaim): Promise<void> {
  await db
    .delete(rateLimits)
    .where(and(eq(rateLimits.scope, IDEM_SCOPE), eq(rateLimits.keyHash, claim.keyHash)))
    .catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------------------------
// Per-mailbox send budget: recipients per 24 h, one atomic upsert on `rate_limits` (scope `send:budget`).

export const SEND_BUDGET_WINDOW_MS = 24 * 60 * 60_000;
export const DEFAULT_DAILY_SEND_RECIPIENTS = 500;

async function budgetKey(sessionSecret: string, mailboxId: string): Promise<Uint8Array> {
  const key = await hkdfSha256(utf8(sessionSecret), "pm:send-budget:v1", 32);
  return hmacSha256(key, utf8(mailboxId));
}

/** Takes `recipients` from the mailbox's daily budget, or says how long until it renews. */
export async function takeSendBudget(db: Db, sessionSecret: string, mailboxId: string, recipients: number, max: number, now: Date): Promise<LimitDecision> {
  return consumeBudget(db, now, { scope: "send:budget", keyHash: await budgetKey(sessionSecret, mailboxId), amount: recipients, max, windowMs: SEND_BUDGET_WINDOW_MS });
}

/** Returns recipients of a submission that did not go out. Best effort: a failed refund only costs the user budget. */
export async function returnSendBudget(db: Db, sessionSecret: string, mailboxId: string, recipients: number): Promise<void> {
  await refundReservation(db, { scope: "send:budget", keyHash: await budgetKey(sessionSecret, mailboxId) }, recipients).catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------------------------
// Per-user send budget: recipients per 24 h over ALL mailboxes of the user (scope `send:user`), so creating
// more mailboxes does not multiply the allowance.

export const DEFAULT_DAILY_USER_RECIPIENTS = 1000;

async function userBudgetKey(sessionSecret: string, userId: string): Promise<Uint8Array> {
  const key = await hkdfSha256(utf8(sessionSecret), "pm:send-user-budget:v1", 32);
  return hmacSha256(key, utf8(userId));
}

export async function takeUserSendBudget(db: Db, sessionSecret: string, userId: string, recipients: number, max: number, now: Date): Promise<LimitDecision> {
  return consumeBudget(db, now, { scope: "send:user", keyHash: await userBudgetKey(sessionSecret, userId), amount: recipients, max, windowMs: SEND_BUDGET_WINDOW_MS });
}

// ---------------------------------------------------------------------------------------------------------------
// Permanent ceilings for self-registered users (role `user`): `USER_DAILY_RCPT` per user (200) and one global
// ceiling over all of them (`PUBLIC_DAILY_RCPT_GLOBAL`, 5000), both per 24 h. The per-user ceiling is applied by lowering the
// existing per-user and per-mailbox maximums; the global one is its own budget (scope `send:public`).

export const DEFAULT_USER_DAILY_RCPT = 200;
export const DEFAULT_PUBLIC_DAILY_RCPT_GLOBAL = 5000;

async function publicBudgetKey(sessionSecret: string): Promise<Uint8Array> {
  const key = await hkdfSha256(utf8(sessionSecret), "pm:send-public-budget:v1", 32);
  return hmacSha256(key, utf8("global"));
}

export async function takePublicSendBudget(db: Db, sessionSecret: string, recipients: number, max: number, now: Date): Promise<LimitDecision> {
  return consumeBudget(db, now, { scope: "send:public", keyHash: await publicBudgetKey(sessionSecret), amount: recipients, max, windowMs: SEND_BUDGET_WINDOW_MS });
}

export async function returnPublicSendBudget(db: Db, sessionSecret: string, recipients: number): Promise<void> {
  await refundReservation(db, { scope: "send:public", keyHash: await publicBudgetKey(sessionSecret) }, recipients).catch(() => undefined);
}

export async function returnUserSendBudget(db: Db, sessionSecret: string, userId: string, recipients: number): Promise<void> {
  await refundReservation(db, { scope: "send:user", keyHash: await userBudgetKey(sessionSecret, userId) }, recipients).catch(() => undefined);
}
