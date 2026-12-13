// Neon-backed integration tests of the browser sync storage (docs/API_MAIL.md, Browser sync). Skipped (loudly) when the
// dev database or the Worker secrets are not available, or when migration 0005_browser_sync has not been applied to the
// dev branch yet. Everything is created under a per-run prefix and deleted afterwards.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray, like, sql } from "drizzle-orm";
import { createDb, schema } from "@pm/database";
import { accountIpKeyHash, accountKeyHash, createAdminUser, deleteLimitRows, ipKeyHash } from "@pm/auth";
import { createApp } from "../../apps/worker/src/app.js";
import type { Env } from "../../apps/worker/src/env.js";
import { BROWSER_SYNC_MAX_BYTES } from "../../apps/worker/src/routes/browser-sync.js";
import "./helpers/dev-env.js";

const DATABASE_URL = process.env["DATABASE_URL"];
const SESSION_SECRET = process.env["SESSION_SECRET"];
const CREDENTIAL_WRAP_KEY = process.env["CREDENTIAL_WRAP_KEY"];
const configured = Boolean(DATABASE_URL && SESSION_SECRET && CREDENTIAL_WRAP_KEY);

async function tableExists(): Promise<boolean> {
  const res = await createDb(DATABASE_URL!).execute(sql`select to_regclass('public.browser_sync') is not null as present`);
  return (res.rows[0] as { present: boolean } | undefined)?.present === true;
}
const enabled = configured && (await tableExists());
if (!enabled) {
  console.warn(
    configured
      ? "[browser-sync integration] SKIPPED: table browser_sync is missing on the dev database (run pnpm db:migrate against the DEV branch)"
      : "[browser-sync integration] SKIPPED: DATABASE_URL, SESSION_SECRET and CREDENTIAL_WRAP_KEY (.dev.vars) are required",
  );
}

const RUN = `t${randomBytes(4).toString("hex")}`;
const ORIGIN = "http://localhost:5173";
const COOKIE = "__Host-pm_session";
const env: Env = { DATABASE_URL: DATABASE_URL ?? "", SESSION_SECRET: SESSION_SECRET ?? "", CREDENTIAL_WRAP_KEY: CREDENTIAL_WRAP_KEY ?? "", APP_ORIGIN: ORIGIN };
const app = createApp();

let ipCounter = 0;
const usedIps = new Set<string>();
const usedPairs = new Set<string>();
const logged: string[] = [];

class Client {
  cookie: string | undefined;
  ip = `2001:db8:${RUN.slice(1, 5)}::${(++ipCounter).toString(16)}`;

