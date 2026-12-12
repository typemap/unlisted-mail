// Login orchestration (AU-03, AU-10, F-10). Order of work, which matters:
//   1. rate-limit RESERVATION (one atomic upsert per limiter, BEFORE any hashing); store failure => fail closed
//   2. password verification; unknown / disabled / password-less accounts verify a dummy hash (equal work)
//   3. second factor if the account has a confirmed TOTP (code or recovery code)
//   4. counters (a success refunds / clears its reservation), security event, device + session
// Every credential failure returns the same `invalid_credentials`. The only distinct outcome is
// `second_factor_required`, which is returned only after the password was verified correct.
import { and, eq, isNotNull } from "drizzle-orm";
import { schema } from "@pm/database";
import type { AuthContext } from "./context.js";
import { recordSecurityEvent } from "./events.js";
import { needsRehash, verifyDummyPassword, verifyPassword, hashPassword } from "./password.js";
import {
  POLICIES,
  accountIpKeyHash,
  accountKeyHash,
  clearLimit,
  ipKeyHash,
  purgeExpiredRateLimits,
  refundReservation,
  reserveAttempt,
  type LimitTarget,
} from "./ratelimit.js";
import { consumeRecoveryCode, verifyLoginTotp } from "./second-factor.js";
import { createDevice, createSession, purgeDeadSessions, type SessionUser } from "./sessions.js";
import { normalizeLogin } from "./users.js";

const { users, credentials } = schema;

export interface LoginInput {
  login: string;
  password: string;
  totp?: string | undefined;
  recoveryCode?: string | undefined;
  /** Client IP as seen by the platform (CF-Connecting-IP). Only ever HMAC'd; null when unknown (shared bucket). */
  ip: string | null;
  deviceLabel: string;
  userAgentFamily: string | null;
}

export type LoginResult =
  | { ok: true; token: string; user: SessionUser; absoluteExpiresAt: Date }
  | { ok: false; reason: "invalid_credentials" | "second_factor_required" }
  | { ok: false; reason: "rate_limited"; retryAfterSeconds: number };

