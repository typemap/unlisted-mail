// Public self-registration and recovery-phrase recovery (API_MAIL.md "Registration"). All routes here are public
// (the allowlist test knows them); POSTs need the same CSRF headers as login. Cheap validation runs before any database work.
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  POW_ALGORITHM,
  PasswordPolicyError,
  USERNAME_MAX,
  USERNAME_MIN,
  USERNAME_PATTERN_SOURCE,
  assertPublicPasswordPolicy,
  adaptivePowBits,
  getRegistrationGlobalUsage,
  REGISTRATIONS_PER_DAY,
  checkUsername,
  clampPowBits,
  consumeChallenge,
  createDevice,
  createSession,
  issueChallenge,
  recoverAccount,
  revokeSessionByToken,
  takeIpBudget,
  verifyChallenge,
  MIN_PASSWORD_LENGTH,
} from "@pm/auth";
import { RegistrationError, checkAvailability, registerAccount } from "@pm/mail";
import { clearSessionCookie, readSessionCookie, setSessionCookie } from "../auth/cookie.js";
import { getAuth } from "../auth/context.js";
import { clientIp, parseJson, userAgentFamily } from "../auth/request.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { getMail, registrationDomain, registrationDomains } from "../mail/context.js";

const registerBody = z
  .object({
    username: z.string().min(1).max(64),
    password: z.string().min(1).max(1024),
    acceptTerms: z.boolean(),
    domain: z.string().min(1).max(253).optional(),
    challenge: z.string().min(1).max(512),
    counter: z.string().min(1).max(15),
  })
  .strict();

const recoverBody = z
  .object({
    login: z.string().min(1).max(254),
    recoveryPhrase: z.string().min(1).max(400),
    newPassword: z.string().min(1).max(1024),
  })
  .strict();

export const registerRoutes = new Hono<AppEnv>();

const isOpen = (c: Context<AppEnv>): boolean => c.env.REGISTRATION_OPEN?.trim().toLowerCase() !== "false";

function requireOpen(c: Context<AppEnv>): void {
  if (!isOpen(c)) throw new ApiError(403, "registration_closed", "Registration is closed");
}

/** These endpoints never share one "unknown IP" bucket. A missing or invalid CF-Connecting-IP is a deployment fault. */
function requireIp(c: Context<AppEnv>, endpoint: string): string {
  const ip = clientIp(c);
  if (ip === null) {
    console.error(`[register] client IP unavailable on ${endpoint}: CF-Connecting-IP missing or invalid (check the site Worker forwards it)`);
    throw new ApiError(503, "ip_unavailable", "The request cannot be processed right now");
  }
  return ip;
}

/** Password policy for public flows: minimum length plus the common-password list. */
function assertPublicPassword(password: string): void {
  try {
    assertPublicPasswordPolicy(password);
  } catch (e) {
    if (e instanceof PasswordPolicyError) throw new ApiError(400, "weak_password", e.message);
    throw e;
  }
}

function rateLimited(retryAfterSeconds: number): ApiError {
  return new ApiError(429, "rate_limited", "Too many attempts. Try again later.", { "Retry-After": String(retryAfterSeconds) });
}

registerRoutes.get("/auth/register/config", (c) =>
  c.json({
    open: isOpen(c),
    domain: registrationDomain(c.env),
    domains: registrationDomains(c.env),
    username: { min: USERNAME_MIN, max: USERNAME_MAX, pattern: USERNAME_PATTERN_SOURCE },
    password: { minLength: MIN_PASSWORD_LENGTH },
    pow: { algorithm: POW_ALGORITHM },
  }),
);

registerRoutes.get("/auth/register/username", async (c) => {
  const raw = c.req.query("u") ?? "";
  const checked = raw.length <= 64 ? checkUsername(raw) : ({ ok: false, reason: "invalid" } as const);
  const requested = c.req.query("d");
  const domain = requested === undefined ? registrationDomain(c.env) : requested.trim().toLowerCase();
  if (!registrationDomains(c.env).includes(domain)) return c.json({ available: false, reason: "invalid" });
  if (!checked.ok && checked.reason === "invalid") return c.json({ available: false, reason: "invalid" });
  const auth = await getAuth(c);
  const gate = await takeIpBudget(auth, "register:uname", clientIp(c), 30, 60_000);
  if (!gate.allowed) throw rateLimited(gate.retryAfterSeconds);
  if (!checked.ok) return c.json({ available: false, reason: "reserved" });
  const result = await checkAvailability(auth.db, domain, checked.username);
  return c.json(result.available ? { available: true } : { available: false, reason: result.reason });
});