  async call(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Response> {
    const headers: Record<string, string> = { "CF-Connecting-IP": this.ip, ...extra };
    if (method !== "GET") Object.assign(headers, { Origin: ORIGIN, "X-Requested-With": "private-mail" }, extra);
    if (this.cookie) headers["Cookie"] = `${COOKIE}=${this.cookie}`;
    let payload: string | undefined;
    if (body !== undefined) {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
    const res = await app.request(`/api/v1${path}`, { method, headers, ...(payload !== undefined ? { body: payload } : {}) }, env);
    for (const sc of res.headers.getSetCookie()) {
      if (!sc.startsWith(`${COOKIE}=`)) continue;
      const value = sc.slice(COOKIE.length + 1, sc.indexOf(";"));
      this.cookie = value === "" ? undefined : value;
    }
    return res;
  }
  get = (p: string) => this.call("GET", p);
  put = (p: string, body: unknown, extra?: Record<string, string>) => this.call("PUT", p, body, extra);
  del = (p: string, extra?: Record<string, string>) => this.call("DELETE", p, undefined, extra);
}

const json = async <T = Record<string, unknown>>(res: Response): Promise<T> => (await res.json()) as T;
const errorCode = async (res: Response): Promise<string> => (await json<{ error: { code: string } }>(res)).error.code;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Random ciphertext stand-in, base64. */
const blob = (n: number): string => randomBytes(n).toString("base64");

describe.skipIf(!enabled)("browser sync storage (Neon dev)", () => {
  const db = createDb(DATABASE_URL ?? "postgresql://unused");
  const { users, browserSync, securityEvents } = schema;
  const createdUserIds = new Set<string>();
  const spies: { mockRestore(): void }[] = [];
  let n = 0;

  async function loggedIn() {
    const login = `${RUN}-s${++n}@test.invalid`;
    const password = `Pw-${RUN}-${randomBytes(6).toString("hex")}`;
    const user = await createAdminUser(db, { login, password });
    createdUserIds.add(user.id);
    const client = new Client();
    usedIps.add(client.ip);
    usedPairs.add(`${login}\n${client.ip}`);
    const res = await client.call("POST", "/auth/login", { login, password });
    expect(res.status).toBe(200);
    return { id: user.id, client };
  }

  beforeAll(() => {
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
          logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
        }),
      );
    }
  });

  afterAll(async () => {
    for (const s of spies) s.mockRestore();
    const byPrefix = await db.select({ id: users.id }).from(users).where(like(users.login, `${RUN}-%`));
    const all = [...new Set([...createdUserIds, ...byPrefix.map((u) => u.id)])];
    if (all.length > 0) {
      await db.delete(securityEvents).where(inArray(securityEvents.userId, all));
      await db.delete(users).where(inArray(users.id, all)); // cascades sessions, devices, credentials, browser_sync
    }
    const sync: Uint8Array[] = [];
    for (const id of all) sync.push(await accountKeyHash(SESSION_SECRET!, `sync:req:${id}`));
    await deleteLimitRows(db, "sync:req", sync);
    const acct: Uint8Array[] = [];
    const pairs: Uint8Array[] = [];
    const ips: Uint8Array[] = [];
    for (const pair of usedPairs) {
      const [l, ip] = pair.split("\n") as [string, string];
      acct.push(await accountKeyHash(SESSION_SECRET!, l));
      for (let d = -1; d <= 1; d++) pairs.push(await accountIpKeyHash(SESSION_SECRET!, l, ip, new Date(Date.now() + d * 86_400_000)));
    }
    for (const ip of usedIps) for (let d = -1; d <= 1; d++) ips.push(await ipKeyHash(SESSION_SECRET!, ip, new Date(Date.now() + d * 86_400_000)));
    await deleteLimitRows(db, "login:account", acct);
    await deleteLimitRows(db, "login:acctip", pairs);
    await deleteLimitRows(db, "login:ip", ips);
  });

  it("creates, reads, updates with compare-and-set, and deletes", async () => {
    const { id, client } = await loggedIn();
    const empty = await client.get("/browser-sync");
    expect([empty.status, await errorCode(empty)]).toEqual([404, "not_found"]);

    const first = blob(1000);
    const created = await client.put("/browser-sync", { baseRevision: 0, data: first });
    expect(created.status).toBe(200);
    const c1 = await json<{ revision: number; updatedAt: string }>(created);
    expect(c1.revision).toBe(1);
    expect(c1.updatedAt).toMatch(ISO);
    expect(Object.keys(c1).sort()).toEqual(["revision", "updatedAt"]);

    const read = await json<{ revision: number; updatedAt: string; data: string }>(await client.get("/browser-sync"));
    expect(read).toEqual({ revision: 1, updatedAt: c1.updatedAt, data: first });

    // Stored as raw bytes, not as base64 text.
    const [row] = await db.select().from(browserSync).where(eq(browserSync.userId, id));
    expect(Buffer.from(row!.data).equals(Buffer.from(first, "base64"))).toBe(true);

    const second = blob(5000); // > 76 chars of base64: proves the output has no line breaks
    const updated = await json<{ revision: number }>(await client.put("/browser-sync", { baseRevision: 1, data: second }));
    expect(updated.revision).toBe(2);
    expect((await json<{ data: string; revision: number }>(await client.get("/browser-sync"))).data).toBe(second);

    expect((await client.del("/browser-sync")).status).toBe(204);
    expect((await client.get("/browser-sync")).status).toBe(404);
    expect((await client.del("/browser-sync")).status).toBe(204); // idempotent
    expect((await client.put("/browser-sync", { baseRevision: 0, data: first })).status).toBe(200); // re-create starts at 1 again
    expect((await json<{ revision: number }>(await client.get("/browser-sync"))).revision).toBe(1);
  });

  it("answers 409 conflict with the current revision for a stale or wrong base", async () => {
    const { client } = await loggedIn();
    const none = await client.put("/browser-sync", { baseRevision: 3, data: blob(10) });
    expect(none.status).toBe(409);
    expect(await json(none)).toMatchObject({ error: { code: "conflict" }, revision: 0 });

    expect((await client.put("/browser-sync", { baseRevision: 0, data: blob(10) })).status).toBe(200);
    const again = await client.put("/browser-sync", { baseRevision: 0, data: blob(10) });
    expect(again.status).toBe(409);
    const body = await json<{ error: { code: string; message: string }; revision: number }>(again);
    expect(body.error.code).toBe("conflict");
    expect(typeof body.error.message).toBe("string");
    expect(body.revision).toBe(1);

    expect((await client.put("/browser-sync", { baseRevision: 1, data: blob(10) })).status).toBe(200);
    const stale = await client.put("/browser-sync", { baseRevision: 1, data: blob(10) });
    expect([stale.status, (await json<{ revision: number }>(stale)).revision]).toEqual([409, 2]);
  });

  it("lets exactly one of two concurrent writers on the same base win", async () => {
    const { client } = await loggedIn();
    expect((await client.put("/browser-sync", { baseRevision: 0, data: blob(10) })).status).toBe(200);
    const results = await Promise.all(Array.from({ length: 4 }, () => client.put("/browser-sync", { baseRevision: 1, data: blob(64) })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect((await json<{ revision: number }>(await client.get("/browser-sync"))).revision).toBe(2);
  });

  it("is scoped to the user: another user never sees or overwrites it", async () => {
    const { client: alice } = await loggedIn();
    const { client: bob } = await loggedIn();
    const data = blob(32);
    expect((await alice.put("/browser-sync", { baseRevision: 0, data })).status).toBe(200);
    expect((await bob.get("/browser-sync")).status).toBe(404);
    expect((await bob.put("/browser-sync", { baseRevision: 0, data: blob(32) })).status).toBe(200); // bob's own row
    expect((await bob.del("/browser-sync")).status).toBe(204);
    expect((await json<{ data: string }>(await alice.get("/browser-sync"))).data).toBe(data);
  });

  it("stores a full 4 MiB blob and refuses one byte more; bad input is 400", async () => {
    const { client } = await loggedIn();
    const max = blob(BROWSER_SYNC_MAX_BYTES);
    const ok = await client.put("/browser-sync", { baseRevision: 0, data: max });
    expect(ok.status).toBe(200);
    expect((await json<{ data: string }>(await client.get("/browser-sync"))).data).toBe(max);
    const big = await client.put("/browser-sync", { baseRevision: 1, data: blob(BROWSER_SYNC_MAX_BYTES + 1) });
    expect([big.status, await errorCode(big)]).toEqual([413, "payload_too_large"]);
    for (const body of ["not json", '{"baseRevision":1}', '{"baseRevision":1,"data":"@@@@"}', '{"baseRevision":"1","data":"AAAA"}']) {
      const res = await client.put("/browser-sync", body);
      expect([res.status, await errorCode(res)], body).toEqual([400, "invalid_request"]);
    }
    expect((await json<{ revision: number }>(await client.get("/browser-sync"))).revision).toBe(1); // nothing was written
  });

  it("enforces CSRF and the session on unsafe methods", async () => {
    const { client } = await loggedIn();
    expect((await client.put("/browser-sync", { baseRevision: 0, data: blob(8) }, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await client.del("/browser-sync", { "X-Requested-With": "nope" })).status).toBe(403);
    expect((await client.get("/browser-sync")).status).toBe(404); // nothing was written by the rejected PUT
    const anon = new Client();
    expect((await anon.put("/browser-sync", { baseRevision: 0, data: blob(8) })).status).toBe(401);
  });

  it("rate-limits per user (60 per minute over all sessions) with Retry-After", async () => {
    const { client } = await loggedIn();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await client.get("/browser-sync")).status);
    expect(statuses.slice(0, 60).every((s) => s === 404)).toBe(true);
    const limited = await client.get("/browser-sync");
    expect([limited.status, await errorCode(limited)]).toEqual([429, "rate_limited"]);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(statuses[60]).toBe(429);
  });

  it("goes with the account (ON DELETE CASCADE)", async () => {
    const { id, client } = await loggedIn();
    expect((await client.put("/browser-sync", { baseRevision: 0, data: blob(8) })).status).toBe(200);
    await db.delete(users).where(eq(users.id, id));
    expect(await db.select().from(browserSync).where(eq(browserSync.userId, id))).toHaveLength(0);
  });

  it("logs nothing about the blobs", () => {
    expect(logged.join("\n")).not.toMatch(/browser|sync|blob/i);
  });
});
