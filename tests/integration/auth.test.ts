// Neon-backed integration tests for core authentication. Skipped (loudly) when the dev database or the Worker
// secrets are not available. Everything is created under a per-run prefix and deleted afterwards; secrets are loaded
// into the test process by helpers/dev-env.ts and never printed.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { createDb, schema } from "@pm/database";
import {
  PASSWORD_PARAMS,
  accountIpKeyHash,
  accountKeyHash,
  base32Decode,
  createAdminUser,
  deleteLimitRows,
  hashPassword,
  ipKeyHash,
  parsePhc,
  totpCode,
  type Scope,
} from "@pm/auth";
import { createApp } from "../../apps/worker/src/app.js";
import type { Env } from "../../apps/worker/src/env.js";
import { ROOT } from "./helpers/dev-env.js";

const DATABASE_URL = process.env["DATABASE_URL"];
const SESSION_SECRET = process.env["SESSION_SECRET"];
const CREDENTIAL_WRAP_KEY = process.env["CREDENTIAL_WRAP_KEY"];
const DATABASE_URL_DIRECT = process.env["DATABASE_URL_DIRECT"];
const enabled = Boolean(DATABASE_URL && SESSION_SECRET && CREDENTIAL_WRAP_KEY && DATABASE_URL_DIRECT);
if (!enabled) {
  console.warn(
    "[auth integration] SKIPPED: DATABASE_URL, SESSION_SECRET, CREDENTIAL_WRAP_KEY (.dev.vars) and DATABASE_URL_DIRECT (infrastructure/.secrets/dev-admin.env) are required",
  );
}

const RUN = `t${randomBytes(4).toString("hex")}`;
const ORIGIN = "http://localhost:5173";
const COOKIE = "__Host-pm_session";
const HOUR = 3_600_000;
const MIN = 60_000;

// Movable clock shared by the app under test and by the test's own TOTP computation.
let offsetMs = 0;
const now = (): Date => new Date(Date.now() + offsetMs);
afterEach(() => {
  offsetMs = 0;
});

const env: Env = {
  ...(DATABASE_URL ? { DATABASE_URL } : {}),
  ...(SESSION_SECRET ? { SESSION_SECRET } : {}),
  ...(CREDENTIAL_WRAP_KEY ? { CREDENTIAL_WRAP_KEY } : {}),
};
const app = createApp(undefined, { now });

// Canaries: every secret value that must never reach console output.
const canaries = new Set<string>();
const logged: string[] = [];

const usedLogins = new Set<string>();
const usedIps = new Set<string>();
const usedPairs = new Set<string>(); // `${login}\n${ip}` (per-(account, IP) counters)
const createdUserIds = new Set<string>();
let ipCounter = 0;
const nextIp = (): string => `2001:db8:${RUN.slice(1, 5)}::${(++ipCounter).toString(16)}`;

interface CallOptions {
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  origin?: string | null;
  csrfHeader?: boolean;
  /** null: send no cookie; undefined: use the jar. */
  cookie?: string | null;
  env?: Env;
}

class Client {
  cookie: string | undefined;
  ip = nextIp();
  lastSetCookies: string[] = [];

  async call(method: string, urlPath: string, o: CallOptions = {}): Promise<Response> {
    const headers: Record<string, string> = { "CF-Connecting-IP": this.ip, ...o.headers };
    if (o.origin !== null && method !== "GET") headers["Origin"] = o.origin ?? ORIGIN;
    if (o.csrfHeader !== false && method !== "GET") headers["X-Requested-With"] = "private-mail";
    const cookie = o.cookie === undefined ? this.cookie : (o.cookie ?? undefined);
    if (cookie) headers["Cookie"] = `${COOKIE}=${cookie}`;
    let body: string | undefined;
    if (o.body !== undefined) {
      body = JSON.stringify(o.body);
      headers["Content-Type"] = "application/json";
    } else if (o.rawBody !== undefined) {
      body = o.rawBody;
      headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
    }
    const res = await app.request(`/api/v1${urlPath}`, { method, headers, ...(body !== undefined ? { body } : {}) }, o.env ?? env);
    this.lastSetCookies = res.headers.getSetCookie();
    // A request with an explicit cookie is a probe with someone else's (stale) token: it must not touch this client's jar.
    for (const sc of o.cookie === undefined ? this.lastSetCookies : []) {
      if (!sc.startsWith(`${COOKIE}=`)) continue;
      const value = sc.slice(COOKIE.length + 1, sc.indexOf(";"));
      if (value === "") this.cookie = undefined;
      else {
        this.cookie = value;
        canaries.add(value);
      }
    }
    return res;
  }
  get = (p: string, o?: CallOptions) => this.call("GET", p, o);
  post = (p: string, body?: unknown, o: CallOptions = {}) => this.call("POST", p, body === undefined ? o : { ...o, body });
  del = (p: string, o?: CallOptions) => this.call("DELETE", p, o);

  async login(loginName: string, password: string, extra: Record<string, unknown> = {}): Promise<Response> {
    usedLogins.add(loginName.trim().toLowerCase());
    usedIps.add(this.ip);
    usedPairs.add(`${loginName.trim().toLowerCase()}\n${this.ip}`);
    return this.post("/auth/login", { login: loginName, password, ...extra });
  }
}

