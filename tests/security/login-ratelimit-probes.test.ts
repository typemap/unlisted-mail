// Login rate-limit probes (Neon dev DB, in-process Worker app): parallel bursts must not get more attempts than the policy
// allows, for passwords, second-factor codes and the atomic limiter primitives. Skipped loudly without dev secrets.
import "../integration/helpers/dev-env.js";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { createDb, schema } from "@pm/database";
import {
  POLICIES,
  accountKeyHash,
  base32Decode,
  consumeBudget,
  createAdminUser,
  deleteLimitRows,
  ipKeyHash,
  refundReservation,
  reserveAttempt,
  totpCode,
  type Policy,
} from "@pm/auth";
import { createApp } from "../../apps/worker/src/app.js";
import type { Env } from "../../apps/worker/src/env.js";

const DATABASE_URL = process.env["DATABASE_URL"];
const SESSION_SECRET = process.env["SESSION_SECRET"];
const CREDENTIAL_WRAP_KEY = process.env["CREDENTIAL_WRAP_KEY"];
const ready = Boolean(DATABASE_URL && SESSION_SECRET && CREDENTIAL_WRAP_KEY);
if (!ready) console.warn("[login-ratelimit-probes] SKIPPED: DATABASE_URL, SESSION_SECRET and CREDENTIAL_WRAP_KEY (.dev.vars) are required");

const RUN = randomBytes(3).toString("hex");
const ORIGIN = "http://localhost:5173";
const COOKIE = "__Host-pm_session";
const env: Env = {
  ...(DATABASE_URL ? { DATABASE_URL } : {}),
  ...(SESSION_SECRET ? { SESSION_SECRET } : {}),
  ...(CREDENTIAL_WRAP_KEY ? { CREDENTIAL_WRAP_KEY } : {}),
};
const app = createApp();

const hdr = (ip: string, extra: Record<string, string> = {}) => ({
  "CF-Connecting-IP": ip,
  Origin: ORIGIN,
  "X-Requested-With": "private-mail",
  "Content-Type": "application/json",
  ...extra,
});
const login = (ip: string, name: string, password: string, extra: Record<string, string> = {}) =>
  app.request("/api/v1/auth/login", { method: "POST", headers: hdr(ip, extra), body: JSON.stringify({ login: name, password }) }, env);

