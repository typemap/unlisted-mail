// Login lockout probes (Neon dev DB, in-process Worker app): refund logic of the atomic rate limiter cannot be used to reset or dodge counters.
// Skipped loudly without dev secrets.
import "../integration/helpers/dev-env.js";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { createDb, schema } from "@pm/database";
import { POLICIES, accountIpKeyHash, accountKeyHash, base32Decode, createAdminUser, deleteLimitRows, ipKeyHash, reserveAttempt, totpCode } from "@pm/auth";
import { createApp } from "../../apps/worker/src/app.js";
import type { Env } from "../../apps/worker/src/env.js";

const DATABASE_URL = process.env["DATABASE_URL"];
const SESSION_SECRET = process.env["SESSION_SECRET"];
const CREDENTIAL_WRAP_KEY = process.env["CREDENTIAL_WRAP_KEY"];
const ready = Boolean(DATABASE_URL && SESSION_SECRET && CREDENTIAL_WRAP_KEY);
if (!ready) console.warn("[login-lockout-probes] SKIPPED: DATABASE_URL, SESSION_SECRET and CREDENTIAL_WRAP_KEY (.dev.vars) are required");

const RUN = randomBytes(3).toString("hex");
const ORIGIN = "http://localhost:5173";
const COOKIE = "__Host-pm_session";
const env: Env = {
  ...(DATABASE_URL ? { DATABASE_URL } : {}),
  ...(SESSION_SECRET ? { SESSION_SECRET } : {}),
  ...(CREDENTIAL_WRAP_KEY ? { CREDENTIAL_WRAP_KEY } : {}),
};
const app = createApp();
const hdr = (ip: string, extra: Record<string, string> = {}) => ({ "CF-Connecting-IP": ip, Origin: ORIGIN, "X-Requested-With": "private-mail", "Content-Type": "application/json", ...extra });
const login = (ip: string, name: string, password: string, extra: Record<string, unknown> = {}) =>
  app.request("/api/v1/auth/login", { method: "POST", headers: hdr(ip), body: JSON.stringify({ login: name, password, ...extra }) }, env);