export async function login(ctx: AuthContext, input: LoginInput): Promise<LoginResult> {
  const { db } = ctx;
  const now = ctx.now();
  const loginName = normalizeLogin(input.login);

  // The delay policy is counted per (account, IP), so an attacker's failures cannot lock the real owner out from
  // another IP; `wide` is a high account-wide ceiling (50 failures/hour over all IPs) against distributed guessing.
  const acct: LimitTarget = { scope: "login:acctip", keyHash: await accountIpKeyHash(ctx.sessionSecret, loginName, input.ip ?? "unknown", now), policy: POLICIES.loginAccount };
  const wide: LimitTarget = { scope: "login:account", keyHash: await accountKeyHash(ctx.sessionSecret, loginName), policy: POLICIES.loginAccountWide };
  const ip: LimitTarget = { scope: "login:ip", keyHash: await ipKeyHash(ctx.sessionSecret, input.ip ?? "unknown", now), policy: POLICIES.loginIp };

  // 1. Reserve first (atomic, so parallel guesses cannot all pass). The IP cap goes first: a denied IP reserves nothing else.
  // Throws RateLimitUnavailableError (deny) if the store is down.
  const ipGate = await reserveAttempt(db, now, ip);
  if (!ipGate.allowed) return { ok: false, reason: "rate_limited", retryAfterSeconds: ipGate.retryAfterSeconds };
  const acctGate = await reserveAttempt(db, now, acct);
  if (!acctGate.allowed) {
    await refundReservation(db, ip);
    return { ok: false, reason: "rate_limited", retryAfterSeconds: acctGate.retryAfterSeconds };
  }
  // A pair-locked attempt never reaches the account-wide counter, so refused requests cannot burn the shared budget.
  const wideGate = await reserveAttempt(db, now, wide);
  if (!wideGate.allowed) {
    await Promise.all([refundReservation(db, ip), refundReservation(db, acct)]);
    return { ok: false, reason: "rate_limited", retryAfterSeconds: wideGate.retryAfterSeconds };
  }
  /** The attempt was not a failed guess (or never ran): give the reservations back. */
  const refundAll = (): Promise<void[]> => Promise.all([refundReservation(db, ip), refundReservation(db, acct), refundReservation(db, wide)]);

  // A reserved attempt is a counted failure unless it succeeds, so failing needs no extra write besides the audit event.
  const fail = async (userId: string | null, reason: string): Promise<LoginResult> => {
    await recordSecurityEvent(db, "login_failure", userId, { reason });
    return { ok: false, reason: "invalid_credentials" };
  };

  // 2. Password (or dummy).
  const [found] = await db
    .select({ user: users, hash: credentials.secretHash, credentialId: credentials.id })
    .from(users)
    .leftJoin(credentials, and(eq(credentials.userId, users.id), eq(credentials.type, "password")))
    .where(eq(users.login, loginName))
    .limit(1);
  const usable = found !== undefined && found.hash !== null && found.user.disabledAt === null;
  const passwordOk = usable ? await verifyPassword(input.password, found.hash as string, ctx.hasher) : await verifyDummyPassword(input.password, ctx.hasher);
  if (!usable || !passwordOk) return fail(found?.user.id ?? null, "bad_credentials");

  // 3. Second factor.
  const [totp] = await db
    .select({ id: credentials.id })
    .from(credentials)
    .where(and(eq(credentials.userId, found.user.id), eq(credentials.type, "totp"), isNotNull(credentials.lastUsedAt)))
    .limit(1);
  const second: LimitTarget = { scope: "login:2fa", keyHash: await accountKeyHash(ctx.sessionSecret, `2fa:${found.user.id}`), policy: POLICIES.secondFactor };
  if (totp) {
    if (input.totp === undefined && input.recoveryCode === undefined) {
      await refundAll(); // the password was right and no second factor was tried: not a failed guess
      return { ok: false, reason: "second_factor_required" };
    }
    const gate2 = await reserveAttempt(db, now, second);
    if (!gate2.allowed) {
      await refundAll();
      return { ok: false, reason: "rate_limited", retryAfterSeconds: gate2.retryAfterSeconds };
    }
    const ok =
      input.totp !== undefined
        ? await verifyLoginTotp(db, ctx.keyring, found.user.id, input.totp, now)
        : await consumeRecoveryCode(db, found.user.id, input.recoveryCode ?? "", now);
    if (!ok) return fail(found.user.id, "bad_second_factor"); // account, IP and second-factor reservations stay counted
  }

  // 4. Success.
  // The pair counter is cleared; the account-wide counter only gets this attempt back (it keeps other IPs' failures).
  await Promise.all([clearLimit(db, acct), clearLimit(db, second), refundReservation(db, ip), refundReservation(db, wide)]);
  if (needsRehash(found.hash as string)) {
    const secretHash = await hashPassword(input.password, undefined, ctx.hasher);
    await db
      .update(credentials)
      .set({ secretHash })
      .where(and(eq(credentials.id, found.credentialId as string), eq(credentials.secretHash, found.hash as string)));
  }
  const deviceId = await createDevice(db, { userId: found.user.id, label: input.deviceLabel, userAgentFamily: input.userAgentFamily, now });
  const session = await createSession(db, { userId: found.user.id, deviceId, now });
  await recordSecurityEvent(db, "login_success", found.user.id, { second_factor: totp ? (input.totp !== undefined ? "totp" : "recovery_code") : "none" });

  // Housekeeping on the real clock (never the injected one): TTL counters and long-dead sessions.
  const real = new Date();
  await Promise.all([purgeExpiredRateLimits(db, real), purgeDeadSessions(db, real)]);

  return {
    ok: true,
    token: session.token,
    user: { id: found.user.id, login: found.user.login, role: found.user.role },
    absoluteExpiresAt: session.absoluteExpiresAt,
  };
}
