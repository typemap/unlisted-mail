// Unit tests of the registration routes that are decided before any database work (validation, kill switch, proof-of-work format).
// The full flow (limits, mailbox, session) needs Neon and Stalwart and belongs to the integration suite.
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { issueChallenge, POW_MIN_BITS, POW_TTL_MS } from "@pm/auth";
import { createApp } from "../app.js";
import type { AppEnv, Env } from "../env.js";
import { ApiError } from "../errors.js";
import { requireAdmin } from "../middleware/admin.js";

const ORIGIN = "http://localhost:5173";
const TEST_IP = "203.0.113.9";
const headers = { Origin: ORIGIN, "X-Requested-With": "private-mail", "Content-Type": "application/json", "CF-Connecting-IP": TEST_IP };
const SECRET = "unit-test-session-secret-0123456789abcdef";
const env: Env = {
  DATABASE_URL: "postgresql://user:pw@127.0.0.1:1/db", // never connected to: every case below fails before a query
  SESSION_SECRET: SECRET,
  CREDENTIAL_WRAP_KEY: Buffer.alloc(32, 7).toString("base64"),
  APP_ORIGIN: ORIGIN,
};
const NOW = new Date("2026-12-12T10:00:00Z");
const app = createApp(undefined, { now: () => NOW });
const post = (path: string, body: unknown, e: Env = env) => app.request(`/api/v1${path}`, { method: "POST", headers, body: JSON.stringify(body) }, e);

const valid = { username: "alice.test", password: "correct horse battery", acceptTerms: true, challenge: "x.y", counter: "1" };
const errorCode = async (res: Response): Promise<string> => ((await res.json()) as { error: { code: string } }).error.code;

describe("GET /auth/register/config", () => {
  it("returns the frozen contract, public and without bindings", async () => {
    const res = await app.request("/api/v1/auth/register/config", undefined, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      open: true,
      domain: "unlistd.xyz",
      domains: ["unlistd.xyz"],
      username: { min: 3, max: 32, pattern: "^[a-z0-9](?:[a-z0-9]|[._-](?=[a-z0-9])){1,30}[a-z0-9]$" },
      password: { minLength: 12 },
      pow: { algorithm: "sha256-leading-zero-bits" },
    });
  });

  it("reflects the kill switch and the configured domain", async () => {
    const res = await app.request("/api/v1/auth/register/config", undefined, { REGISTRATION_OPEN: "false", REGISTRATION_DOMAIN: "Example.org" });
    expect(await res.json()).toMatchObject({ open: false, domain: "example.org", domains: ["example.org"] });
  });

  it("lists REGISTRATION_DOMAINS (lower-cased, de-duplicated, invalid dropped); the first is the default", async () => {
    const e = { REGISTRATION_DOMAINS: " Unlistd.xyz,feds.ceo,FEDS.ceo,not a domain,,e-girl.wtf", REGISTRATION_DOMAIN: "ignored.example" };
    const res = await app.request("/api/v1/auth/register/config", undefined, e);
    expect(await res.json()).toMatchObject({ domain: "unlistd.xyz", domains: ["unlistd.xyz", "feds.ceo", "e-girl.wtf"] });
  });

  it("falls back to the default when REGISTRATION_DOMAINS has no valid entry", async () => {
    const res = await app.request("/api/v1/auth/register/config", undefined, { REGISTRATION_DOMAINS: "###, ,x" });
    expect(await res.json()).toMatchObject({ domain: "unlistd.xyz", domains: ["unlistd.xyz"] });
  });
});

describe("GET /auth/register/username", () => {
  it("answers invalid and reserved names without touching the database", async () => {
    const q = async (u: string) => (await app.request(`/api/v1/auth/register/username?u=${encodeURIComponent(u)}`, undefined, {})).json();
    expect(await q("a")).toEqual({ available: false, reason: "invalid" });
    expect(await q("bad name")).toEqual({ available: false, reason: "invalid" });
    expect(await q("x".repeat(100))).toEqual({ available: false, reason: "invalid" });
    expect(await (await app.request("/api/v1/auth/register/username", undefined, {})).json()).toEqual({ available: false, reason: "invalid" });
  });
});

describe("registration domain choice", () => {
  const multi: Env = { ...env, REGISTRATION_DOMAINS: "unlistd.xyz,feds.ceo" };
  it("answers invalid for a domain outside the list on the username check", async () => {
    const q = async (qs: string) => (await app.request(`/api/v1/auth/register/username?${qs}`, undefined, multi)).json();
    expect(await q("u=alice.test&d=evil.example")).toEqual({ available: false, reason: "invalid" });
    expect(await q("u=alice.test&d=")).toEqual({ available: false, reason: "invalid" });
    expect(await q("u=a&d=feds.ceo")).toEqual({ available: false, reason: "invalid" });
  });
  it("rejects a domain outside the list on register with invalid_domain", async () => {
    const res = await post("/auth/register", { ...valid, domain: "evil.example" }, multi);
    expect([res.status, await errorCode(res)]).toEqual([400, "invalid_domain"]);
    const notString = await post("/auth/register", { ...valid, domain: 5 }, multi);
    expect(notString.status).toBe(400);
  });
  it("accepts a listed domain (case-insensitive) and then continues to the next check", async () => {
    const res = await post("/auth/register", { ...valid, domain: "FEDS.ceo" }, multi);
    expect(await errorCode(res)).toBe("pow_invalid"); // past the domain check, stopped by the proof of work
  });
});