describe.skipIf(!ready)("login rate-limit probes (Neon dev)", () => {
  const db = createDb(DATABASE_URL ?? "postgresql://unused");
  const { users, securityEvents, sessions } = schema;
  const userIds: string[] = [];
  const name = `${RUN}-s01auth@test.invalid`;
  const password = `Pw-${RUN}-${randomBytes(6).toString("hex")}`;
  const burstName = `${RUN}-s01burst@test.invalid`; // separate user: the burst leaves its account in a delay window
  const burstIp = `2001:db8:5e2:${RUN.slice(0, 4)}::1`;
  const limitKeys: { account: Uint8Array[]; ip: Uint8Array[] } = { account: [], ip: [] };

  beforeAll(async () => {
    userIds.push((await createAdminUser(db, { login: name, password })).id);
    userIds.push((await createAdminUser(db, { login: burstName, password })).id);
  }, 60_000);

  afterAll(async () => {
    limitKeys.account.push(await accountKeyHash(SESSION_SECRET as string, name), await accountKeyHash(SESSION_SECRET as string, burstName));
    limitKeys.ip.push(await ipKeyHash(SESSION_SECRET as string, burstIp, new Date()));
    await deleteLimitRows(db, "login:account", limitKeys.account);
    await deleteLimitRows(db, "login:ip", limitKeys.ip);
    if (userIds.length > 0) {
      await db.delete(securityEvents).where(inArray(securityEvents.userId, userIds));
      await db.delete(users).where(inArray(users.id, userIds));
    }
  });

  // Regression: a limiter that reads the counter BEFORE hashing and writes it AFTER lets a burst of parallel
  // attempts all pass the check before the first failure is recorded. The policy says 5 free failures.
  it("a parallel burst of wrong passwords is limited to the policy (5 free attempts)", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => login(burstIp, burstName, `wrong-${randomBytes(4).toString("hex")}-pw`)));
    const evaluated = results.filter((r) => r.status === 401).length;
    expect(evaluated, `${evaluated} of 30 parallel guesses were evaluated`).toBeLessThanOrEqual(6);
  }, 120_000);

  // Atomic primitives: the decision is made inside ONE upsert, so a parallel burst gets exactly the free attempts.
  describe("atomic reservation", () => {
    const primKeys: Uint8Array[] = [];
    const key = async (label: string) => {
      const k = await accountKeyHash(SESSION_SECRET as string, `h2-${RUN}-${label}`);
      primKeys.push(k);
      return k;
    };
    afterAll(async () => {
      await deleteLimitRows(db, "login:ip", primKeys);
    });
    const burst = async (policy: Policy, n: number, keyHash: Uint8Array) =>
      (await Promise.all(Array.from({ length: n }, () => reserveAttempt(db, new Date(), { scope: "login:ip", keyHash, policy })))).filter((d) => d.allowed).length;

    it("a cap policy lets exactly `max` of 40 parallel attempts through", async () => {
      expect(await burst(POLICIES.secondFactor, 40, await key("cap"))).toBe(5);
      expect(await burst(POLICIES.loginIp, 60, await key("cap20"))).toBe(20);
    }, 60_000);

    it("a delay policy lets exactly `threshold` of 40 parallel attempts through, and blocked ones do not escalate the delay", async () => {
      const keyHash = await key("delay");
      expect(await burst(POLICIES.loginAccount, 40, keyHash)).toBe(5);
      const [row] = await db.select().from(schema.rateLimits).where(and(eq(schema.rateLimits.scope, "login:ip"), eq(schema.rateLimits.keyHash, keyHash)));
      expect(row?.count, "only counted attempts advance the counter").toBe(5);
      const next = await reserveAttempt(db, new Date(), { scope: "login:ip", keyHash, policy: POLICIES.loginAccount });
      expect(next.allowed).toBe(false);
      if (!next.allowed) expect(next.retryAfterSeconds).toBeLessThanOrEqual(30);
    }, 60_000);

    it("refund gives an attempt back; the window expires; the budget counter is atomic too", async () => {
      const keyHash = await key("refund");
      const t = { scope: "login:ip", keyHash, policy: POLICIES.secondFactor } as const;
      const now = new Date();
      for (let i = 0; i < 5; i++) expect((await reserveAttempt(db, now, t)).allowed).toBe(true);
      expect((await reserveAttempt(db, now, t)).allowed).toBe(false);
      await refundReservation(db, t);
      expect((await reserveAttempt(db, now, t)).allowed).toBe(true);
      expect((await reserveAttempt(db, now, t)).allowed).toBe(false);
      expect((await reserveAttempt(db, new Date(now.getTime() + 16 * 60_000), t)).allowed, "window over").toBe(true);

      const budget = { scope: "login:ip", keyHash: await key("budget"), amount: 3, max: 10, windowMs: 60_000 } as const;
      const results = await Promise.all(Array.from({ length: 12 }, () => consumeBudget(db, new Date(), budget)));
      expect(results.filter((r) => r.allowed).length, "10 / 3 = 3 whole requests").toBe(3);
      expect((await consumeBudget(db, new Date(), { ...budget, amount: 11 })).allowed).toBe(false);
    }, 60_000);
  });

  it("a parallel burst of wrong second-factor codes is limited (password right, login and totp/confirm routes)", async () => {
    const tname = `${RUN}-s01totp@test.invalid`;
    const tuser = await createAdminUser(db, { login: tname, password });
    userIds.push(tuser.id);
    limitKeys.account.push(await accountKeyHash(SESSION_SECRET as string, tname));
    const ip = `2001:db8:5e6:${RUN.slice(0, 4)}::1`;
    limitKeys.ip.push(await ipKeyHash(SESSION_SECRET as string, ip, new Date()));
    const res = await login(ip, tname, password);
    expect(res.status).toBe(200);
    let cookie = (res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`)) ?? "").split(";")[0] ?? "";
    const send = (path: string, body: unknown, from: string, ck: string) =>
      app.request(`/api/v1${path}`, { method: "POST", headers: hdr(from, { Cookie: ck }), body: JSON.stringify(body) }, env);

    // totp/confirm: 12 parallel wrong codes -> exactly 5 evaluated (400), the rest 429.
    const setup = await send("/auth/totp/setup", undefined, ip, cookie);
    expect(setup.status).toBe(200);
    const { secret } = (await setup.json()) as { secret: string };
    const wrong = await Promise.all(Array.from({ length: 12 }, () => send("/auth/totp/confirm", { code: "000000" }, ip, cookie)));
    expect(wrong.filter((r) => r.status === 400).length, "evaluated confirm attempts").toBe(5);
    expect(wrong.filter((r) => r.status === 429).length).toBe(7);
    // Enrolment still works once the counter is cleared by a success? It is blocked for this window; clear it like a user waiting out the window.
    await deleteLimitRows(db, "totp:confirm", [await accountKeyHash(SESSION_SECRET as string, `confirm:${tuser.id}`)]);
    const ok = await send("/auth/totp/confirm", { code: await totpCode(base32Decode(secret), Date.now()) }, ip, cookie);
    expect(ok.status).toBe(200);
    cookie = (ok.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`)) ?? "").split(";")[0] ?? cookie;

    // Login with the right password and 25 parallel wrong TOTP codes from 25 different IPs (the IP cap cannot help here).
    await deleteLimitRows(db, "login:account", [await accountKeyHash(SESSION_SECRET as string, tname)]);
    const ips = Array.from({ length: 25 }, (_, i) => `2001:db8:5e7:${RUN.slice(0, 4)}::${i + 1}`);
    for (const i of ips) limitKeys.ip.push(await ipKeyHash(SESSION_SECRET as string, i, new Date()));
    const tries = await Promise.all(
      ips.map((from, i) =>
        app.request("/api/v1/auth/login", { method: "POST", headers: hdr(from), body: JSON.stringify({ login: tname, password, totp: String(100000 + i) }) }, env),
      ),
    );
    const evaluated = tries.filter((r) => r.status === 401).length;
    expect(evaluated, `${evaluated} of 25 parallel second-factor guesses were evaluated`).toBeLessThanOrEqual(5);
    expect(tries.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(20);
    await deleteLimitRows(db, "login:2fa", [await accountKeyHash(SESSION_SECRET as string, `2fa:${tuser.id}`)]);
    await deleteLimitRows(db, "totp:confirm", [await accountKeyHash(SESSION_SECRET as string, `confirm:${tuser.id}`)]);
  }, 120_000);

  it("controls: session cookie is __Host- prefixed, HttpOnly, Secure, SameSite=Strict, no Domain; a planted cookie is not adopted", async () => {
    const ip = `2001:db8:5e3:${RUN.slice(0, 4)}::2`;
    const planted = "A".repeat(43);
    const res = await login(ip, name, password, { Cookie: `${COOKIE}=${planted}` });
    expect(res.status).toBe(200);
    const sc = res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`)) ?? "";
    expect(sc).toMatch(/; HttpOnly/);
    expect(sc).toMatch(/; Secure/);
    expect(sc).toMatch(/; SameSite=Strict/);
    expect(sc).toMatch(/; Path=\//);
    expect(sc).not.toMatch(/Domain=/i);
    expect(sc.slice(COOKIE.length + 1, sc.indexOf(";"))).not.toBe(planted);
    limitKeys.ip.push(await ipKeyHash(SESSION_SECRET as string, ip, new Date()));
  });

  it("controls: every registered route is public-listed or answers 401 without a session; every unsafe route answers 403 without Origin", async () => {
    const PUBLIC = new Set(["GET /api/v1/health", "POST /api/v1/auth/login"]);
    const routes = app.routes.filter((r) => r.method !== "ALL" && r.path !== "/*" && r.path.startsWith("/api/v1"));
    expect(routes.length).toBeGreaterThan(20);
    const seen = new Set<string>();
    for (const r of routes) {
      const path = r.path.replace(/:[A-Za-z]+/g, () => crypto.randomUUID());
      const key = `${r.method} ${r.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const unsafe = ["POST", "PUT", "PATCH", "DELETE"].includes(r.method);
      if (unsafe) {
        const noOrigin = await app.request(path, { method: r.method, headers: { "Content-Type": "application/json", "X-Requested-With": "private-mail" }, body: "{}" }, env);
        expect(noOrigin.status, `${key} without Origin`).toBe(403);
        const noHeader = await app.request(path, { method: r.method, headers: { Origin: ORIGIN, "Content-Type": "application/json" }, body: "{}" }, env);
        expect(noHeader.status, `${key} without CSRF header`).toBe(403);
      }
      if (PUBLIC.has(key)) continue;
      const anon = await app.request(path, { method: r.method, headers: unsafe ? hdr("2001:db8:5e4::1") : { "CF-Connecting-IP": "2001:db8:5e4::1" }, ...(unsafe ? { body: "{}" } : {}) }, env);
      expect(anon.status, `${key} without a session`).toBe(401);
    }
  });

  it("controls: sessions of a user are revoked on the server when the cookie is replayed after logout", async () => {
    const ip = `2001:db8:5e5:${RUN.slice(0, 4)}::3`;
    const res = await login(ip, name, password);
    const cookie = (res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`)) ?? "").split(";")[0] ?? "";
    expect((await app.request("/api/v1/auth/session", { headers: { Cookie: cookie } }, env)).status).toBe(200);
    expect((await app.request("/api/v1/auth/logout", { method: "POST", headers: hdr(ip, { Cookie: cookie }) }, env)).status).toBe(204);
    expect((await app.request("/api/v1/auth/session", { headers: { Cookie: cookie } }, env)).status).toBe(401);
    await db.delete(sessions).where(inArray(sessions.userId, userIds));
    limitKeys.ip.push(await ipKeyHash(SESSION_SECRET as string, ip, new Date()));
  });
});