describe.skipIf(!ready)("login lockout probes (Neon dev)", () => {
  const db = createDb(DATABASE_URL ?? "postgresql://unused");
  const { users, securityEvents, sessions, rateLimits } = schema;
  const userIds: string[] = [];
  const accountKeys: Uint8Array[] = [];
  const names: string[] = [];
  const ipKeys: Uint8Array[] = [];
  const secondKeys: Uint8Array[] = [];
  const password = `Pw-${RUN}-${randomBytes(6).toString("hex")}`;
  const ipOf = (n: number) => `2001:db8:5ea:${RUN.slice(0, 4)}::${n.toString(16)}`;

  const count = async (scope: "login:account" | "login:acctip" | "login:ip" | "login:2fa", keyHash: Uint8Array): Promise<number> => {
    const [row] = await db.select().from(rateLimits).where(and(eq(rateLimits.scope, scope), eq(rateLimits.keyHash, keyHash)));
    return row?.count ?? 0;
  };
  async function mk(label: string): Promise<{ name: string; id: string }> {
    const name = `${RUN}-re${label}@test.invalid`;
    const user = await createAdminUser(db, { login: name, password });
    userIds.push(user.id);
    accountKeys.push(await accountKeyHash(SESSION_SECRET as string, name));
    names.push(name);
    secondKeys.push(await accountKeyHash(SESSION_SECRET as string, `2fa:${user.id}`));
    return { name, id: user.id };
  }

  afterAll(async () => {
    for (let i = 1; i <= 8; i++) ipKeys.push(await ipKeyHash(SESSION_SECRET as string, ipOf(i), new Date()));
    await deleteLimitRows(db, "login:account", accountKeys);
    const pairKeys: Uint8Array[] = [];
    for (const n of names) for (let i = 1; i <= 8; i++) pairKeys.push(await accountIpKeyHash(SESSION_SECRET as string, n, ipOf(i), new Date()));
    await deleteLimitRows(db, "login:acctip", pairKeys);
    await deleteLimitRows(db, "login:ip", ipKeys);
    await deleteLimitRows(db, "login:2fa", secondKeys);
    await deleteLimitRows(db, "totp:confirm", await Promise.all(userIds.map((id) => accountKeyHash(SESSION_SECRET as string, `confirm:${id}`))));
    if (userIds.length > 0) {
      await db.delete(sessions).where(inArray(sessions.userId, userIds));
      await db.delete(securityEvents).where(inArray(securityEvents.userId, userIds));
      await db.delete(users).where(inArray(users.id, userIds));
    }
  });
  beforeAll(() => undefined);

  it("a locked (account, IP) pair answers 429 even for the CORRECT password and keeps its counter; the owner on another IP is NOT locked out", async () => {
    const { name } = await mk("lock");
    for (let i = 0; i < 5; i++) expect((await login(ipOf(1), name, `wrong-${i}-${RUN}`)).status).toBe(401);
    const acct = await accountKeyHash(SESSION_SECRET as string, name);
    const pair = await accountIpKeyHash(SESSION_SECRET as string, name, ipOf(1), new Date());
    expect(await count("login:acctip", pair)).toBe(5);
    expect(await count("login:account", acct)).toBe(5);
    // the attacker's pair: the right password is refused before any hashing and neither counter moves
    for (let i = 0; i < 3; i++) expect((await login(ipOf(1), name, password)).status).toBe(429);
    expect(await count("login:acctip", pair), "refused requests must not clear or reset the pair counter").toBe(5);
    expect(await count("login:account", acct), "refused requests must not burn the account-wide counter").toBe(5);
    expect(await count("login:ip", await ipKeyHash(SESSION_SECRET as string, ipOf(1), new Date())), "refusals refund the IP reservation").toBe(5);
    // the owner from another IP gets in
    expect((await login(ipOf(2), name, password)).status).toBe(200);
    expect(await count("login:account", acct), "a success keeps other IPs' failures in the account-wide counter").toBe(5);
    expect(await count("login:ip", await ipKeyHash(SESSION_SECRET as string, ipOf(2), new Date()))).toBe(0);
  }, 120_000);

  it("50 failures per hour account-wide (all IPs) make the account wait, with a fixed window, atomically", async () => {
    const { name } = await mk("wide");
    const acct = await accountKeyHash(SESSION_SECRET as string, name);
    const target = { scope: "login:account", keyHash: acct, policy: POLICIES.loginAccountWide } as const;
    const decisions = await Promise.all(Array.from({ length: 70 }, () => reserveAttempt(db, new Date(), target)));
    expect(decisions.filter((d) => d.allowed).length, "exactly 50 of 70 parallel reservations pass").toBe(50);
    expect(await count("login:account", acct)).toBe(50);
    // a brand-new IP with the right password is now refused: the account is waiting
    const r = await login(ipOf(3), name, password);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(15 * 60); // hour window, not the 15 min one
    expect(Number(r.headers.get("retry-after"))).toBeLessThanOrEqual(3600);
    expect(await count("login:account", acct)).toBe(50);
    expect(await count("login:ip", await ipKeyHash(SESSION_SECRET as string, ipOf(3), new Date())), "refusal refunds the IP reservation").toBe(0);
    expect(await count("login:acctip", await accountIpKeyHash(SESSION_SECRET as string, name, ipOf(3), new Date()))).toBe(0);
    // another account is unaffected
    const other = await mk("wideother");
    expect((await login(ipOf(3), other.name, password)).status).toBe(200);
  }, 120_000);

  it("with a confirmed TOTP: password-only requests are refunded (counters unchanged), and a locked account never reveals that the password is right", async () => {
    const { name, id } = await mk("totp");
    const res = await login(ipOf(5), name, password);
    expect(res.status).toBe(200);
    const cookie = (res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`)) ?? "").split(";")[0] ?? "";
    const send = (path: string, body?: unknown) => app.request(`/api/v1${path}`, { method: "POST", headers: hdr(ipOf(5), { Cookie: cookie }), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env);
    const setup = await send("/auth/totp/setup");
    const { secret } = (await setup.json()) as { secret: string };
    expect((await send("/auth/totp/confirm", { code: await totpCode(base32Decode(secret), Date.now()) })).status).toBe(200);

    const acct = await accountKeyHash(SESSION_SECRET as string, name);
    const second = await accountKeyHash(SESSION_SECRET as string, `2fa:${id}`);
    const ip = await ipKeyHash(SESSION_SECRET as string, ipOf(6), new Date());
    for (let i = 0; i < 8; i++) {
      const r = await login(ipOf(6), name, password);
      expect(r.status).toBe(401);
      expect(await r.json()).toMatchObject({ error: { code: "second_factor_required" } });
    }
    expect(await count("login:account", acct), "account counter after 8 password-correct requests without a code").toBe(0);
    expect(await count("login:ip", ip)).toBe(0);
    expect(await count("login:2fa", second)).toBe(0);

    // five wrong passwords lock the account: even the right password plus a right code is refused, with the generic 429
    for (let i = 0; i < 5; i++) expect((await login(ipOf(7), name, `wrong-${i}-${RUN}`)).status).toBe(401);
    const locked = await login(ipOf(7), name, password, { totp: await totpCode(base32Decode(secret), Date.now()) });
    expect(locked.status).toBe(429);
    expect(await count("login:2fa", second), "no second-factor attempt was reserved or counted while locked").toBe(0);
  }, 120_000);
});