describe("POST /auth/register validation", () => {
  it("is closed by the kill switch", async () => {
    const res = await post("/auth/register", valid, { ...env, REGISTRATION_OPEN: "false" });
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("registration_closed");
    expect((await post("/auth/register/challenge", {}, { ...env, REGISTRATION_OPEN: "false" })).status).toBe(403);
  });

  it("requires the CSRF headers like login", async () => {
    const res = await app.request("/api/v1/auth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(valid) }, env);
    expect(res.status).toBe(403);
  });

  it("rejects malformed bodies", async () => {
    expect((await post("/auth/register", { ...valid, extra: 1 })).status).toBe(400);
    expect((await post("/auth/register", { ...valid, counter: undefined })).status).toBe(400);
    expect((await post("/auth/register", { ...valid, acceptTerms: "yes" })).status).toBe(400);
    const notJson = await app.request("/api/v1/auth/register", { method: "POST", headers, body: "{nope" }, env);
    expect(notJson.status).toBe(400);
  });

  it("maps username, terms and password errors to their codes", async () => {
    const bad = await post("/auth/register", { ...valid, username: "a..b" });
    expect([bad.status, await errorCode(bad)]).toEqual([400, "invalid_username"]);
    const reserved = await post("/auth/register", { ...valid, username: "Postmaster" });
    expect([reserved.status, await errorCode(reserved)]).toEqual([409, "username_reserved"]);
    const terms = await post("/auth/register", { ...valid, acceptTerms: false });
    expect([terms.status, await errorCode(terms)]).toEqual([400, "terms_required"]);
    const weak = await post("/auth/register", { ...valid, password: "short" });
    expect([weak.status, await errorCode(weak)]).toEqual([400, "weak_password"]);
    const common = await post("/auth/register", { ...valid, password: "Password1234" });
    expect([common.status, await errorCode(common)]).toEqual([400, "weak_password"]);
    const lookalike = await post("/auth/register", { ...valid, username: "support-team" });
    expect([lookalike.status, await errorCode(lookalike)]).toEqual([409, "username_reserved"]);
  });

  it("rejects an invalid, foreign or expired proof of work before any database work", async () => {
    const junk = await post("/auth/register", valid);
    expect([junk.status, await errorCode(junk)]).toEqual([400, "pow_invalid"]);

    const other = await issueChallenge("a-different-secret-a-different-secret", TEST_IP, NOW, POW_MIN_BITS);
    const foreign = await post("/auth/register", { ...valid, challenge: other.challenge, counter: "0" });
    expect(await errorCode(foreign)).toBe("pow_invalid");

    const old = await issueChallenge(SECRET, TEST_IP, new Date(NOW.getTime() - POW_TTL_MS - 1000), POW_MIN_BITS);
    const expired = await post("/auth/register", { ...valid, challenge: old.challenge, counter: "0" });
    expect([expired.status, await errorCode(expired)]).toEqual([400, "pow_expired"]);
  });
});

describe("M3: client IP unavailable fails closed", () => {
  const noIp = { Origin: ORIGIN, "X-Requested-With": "private-mail", "Content-Type": "application/json" };
  const send = (path: string, body: unknown) => app.request(`/api/v1${path}`, { method: "POST", headers: noIp, body: JSON.stringify(body) }, env);
  it("answers 503 ip_unavailable on challenge, register and recover without touching the database", async () => {
    const chal = await send("/auth/register/challenge", {});
    expect([chal.status, await errorCode(chal)]).toEqual([503, "ip_unavailable"]);
    const reg = await send("/auth/register", valid);
    expect([reg.status, await errorCode(reg)]).toEqual([503, "ip_unavailable"]);
    const rec = await send("/auth/recover", { login: "a@b.test", recoveryPhrase: "x", newPassword: "correct horse battery" });
    expect([rec.status, await errorCode(rec)]).toEqual([503, "ip_unavailable"]);
  });
  it("treats a malformed address like a missing one", async () => {
    const res = await app.request("/api/v1/auth/register/challenge", { method: "POST", headers: { ...noIp, "CF-Connecting-IP": "not-an-ip" }, body: "{}" }, env);
    expect(res.status).toBe(503);
  });
});

describe("POST /auth/recover validation", () => {
  it("rejects malformed bodies and weak new passwords before any lookup", async () => {
    expect((await post("/auth/recover", { login: "a@b.test", recoveryPhrase: "x" })).status).toBe(400);
    const weak = await post("/auth/recover", { login: "a@b.test", recoveryPhrase: "x", newPassword: "short" });
    expect([weak.status, await errorCode(weak)]).toEqual([400, "weak_password"]);
  });
});

describe("self-registered users and administration", () => {
  it("requireAdmin refuses the user role", async () => {
    const fake = new Hono<AppEnv>();
    fake.use(async (c, next) => {
      c.set("session", { user: { id: "u", login: "u@unlistd.xyz", role: "user" } } as never);
      await next();
    });
    fake.onError((err, c) => (err instanceof ApiError ? c.json({ error: err.code }, err.status) : c.text("boom", 500)));
    fake.get("/admin", requireAdmin, (c) => c.text("ok"));
    const res = await fake.request("/admin");
    expect(res.status).toBe(403);
  });

  it("every administration route lists requireAdmin", () => {
    const adminRoutes = app.routes.filter((r) => /^\/api\/v1\/(domains|mailboxes|aliases)/.test(r.path) && r.method !== "ALL" && r.handler !== requireAdmin);
    expect(adminRoutes.length).toBeGreaterThan(5);
    for (const r of adminRoutes) {
      const guarded = app.routes.some((g) => g.handler === requireAdmin && g.method === r.method && g.path === r.path);
      expect(guarded, `${r.method} ${r.path}`).toBe(true);
    }
  });
});
