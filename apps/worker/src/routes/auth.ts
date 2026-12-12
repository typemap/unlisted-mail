import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  POLICIES,
  RECENT_AUTH_MS,
  TotpAlreadyEnabledError,
  accountKeyHash,
  beginTotpEnrollment,
  clearLimit,
  confirmTotpEnrollment,
  expiresAtOf,
  hasConfirmedTotp,
  login,
  reserveAttempt,
  recordSecurityEvent,
  regenerateRecoveryCodes,
  revokeSession,
  revokeSessionByToken,
  rotateSession,
} from "@pm/auth";
import { clearSessionCookie, readSessionCookie, setSessionCookie } from "../auth/cookie.js";
import { getAuth } from "../auth/context.js";
import { clientIp, parseJson, userAgentFamily } from "../auth/request.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { requireSession } from "../middleware/session.js";

const loginBody = z
  .object({
    login: z.string().min(1).max(254),
    password: z.string().min(1).max(1024),
    totp: z.string().regex(/^\d{6}$/).optional(),
    recoveryCode: z.string().min(1).max(64).optional(),
    deviceLabel: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[^\p{C}]+$/u)
      .optional(),
  })
  .strict()
  .refine((b) => b.totp === undefined || b.recoveryCode === undefined, { message: "Send either totp or recoveryCode" });

const confirmBody = z.object({ code: z.string().regex(/^\d{6}$/) }).strict();

/** Public routes: login only. Everything else here is behind requireSession. */
export const authRoutes = new Hono<AppEnv>();

authRoutes.post("/auth/login", async (c) => {
  const body = await parseJson(c, loginBody);
  const auth = await getAuth(c);
  const result = await login(auth, {
    login: body.login,
    password: body.password,
    totp: body.totp,
    recoveryCode: body.recoveryCode,
    ip: clientIp(c),
    deviceLabel: body.deviceLabel ?? userAgentFamily(c) ?? "Unknown device",
    userAgentFamily: userAgentFamily(c),
  });
  if (!result.ok) {
    if (result.reason === "rate_limited") {
      throw new ApiError(429, "rate_limited", "Too many attempts. Try again later.", { "Retry-After": String(result.retryAfterSeconds) });
    }
    if (result.reason === "second_factor_required") throw new ApiError(401, "second_factor_required", "Second factor required");
    throw new ApiError(401, "invalid_credentials", "Invalid credentials");
  }
  // A session cookie sent with a successful login is ended (no session fixation, no orphaned sessions).
  const prior = readSessionCookie(c);
  if (prior) await revokeSessionByToken(auth.db, prior, auth.now());
  setSessionCookie(c, result.token, result.absoluteExpiresAt);
  return c.json({ user: result.user });
});

authRoutes.post("/auth/logout", requireSession, async (c) => {
  const auth = await getAuth(c);
  const session = c.get("session");
  await revokeSession(auth.db, session.userId, session.id, auth.now());
  await recordSecurityEvent(auth.db, "logout", session.userId);
  clearSessionCookie(c);
  return c.body(null, 204);
});

authRoutes.get("/auth/session", requireSession, async (c) => {
  const auth = await getAuth(c);
  const session = c.get("session");
  const totpEnabled = await hasConfirmedTotp(auth.db, session.userId);
  return c.json({
    user: session.user,
    device: session.device,
    session: {
      id: session.id,
      createdAt: session.createdAt.toISOString(),
      expiresAt: expiresAtOf(session).toISOString(),
      recentAuth: isRecentAuth(c),
    },
    totpEnabled,
  });
});

function isRecentAuth(c: Context<AppEnv>): boolean {
  return c.get("clock")().getTime() - c.get("session").createdAt.getTime() <= RECENT_AUTH_MS;
}

function requireRecentAuth(c: Context<AppEnv>): void {
  if (!isRecentAuth(c)) throw new ApiError(403, "reauth_required", "Please sign in again to do this");
}

/** Privilege change (AU-07): the token is replaced and the old one dies immediately. */
async function rotateForPrivilegeChange(c: Context<AppEnv>): Promise<void> {
  const auth = await getAuth(c);
  const rotated = await rotateSession(auth.db, c.get("session"), auth.now(), 0);
  if (!rotated) throw new ApiError(409, "session_changed", "Session changed, retry");
  c.set("session", rotated.session);
  setSessionCookie(c, rotated.token, rotated.session.absoluteExpiresAt);
}

authRoutes.post("/auth/totp/setup", requireSession, async (c) => {
  requireRecentAuth(c);
  const auth = await getAuth(c);
  const { user } = c.get("session");
  try {
    return c.json(await beginTotpEnrollment(auth.db, auth.keyring, user));
  } catch (e) {
    if (e instanceof TotpAlreadyEnabledError) throw new ApiError(409, "totp_already_enabled", "Two-factor authentication is already enabled");
    throw e;
  }
});

authRoutes.post("/auth/totp/confirm", requireSession, async (c) => {
  const { code } = await parseJson(c, confirmBody);
  const auth = await getAuth(c);
  const { userId } = c.get("session");
  const now = auth.now();
  const target = { scope: "totp:confirm", keyHash: await accountKeyHash(auth.sessionSecret, `confirm:${userId}`), policy: POLICIES.secondFactor } as const;
  const gate = await reserveAttempt(auth.db, now, target); // reserved before verifying, so a parallel burst cannot exceed the limit
  if (!gate.allowed) {
    throw new ApiError(429, "rate_limited", "Too many attempts. Try again later.", { "Retry-After": String(gate.retryAfterSeconds) });
  }
  if (!(await confirmTotpEnrollment(auth.db, auth.keyring, userId, code, now))) {
    throw new ApiError(400, "invalid_code", "The code is not valid");
  }
  await clearLimit(auth.db, target);
  await rotateForPrivilegeChange(c);
  return c.json({ totpEnabled: true });
});

authRoutes.post("/auth/recovery-codes", requireSession, async (c) => {
  requireRecentAuth(c);
  const auth = await getAuth(c);
  const { userId } = c.get("session");
  if (!(await hasConfirmedTotp(auth.db, userId))) {
    throw new ApiError(409, "totp_not_enabled", "Enable two-factor authentication first");
  }
  const codes = await regenerateRecoveryCodes(auth.db, userId);
  await rotateForPrivilegeChange(c);
  return c.json({ recoveryCodes: codes });
});