const json = async <T = Record<string, unknown>>(res: Response): Promise<T> => (await res.json()) as T;
const errorCode = async (res: Response): Promise<string> => (await json<{ error: { code: string } }>(res)).error.code;

function runCli(args: string[], stdin: string, extraEnv: Record<string, string | undefined> = {}) {
  const tsx = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const r = spawnSync(process.execPath, [tsx, path.join(ROOT, "scripts", "admin.ts"), ...args], {
    cwd: ROOT,
    input: stdin,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    timeout: 60_000,
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe.skipIf(!enabled)("core authentication (Neon dev)", () => {
  const db = createDb(DATABASE_URL ?? "postgresql://unused");
  const { users, sessions, devices, credentials, recoveryCodes, securityEvents } = schema;
  let n = 0;
  const spies: { mockRestore(): void }[] = [];

  async function mkUser(password = `Pw-${RUN}-${randomBytes(6).toString("hex")}`) {
    const login = `${RUN}-u${++n}@test.invalid`;
    const user = await createAdminUser(db, { login, password });
    createdUserIds.add(user.id);
    canaries.add(password);
    return { id: user.id, login, password };
  }

  async function loggedIn(extra: Record<string, unknown> = {}, user?: Awaited<ReturnType<typeof mkUser>>) {
    const u = user ?? (await mkUser());
    const client = new Client();
    const res = await client.login(u.login, u.password, extra);
    expect(res.status).toBe(200);
    return { u, client };
  }

  /** Enrols TOTP for a logged-in client (rotating its cookie); returns the secret and the code used to confirm. */
  async function enrollTotp(client: Client) {
    const setup = await client.post("/auth/totp/setup");
    expect(setup.status).toBe(200);
    const { otpauthUri, secret } = await json<{ otpauthUri: string; secret: string }>(setup);
    canaries.add(secret);
    expect(otpauthUri).toContain(`secret=${secret}`);
    const key = base32Decode(secret);
    const code = await totpCode(key, now().getTime());
    canaries.add(code);
    const confirm = await client.post("/auth/totp/confirm", { code });
    expect(confirm.status).toBe(200);
    return { key, usedCode: code };
  }

  beforeAll(async () => {
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
          logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
        }),
      );
    }
    await db.select({ id: users.id }).from(users).limit(1); // fail fast if Neon is unreachable
  });

  afterAll(async () => {
    for (const s of spies) s.mockRestore();
    // Only rows this run created (user ids plus the unique login prefix).
    const byPrefix = await db.select({ id: users.id }).from(users).where(like(users.login, `${RUN}-%`));
    const all = [...new Set([...createdUserIds, ...byPrefix.map((u) => u.id)])];
    if (all.length > 0) {
      await db.delete(securityEvents).where(inArray(securityEvents.userId, all));
      await db.delete(users).where(inArray(users.id, all)); // cascades sessions, devices, credentials, recovery codes
    }
    const acct: Uint8Array[] = [];
    const second: Uint8Array[] = [];
    const confirm: Uint8Array[] = [];
    for (const l of usedLogins) acct.push(await accountKeyHash(SESSION_SECRET!, l));
    for (const id of all) {
      second.push(await accountKeyHash(SESSION_SECRET!, `2fa:${id}`));
      confirm.push(await accountKeyHash(SESSION_SECRET!, `confirm:${id}`));
    }
    const pairKeys: Uint8Array[] = [];
    for (const pair of usedPairs) {
      const [l, ip] = pair.split("\n") as [string, string];
      for (let d = -1; d <= 10; d++) pairKeys.push(await accountIpKeyHash(SESSION_SECRET!, l, ip, new Date(Date.now() + d * 86_400_000)));
    }
    const ips: Uint8Array[] = [];
    for (const ip of usedIps) for (let d = -1; d <= 10; d++) ips.push(await ipKeyHash(SESSION_SECRET!, ip, new Date(Date.now() + d * 86_400_000)));
    const groups: [Scope, Uint8Array[]][] = [
      ["login:account", acct],
      ["login:acctip", pairKeys],
      ["login:2fa", second],
      ["totp:confirm", confirm],
      ["login:ip", ips],
    ];
    for (const [scope, keys] of groups) await deleteLimitRows(db, scope, keys);
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("admin CLI", () => {
    it("creates an admin from stdin, refuses a second one without --force-additional, and the admin can log in", async () => {
      const login = `${RUN}-cli@test.invalid`;
      const password = `Cli-${RUN}-correct horse`;
      canaries.add(password);
      usedLogins.add(login);

      // Forced first (the dev DB may already hold an admin), then the unforced retry must be refused.
      const created = runCli(["create", "--login", login, "--password-stdin", "--force-additional"], `${password}\n`);
      expect(created.status).toBe(0);
      expect(created.out).toContain(login);
      expect(created.out).not.toContain(password);
      expect(created.out).not.toContain("argon2");

      const refused = runCli(["create", "--login", `${RUN}-cli2@test.invalid`, "--password-stdin"], `${password}\n`);
      expect(refused.status).toBe(1);
      expect(refused.out).toMatch(/already exists/);
      expect(refused.out).not.toContain(password);

      const dup = runCli(["create", "--login", login.toUpperCase(), "--password-stdin", "--force-additional"], `${password}\n`);
      expect(dup.status).toBe(1);
      expect(dup.out).toMatch(/already exists/);

      const weak = runCli(["create", "--login", `${RUN}-weak@test.invalid`, "--password-stdin", "--force-additional"], "elevenchars\n");
      expect(weak.status).toBe(1);
      expect(weak.out).toMatch(/at least 12/);

      const badLogin = runCli(["create", "--login", "not-an-email", "--password-stdin", "--force-additional"], `${password}\n`);
      expect(badLogin.status).toBe(1);

      const noUrl = runCli(["create", "--login", login, "--password-stdin"], `${password}\n`, { DATABASE_URL_DIRECT: "" });
      expect(noUrl.status).toBe(2);

      const client = new Client();
      const ok = await client.login(login, password);
      expect(ok.status).toBe(200);
      expect((await json<{ user: { login: string; role: string } }>(ok)).user).toMatchObject({ login, role: "admin" });
      const [row] = await db.select().from(users).where(eq(users.login, login));
      createdUserIds.add(row!.id);
      const [cred] = await db.select().from(credentials).where(and(eq(credentials.userId, row!.id), eq(credentials.type, "password")));
      expect(parsePhc(cred!.secretHash!)?.params).toEqual(PASSWORD_PARAMS);
    });

    it("reset-password changes the password and revokes existing sessions", async () => {
      const { u, client } = await loggedIn();
      const next = `Reset-${RUN}-new password`;
      canaries.add(next);
      const r = runCli(["reset-password", "--login", u.login, "--password-stdin"], `${next}\n`);
      expect(r.status).toBe(0);
      expect(r.out).not.toContain(next);
      expect((await client.get("/auth/session")).status).toBe(401); // old session revoked
      expect((await new Client().login(u.login, u.password)).status).toBe(401);
      expect((await new Client().login(u.login, next)).status).toBe(200);
      const missing = runCli(["reset-password", "--login", `${RUN}-nobody@test.invalid`, "--password-stdin"], `${next}\n`);
      expect(missing.status).toBe(1);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("login and session cookie", () => {
    it("logs in, sets a hardened session cookie, never returns the token in the body", async () => {
      const u = await mkUser();
      const client = new Client();
      const res = await client.login(u.login, u.password);
      expect(res.status).toBe(200);
      const setCookie = client.lastSetCookies.find((c) => c.startsWith(`${COOKIE}=`))!;
      expect(setCookie).toBeDefined();
      expect(setCookie).toMatch(/^__Host-pm_session=[A-Za-z0-9_-]{43};/);
      for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) expect(setCookie).toContain(attr);
      expect(setCookie).not.toMatch(/Domain=/i);
      expect(setCookie).toMatch(/Max-Age=\d+/);
      const text = await res.text();
      expect(text).not.toContain(client.cookie!);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-security-policy")).toBeTruthy();
      // The database stores only the SHA-256 (32 bytes), never the token.
      const rows = await db.select().from(sessions).where(eq(sessions.userId, u.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.tokenHash).toHaveLength(32);
      expect(JSON.stringify(rows)).not.toContain(client.cookie!);
    });

    it("GET /auth/session returns the user and device; 401 without or with a bad cookie", async () => {
      const { u, client } = await loggedIn();
      const res = await client.get("/auth/session");
      expect(res.status).toBe(200);
      const body = await json<{ user: { id: string; login: string }; device: { label: string } | null; totpEnabled: boolean; session: { recentAuth: boolean } }>(res);
      expect(body.user).toMatchObject({ id: u.id, login: u.login });
      expect(body.device).not.toBeNull();
      expect(body.totpEnabled).toBe(false);
      expect(body.session.recentAuth).toBe(true);

      const anon = new Client();
      expect((await anon.get("/auth/session")).status).toBe(401);
      const bad = await anon.get("/auth/session", { cookie: "A".repeat(43) });
      expect(bad.status).toBe(401);
      expect(await errorCode(bad)).toBe("unauthenticated");
      expect(anon.lastSetCookies.join(";")).toContain("Max-Age=0"); // a stale cookie is cleared
      expect((await anon.get("/auth/session", { cookie: "short" })).status).toBe(401);
    });

    it("stores only a coarse device label, never the user agent", async () => {
      const u = await mkUser();
      const client = new Client();
      const ua = `Mozilla/5.0 (Windows NT 10.0) Chrome/130.0.0.0 Safari/537.36 CANARY-${RUN}`;
      usedLogins.add(u.login);
      const res = await client.post("/auth/login", { login: u.login, password: u.password }, { headers: { "User-Agent": ua } });
      expect(res.status).toBe(200);
      const [d] = await db.select().from(devices).where(eq(devices.userId, u.id));
      expect(d).toMatchObject({ label: "Chrome", userAgentFamily: "Chrome" });
      expect(JSON.stringify(d)).not.toContain(`CANARY-${RUN}`);
      expect(d!.lastSeenDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("rejects a wrong password and an unknown user with the same status, code and body", async () => {
      const u = await mkUser();
      const a = await new Client().login(u.login, "definitely-the-wrong-password");
      const b = await new Client().login(`${RUN}-ghost@test.invalid`, "definitely-the-wrong-password");
      const c = await new Client().login(u.login.toUpperCase(), u.password + "x");
      for (const r of [a, b, c]) expect(r.status).toBe(401);
      const [ta, tb, tc] = await Promise.all([a.text(), b.text(), c.text()]);
      expect(ta).toBe(tb);
      expect(ta).toBe(tc);
      expect(JSON.parse(ta)).toEqual({ error: { code: "invalid_credentials", message: "Invalid credentials" } });
      expect(a.headers.get("set-cookie")).toBeNull();
    });

    it("does equal work for unknown users (timing in the same class as a wrong password)", async () => {
      const u = await mkUser();
      const time = async (loginName: string): Promise<number> => {
        const t0 = performance.now();
        const r = await new Client().login(loginName, "wrong-password-for-timing");
        expect(r.status).toBe(401);
        return performance.now() - t0;
      };
      const known: number[] = [];
      const unknown: number[] = [];
      for (let i = 0; i < 3; i++) {
        known.push(await time(u.login));
        unknown.push(await time(`${RUN}-nobody${i}@test.invalid`));
      }
      const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[1]!;
      const [k, g] = [median(known), median(unknown)];
      expect(g).toBeGreaterThan(100); // the dummy hash really ran
      expect(g / k).toBeGreaterThan(0.6);
      expect(g / k).toBeLessThan(1.6);
    });

    it("validates the request body strictly", async () => {
      const c = new Client();
      expect((await c.post("/auth/login", { login: "a@b.test", password: "x", extra: 1 })).status).toBe(400);
      expect((await c.post("/auth/login", { login: "a@b.test" })).status).toBe(400);
      expect((await c.post("/auth/login", { login: "a@b.test", password: "x", totp: "123456", recoveryCode: "AAAA" })).status).toBe(400);
      expect((await c.post("/auth/login", { login: "a@b.test", password: "x", totp: "12345" })).status).toBe(400);
      expect((await c.post("/auth/login", { login: "a@b.test", password: "x".repeat(1025) })).status).toBe(400);
      expect((await c.call("POST", "/auth/login", { rawBody: "{not json" })).status).toBe(400);
      const wrongType = await c.call("POST", "/auth/login", { rawBody: "{}", headers: { "Content-Type": "text/plain" } });
      expect(wrongType.status).toBe(415);
    });

    it("applies CSRF protection to login", async () => {
      const u = await mkUser();
      const c = new Client();
      const body = { login: u.login, password: u.password };
      expect((await c.post("/auth/login", body, { origin: null })).status).toBe(403);
      expect((await c.post("/auth/login", body, { origin: "https://evil.example" })).status).toBe(403);
      const noHeader = await c.post("/auth/login", body, { csrfHeader: false });
      expect(noHeader.status).toBe(403);
      expect(noHeader.headers.get("set-cookie")).toBeNull();
      expect((await c.post("/auth/login", body)).status).toBe(200);
    });

    it("rejects disabled users and kills their existing sessions", async () => {
      const { u, client } = await loggedIn();
      await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, u.id));
      expect((await client.get("/auth/session")).status).toBe(401);
      const r = await new Client().login(u.login, u.password);
      expect(r.status).toBe(401);
      expect(await errorCode(r)).toBe("invalid_credentials");
    });

    it("rehashes the password on login when the stored parameters are weaker", async () => {
      const u = await mkUser();
      const weak = await hashPassword(u.password, { m: 19456, t: 2, p: 1 });
      await db.update(credentials).set({ secretHash: weak }).where(and(eq(credentials.userId, u.id), eq(credentials.type, "password")));
      expect((await new Client().login(u.login, u.password)).status).toBe(200);
      const [cred] = await db.select().from(credentials).where(and(eq(credentials.userId, u.id), eq(credentials.type, "password")));
      expect(parsePhc(cred!.secretHash!)?.params).toEqual(PASSWORD_PARAMS);
      expect(cred!.secretHash).not.toBe(weak);
      expect((await new Client().login(u.login, u.password)).status).toBe(200); // still verifies after the upgrade
    });

    it("records security events without IP, user agent or secrets", async () => {
      const u = await mkUser();
      const c = new Client();
      await c.login(u.login, "wrong-password-events");
      await c.login(u.login, u.password);
      await c.post("/auth/logout");
      const events = await db.select().from(securityEvents).where(eq(securityEvents.userId, u.id));
      expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["admin_created", "login_failure", "login_success", "logout"]));
      const dump = JSON.stringify(events);
      expect(dump).not.toContain(c.ip);
      expect(dump).not.toContain(u.password);
      expect(dump).not.toContain("wrong-password-events");
      expect(dump).not.toContain(u.login); // the attempted login is not copied into events either
      expect(dump.toLowerCase()).not.toMatch(/user.?agent|"ip"/);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("logout, expiry, rotation", () => {
    it("logout revokes the session server-side and clears the cookie", async () => {
      const { client } = await loggedIn();
      const token = client.cookie!;
      const res = await client.post("/auth/logout");
      expect(res.status).toBe(204);
      expect(client.lastSetCookies.join(";")).toMatch(/Max-Age=0/);
      expect((await client.get("/auth/session", { cookie: token })).status).toBe(401); // the old token is dead, not just forgotten
      expect((await client.post("/auth/logout", undefined, { cookie: token })).status).toBe(401);
    });

    it("enforces the 12 h idle timeout with a sliding window", async () => {
      const { client } = await loggedIn();
      offsetMs = 11 * HOUR + 50 * MIN;
      expect((await client.get("/auth/session")).status).toBe(200);
      offsetMs = 23 * HOUR + 45 * MIN; // the window slid at 11h50 (to 23h50): still alive 11h55 later
      expect((await client.get("/auth/session")).status).toBe(200);
      offsetMs = 36 * HOUR + 10 * MIN; // more than 12 h without a request
      expect((await client.get("/auth/session")).status).toBe(401);
    });

    it("enforces the 7 day absolute timeout even for an always-active session (and follows rotations)", async () => {
      const { client } = await loggedIn();
      const seen = new Set([client.cookie!]);
      for (let step = 0; step < 14; step++) {
        offsetMs += 11 * HOUR; // always inside the idle window
        const res = await client.get("/auth/session");
        expect(res.status).toBe(200);
        seen.add(client.cookie!);
        if (offsetMs > 160 * HOUR) break;
      }
      expect(seen.size).toBeGreaterThan(5); // the token was rotated along the way
      offsetMs = 169 * HOUR; // past day 7 from the original login
      expect((await client.get("/auth/session")).status).toBe(401);
    });

    it("rotates the token periodically; the old one works only for a short grace period", async () => {
      const { client } = await loggedIn();
      const old = client.cookie!;
      offsetMs = 61 * MIN;
      const res = await client.get("/auth/session");
      expect(res.status).toBe(200);
      expect(client.cookie).not.toBe(old);
      const fresh = client.cookie!;
      const body = await json<{ session: { createdAt: string } }>(res);
      expect(Date.now() - new Date(body.session.createdAt).getTime()).toBeLessThan(5 * MIN); // created_at stays the original login time
      offsetMs = 61 * MIN + 10_000;
      expect((await client.get("/auth/session", { cookie: old })).status).toBe(200); // in-flight request with the old cookie
      offsetMs = 61 * MIN + 45_000;
      expect((await client.get("/auth/session", { cookie: old })).status).toBe(401); // grace over
      expect((await client.get("/auth/session", { cookie: fresh })).status).toBe(200);
      // Exactly one live session remains for the user (no orphan from the rotation).
      const live = await client.get("/sessions", { cookie: fresh });
      expect((await json<{ sessions: unknown[] }>(live)).sessions).toHaveLength(1);
    });

    it("a login that carries an existing session cookie ends that session (no fixation)", async () => {
      const { u, client } = await loggedIn();
      const old = client.cookie!;
      const again = await client.login(u.login, u.password);
      expect(again.status).toBe(200);
      expect(client.cookie).not.toBe(old);
      expect((await client.get("/auth/session", { cookie: old })).status).toBe(401);
      expect((await client.get("/auth/session")).status).toBe(200);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("rate limiting", () => {
    it("checks limits BEFORE hashing: a blocked attempt is rejected cheaply and the right password does not bypass it", async () => {
      const u = await mkUser();
      let failMs = Infinity;
      const attacker = new Client(); // the delay is per (account, IP), so one source IP
      for (let i = 0; i < 5; i++) {
        const c = attacker;
        const t0 = performance.now();
        expect((await c.login(u.login, `wrong-${i}-password`)).status).toBe(401);
        failMs = Math.min(failMs, performance.now() - t0);
      }
      const c = attacker;
      const t0 = performance.now();
      const blocked = await c.login(u.login, u.password); // correct password, but the account is in delay
      const blockedMs = performance.now() - t0;
      expect(blocked.status).toBe(429);
      expect(await errorCode(blocked)).toBe("rate_limited");
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(Number(blocked.headers.get("retry-after"))).toBeLessThanOrEqual(30);
      expect(blocked.headers.get("set-cookie")).toBeNull();
      expect(blockedMs).toBeLessThan(failMs * 0.7); // no Argon2id ran
      // An unknown login hits the same limit after the same number of failures (no enumeration through limits).
      const ghost = `${RUN}-ghost-limit@test.invalid`;
      const ghostClient = new Client();
      for (let i = 0; i < 5; i++) expect((await ghostClient.login(ghost, `wrong-${i}-password`)).status).toBe(401);
      const ghostBlocked = await ghostClient.login(ghost, "anything-else-here");
      expect(ghostBlocked.status).toBe(429);
    });

    it("applies a progressive delay (30 s, 60 s, ...) with no hard lockout, and recovers", async () => {
      const u = await mkUser();
      const same = new Client();
      for (let i = 0; i < 5; i++) await same.login(u.login, `wrong-${i}-password`);
      expect((await same.login(u.login, u.password)).status).toBe(429);
      offsetMs = 31_000; // the first delay (30 s) is over
      expect((await same.login(u.login, "wrong-sixth-password")).status).toBe(401); // allowed to try, fails: delay doubles
      offsetMs = 31_000 + 45_000;
      const stillBlocked = await same.login(u.login, u.password);
      expect(stillBlocked.status).toBe(429); // 60 s delay not over
      expect(Number(stillBlocked.headers.get("retry-after"))).toBeGreaterThan(10);
      offsetMs = 31_000 + 61_000;
      expect((await same.login(u.login, u.password)).status).toBe(200); // delay over: the correct password works
      // Success cleared the account counter.
      for (let i = 0; i < 3; i++) expect((await same.login(u.login, `wrong-again-${i}-pw`)).status).toBe(401);
      expect((await same.login(u.login, u.password)).status).toBe(200);
    });

    it("forgets old failures after the 15 minute window", async () => {
      const u = await mkUser();
      const same = new Client();
      for (let i = 0; i < 5; i++) await same.login(u.login, `wrong-${i}-password`);
      offsetMs = 16 * MIN;
      expect((await same.login(u.login, u.password)).status).toBe(200);
    });

    it("an attacker's failures from one IP do not lock the owner out from another IP, and the delay still binds the attacker", async () => {
      const u = await mkUser();
      const attacker = new Client();
      for (let i = 0; i < 5; i++) expect((await attacker.login(u.login, `wrong-${i}-password`)).status).toBe(401);
      expect((await attacker.login(u.login, u.password)).status).toBe(429); // the attacker's own pair is in delay
      const owner = new Client(); // another IP
      expect((await owner.login(u.login, u.password)).status).toBe(200);
    });

    it("limits an IP to 20 failures per 15 minutes, then recovers", async () => {
      const shared = new Client();
      for (let i = 0; i < 20; i++) {
        const r = await shared.login(`${RUN}-ipspray${i}@test.invalid`, "spray-password-attempt");
        expect(r.status).toBe(401);
      }
      const u = await mkUser();
      const blocked = await shared.login(u.login, u.password);
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(60);
      expect((await new Client().login(u.login, u.password)).status).toBe(200); // other IPs are unaffected
      offsetMs = 16 * MIN;
      expect((await shared.login(u.login, u.password)).status).toBe(200);
    });

    it("fails closed when the counter store is unavailable", async () => {
      const u = await mkUser();
      const broken: Env = { ...env, DATABASE_URL: "postgresql://nobody:hunter2-canary@127.0.0.1:1/none" };
      const c = new Client();
      const res = await c.post("/auth/login", { login: u.login, password: u.password }, { env: broken });
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: { code: "service_unavailable", message: "Service temporarily unavailable" } });
      expect(c.cookie).toBeUndefined();
      expect(text).not.toContain("hunter2");
    });

    it("answers 503 (not 500, no details) when auth secrets are not configured", async () => {
      const c = new Client();
      const body = { login: "a@b.test", password: "whatever-pass" };
      const res = await c.post("/auth/login", body, { env: DATABASE_URL ? { DATABASE_URL } : {} });
      expect(res.status).toBe(503);
      expect(await errorCode(res)).toBe("auth_unavailable");
      expect((await c.post("/auth/login", body, { env: { ...env, SESSION_SECRET: "too-short" } })).status).toBe(503);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("sessions and devices", () => {
    it("lists sessions, revokes another session of the same user, and marks the current one", async () => {
      const { u, client: a } = await loggedIn();
      const b = new Client();
      expect((await b.login(u.login, u.password)).status).toBe(200);
      const list = await json<{ sessions: { id: string; current: boolean }[] }>(await a.get("/sessions"));
      expect(list.sessions).toHaveLength(2);
      expect(list.sessions.filter((s) => s.current)).toHaveLength(1);
      expect(JSON.stringify(list)).not.toContain(a.cookie!);
      const other = list.sessions.find((s) => !s.current)!;
      expect((await a.del(`/sessions/${other.id}`)).status).toBe(204);
      expect((await b.get("/auth/session")).status).toBe(401); // takes effect on b's next request
      expect((await a.get("/auth/session")).status).toBe(200);
      expect((await a.del(`/sessions/${other.id}`)).status).toBe(404); // already revoked
      expect((await json<{ sessions: unknown[] }>(await a.get("/sessions"))).sessions).toHaveLength(1);
    });

    it("revoking the current session logs the caller out", async () => {
      const { client } = await loggedIn();
      const mine = (await json<{ sessions: { id: string }[] }>(await client.get("/sessions"))).sessions[0]!;
      const token = client.cookie!;
      expect((await client.del(`/sessions/${mine.id}`)).status).toBe(204);
      expect((await client.get("/auth/session", { cookie: token })).status).toBe(401);
    });

    it("cannot revoke another user's session (looks like a missing one) and cannot list it", async () => {
      const { client: alice } = await loggedIn();
      const { client: bob } = await loggedIn();
      const aliceSession = (await json<{ sessions: { id: string }[] }>(await alice.get("/sessions"))).sessions[0]!;
      const attempt = await bob.del(`/sessions/${aliceSession.id}`);
      expect(attempt.status).toBe(404);
      expect(await errorCode(attempt)).toBe("not_found");
      expect((await alice.get("/auth/session")).status).toBe(200); // untouched
      const bobList = await json<{ sessions: { id: string }[] }>(await bob.get("/sessions"));
      expect(bobList.sessions.map((s) => s.id)).not.toContain(aliceSession.id);
      expect((await bob.del("/sessions/not-a-uuid")).status).toBe(400);
      expect((await bob.del("/sessions/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    });

    it("lists and revokes devices, scoped to the user", async () => {
      const { u, client: a } = await loggedIn();
      const b = new Client();
      expect((await b.login(u.login, u.password)).status).toBe(200);
      const devs = await json<{ devices: { id: string; current: boolean }[] }>(await a.get("/devices"));
      expect(devs.devices).toHaveLength(2);
      const other = devs.devices.find((d) => !d.current)!;
      const { client: mallory } = await loggedIn();
      expect((await mallory.del(`/devices/${other.id}`)).status).toBe(404);
      expect((await b.get("/auth/session")).status).toBe(200);
      expect((await a.del(`/devices/${other.id}`)).status).toBe(204);
      expect((await b.get("/auth/session")).status).toBe(401);
      expect((await json<{ devices: unknown[] }>(await a.get("/devices"))).devices).toHaveLength(1);
      const me = devs.devices.find((d) => d.current)!;
      expect((await a.del(`/devices/${me.id}`)).status).toBe(204);
      expect((await a.get("/auth/session")).status).toBe(401);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("TOTP and recovery codes", () => {
    it("enrols TOTP, stores the secret wrapped, rotates the session, and requires the code at login", async () => {
      const { u, client } = await loggedIn();
      const before = client.cookie!;
      const { key, usedCode } = await enrollTotp(client);
      expect(client.cookie).not.toBe(before);
      expect((await client.get("/auth/session", { cookie: before })).status).toBe(401); // privilege change: old token dead at once
      expect((await json<{ totpEnabled: boolean }>(await client.get("/auth/session"))).totpEnabled).toBe(true);

      const [row] = await db.select().from(credentials).where(and(eq(credentials.userId, u.id), eq(credentials.type, "totp")));
      expect(row!.ciphertext).toBeTruthy();
      expect(row!.keyId).toMatch(/^[0-9a-f]{12}$/);
      expect(Buffer.from(row!.ciphertext!).includes(Buffer.from(key))).toBe(false); // not stored in clear
      expect(JSON.stringify(row)).not.toContain(Buffer.from(key).toString("hex"));

      expect((await client.post("/auth/totp/setup")).status).toBe(409); // already enabled

      const fresh = new Client();
      const needs = await fresh.login(u.login, u.password);
      expect(needs.status).toBe(401);
      expect(await errorCode(needs)).toBe("second_factor_required");
      expect(fresh.cookie).toBeUndefined();

      const wrong = await fresh.login(u.login, u.password, { totp: "000000" });
      expect(wrong.status).toBe(401);
      expect(await errorCode(wrong)).toBe("invalid_credentials"); // uniform

      // The code that confirmed enrolment cannot be replayed to log in.
      expect((await fresh.login(u.login, u.password, { totp: usedCode })).status).toBe(401);

      offsetMs = 30_000; // next time step
      const code = await totpCode(key, now().getTime());
      canaries.add(code);
      expect((await fresh.login(u.login, u.password, { totp: code })).status).toBe(200);
      // Replay of the same code (same step) is refused, even from another client.
      const replay = await new Client().login(u.login, u.password, { totp: code });
      expect(replay.status).toBe(401);
      expect(await errorCode(replay)).toBe("invalid_credentials");
      // A code from an earlier step than the last accepted one is refused too.
      const older = await totpCode(key, now().getTime() - 30_000);
      expect((await new Client().login(u.login, u.password, { totp: older })).status).toBe(401);
      // One step ahead of the server clock is inside the +/-1 tolerance and newer than the last used step.
      const ahead = await totpCode(key, now().getTime() + 30_000);
      expect((await new Client().login(u.login, u.password, { totp: ahead })).status).toBe(200);
    });

    it("rejects an invalid confirmation code and rate-limits confirmation attempts", async () => {
      const { client } = await loggedIn();
      expect((await client.post("/auth/totp/setup")).status).toBe(200);
      for (let i = 0; i < 5; i++) {
        const r = await client.post("/auth/totp/confirm", { code: "000000" });
        expect(r.status).toBe(400);
        expect(await errorCode(r)).toBe("invalid_code");
      }
      expect((await client.post("/auth/totp/confirm", { code: "000000" })).status).toBe(429);
      expect((await client.post("/auth/totp/confirm", { code: "12345" })).status).toBe(400);
      expect((await json<{ totpEnabled: boolean }>(await client.get("/auth/session"))).totpEnabled).toBe(false);
    });

    it("limits second-factor attempts to 5 per 15 minutes", async () => {
      const { u, client } = await loggedIn();
      const { key } = await enrollTotp(client);
      offsetMs = 30_000;
      for (let i = 0; i < 5; i++) {
        const r = await new Client().login(u.login, u.password, { totp: String(100000 + i) });
        expect(r.status).toBe(401);
      }
      offsetMs = 60_000;
      const code = await totpCode(key, now().getTime());
      canaries.add(code);
      const blocked = await new Client().login(u.login, u.password, { totp: code });
      expect(blocked.status).toBe(429); // a correct code does not bypass the limiter
      offsetMs = 17 * MIN;
      const later = await totpCode(key, now().getTime());
      canaries.add(later);
      expect((await new Client().login(u.login, u.password, { totp: later })).status).toBe(200);
    });

    it("recovery codes: shown once, single use, hashed at rest, regeneration invalidates the old set", async () => {
      const { u, client } = await loggedIn();
      expect((await client.post("/auth/recovery-codes")).status).toBe(409); // needs 2FA first
      await enrollTotp(client);
      const res = await client.post("/auth/recovery-codes");
      expect(res.status).toBe(200);
      const { recoveryCodes: codes } = await json<{ recoveryCodes: string[] }>(res);
      expect(codes).toHaveLength(10);
      expect(new Set(codes).size).toBe(10);
      for (const c of codes) canaries.add(c);

      const rows = await db.select().from(recoveryCodes).where(eq(recoveryCodes.userId, u.id));
      expect(rows).toHaveLength(10);
      for (const r of rows) {
        expect(r.codeHash).toMatch(/^[0-9a-f]{64}$/);
        expect(codes).not.toContain(r.codeHash);
        expect(r.usedAt).toBeNull();
      }

      const first = codes[0]!;
      expect((await new Client().login(u.login, u.password, { recoveryCode: first.toLowerCase() })).status).toBe(200); // case-insensitive
      const again = await new Client().login(u.login, u.password, { recoveryCode: first });
      expect(again.status).toBe(401);
      expect(await errorCode(again)).toBe("invalid_credentials");
      expect((await new Client().login(u.login, u.password, { recoveryCode: "AAAA-BBBB-CCCC-DDDD" })).status).toBe(401);
      const used = (await db.select().from(recoveryCodes).where(eq(recoveryCodes.userId, u.id))).filter((r) => r.usedAt !== null);
      expect(used).toHaveLength(1);
      const events = await db.select().from(securityEvents).where(eq(securityEvents.userId, u.id));
      expect(events.map((e) => e.type)).toContain("recovery_code_used");

      // Regeneration replaces the whole set.
      const regen = await json<{ recoveryCodes: string[] }>(await client.post("/auth/recovery-codes"));
      for (const c of regen.recoveryCodes) canaries.add(c);
      expect(regen.recoveryCodes).not.toContain(codes[1]);
      expect((await new Client().login(u.login, u.password, { recoveryCode: codes[1]! })).status).toBe(401);
      expect((await new Client().login(u.login, u.password, { recoveryCode: regen.recoveryCodes[0]! })).status).toBe(200);
      expect(await db.select().from(recoveryCodes).where(eq(recoveryCodes.userId, u.id))).toHaveLength(10);
    });

    it("TOTP setup and recovery-code regeneration require recent authentication", async () => {
      const { client } = await loggedIn();
      await enrollTotp(client);
      const { client: other } = await loggedIn();
      offsetMs = 16 * MIN;
      const r = await client.post("/auth/recovery-codes");
      expect(r.status).toBe(403);
      expect(await errorCode(r)).toBe("reauth_required");
      expect((await other.post("/auth/totp/setup")).status).toBe(403);
      expect((await other.get("/auth/session")).status).toBe(200);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("surface", () => {
    it("has no public registration route", async () => {
      const c = new Client();
      for (const p of ["/auth/register", "/auth/signup", "/register", "/signup", "/users"]) {
        for (const method of ["POST", "GET"]) {
          const res = await c.call(method, p, method === "POST" ? { body: { login: "x@y.test", password: "Some-long-password-1" } } : {});
          expect(res.status, `${method} ${p}`).toBe(404);
        }
      }
    });

    it("every route except the public allowlist rejects requests without a session", async () => {
      const PUBLIC = new Set(["GET /api/v1/health", "POST /api/v1/auth/login"]);
      const routes = app.routes.filter((r) => r.method !== "ALL");
      expect(routes.length).toBeGreaterThanOrEqual(10);
      const c = new Client();
      for (const r of routes) {
        const key = `${r.method} ${r.path}`;
        if (PUBLIC.has(key)) continue;
        const res = await c.call(r.method, r.path.replace("/api/v1", "").replace(":id", "00000000-0000-4000-8000-000000000000"), {
          cookie: null,
          ...(r.method === "POST" ? { body: {} } : {}),
        });
        expect(res.status, key).toBe(401);
      }
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  it("never logs passwords, tokens, TOTP secrets or codes, recovery codes, or connection strings (LG-04)", () => {
    expect(canaries.size).toBeGreaterThan(20);
    const output = logged.join("\n");
    for (const secret of canaries) expect(output.includes(secret), "a secret value appeared in console output").toBe(false);
    for (const secret of [SESSION_SECRET!, CREDENTIAL_WRAP_KEY!, DATABASE_URL!, DATABASE_URL_DIRECT!, "hunter2-canary"]) {
      expect(output.includes(secret)).toBe(false);
    }
  });
});