registerRoutes.post("/auth/register/challenge", async (c) => {
  requireOpen(c);
  const ip = requireIp(c, "/auth/register/challenge");
  const auth = await getAuth(c);
  const gate = await takeIpBudget(auth, "register:chal", ip, 10, 60_000);
  if (!gate.allowed) throw rateLimited(gate.retryAfterSeconds);
  const used = await getRegistrationGlobalUsage(auth);
  const bits = adaptivePowBits(clampPowBits(c.env.REGISTER_POW_BITS), used, REGISTRATIONS_PER_DAY);
  return c.json(await issueChallenge(auth.sessionSecret, ip, auth.now(), bits));
});

registerRoutes.post("/auth/register", async (c) => {
  requireOpen(c);
  const body = await parseJson(c, registerBody);
  const checked = checkUsername(body.username);
  if (!checked.ok) {
    if (checked.reason === "reserved") throw new ApiError(409, "username_reserved", "That username is not available");
    throw new ApiError(400, "invalid_username", "The username is not valid");
  }
  const domain = body.domain === undefined ? registrationDomain(c.env) : body.domain.trim().toLowerCase();
  if (!registrationDomains(c.env).includes(domain)) throw new ApiError(400, "invalid_domain", "That domain is not available for registration");
  if (body.acceptTerms !== true) throw new ApiError(400, "terms_required", "The terms must be accepted");
  assertPublicPassword(body.password);

  const ip = requireIp(c, "/auth/register");
  const auth = await getAuth(c);
  const verdict = await verifyChallenge(auth.sessionSecret, ip, body.challenge, body.counter, auth.now());
  if (!verdict.ok) {
    throw new ApiError(400, verdict.reason, verdict.reason === "pow_expired" ? "The challenge expired" : "The proof of work is not valid");
  }
  if (!(await consumeChallenge(auth.db, body.challenge, verdict.expiresAt, auth.now()))) {
    throw new ApiError(400, "pow_reused", "The challenge was already used");
  }

  const mail = await getMail(c);
  let account;
  try {
    account = await registerAccount(mail, { username: checked.username, password: body.password, ip, domain });
  } catch (e) {
    if (e instanceof RegistrationError) {
      switch (e.code) {
        case "username_taken":
          throw new ApiError(409, "username_taken", e.message);
        case "username_reserved":
          throw new ApiError(409, "username_reserved", e.message);
        case "rate_limited":
          throw rateLimited(e.retryAfterSeconds ?? 60);
        case "invalid_domain":
          throw new ApiError(400, "invalid_domain", e.message);
        case "registration_unavailable":
          throw new ApiError(503, "registration_unavailable", e.message);
        case "upstream_unavailable":
          throw new ApiError(502, "upstream_unavailable", e.message);
      }
    }
    throw e;
  }

  const prior = readSessionCookie(c);
  if (prior) await revokeSessionByToken(auth.db, prior, auth.now());
  const now = auth.now();
  const deviceId = await createDevice(auth.db, { userId: account.user.id, label: userAgentFamily(c) ?? "Unknown device", userAgentFamily: userAgentFamily(c), now });
  const session = await createSession(auth.db, { userId: account.user.id, deviceId, now });
  setSessionCookie(c, session.token, session.absoluteExpiresAt);
  return c.json({ user: account.user, mailbox: account.mailbox, recoveryPhrase: account.recoveryPhrase }, 201);
});

registerRoutes.post("/auth/recover", async (c) => {
  const body = await parseJson(c, recoverBody);
  assertPublicPassword(body.newPassword);
  const ip = requireIp(c, "/auth/recover");
  const auth = await getAuth(c);
  const result = await recoverAccount(auth, { login: body.login, recoveryPhrase: body.recoveryPhrase, newPassword: body.newPassword, ip });
  if (!result.ok) {
    if (result.reason === "rate_limited") throw rateLimited(result.retryAfterSeconds);
    throw new ApiError(401, "invalid_recovery", "The address or recovery phrase is not correct");
  }
  clearSessionCookie(c); // every session of the account (including this browser's) was revoked
  return c.json({ recoveryPhrase: result.recoveryPhrase });
});
