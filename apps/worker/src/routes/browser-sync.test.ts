// Unit tests of the browser sync routes that are decided before any database work: authentication, CSRF, the
// path-scoped body limit, and body validation. Storage (create/read/update/conflict/delete, rate limit) needs Neon and
// lives in tests/integration/browser-sync.test.ts.
import { describe, expect, it } from "vitest";
import { createApp, MAX_BODY_BYTES } from "../app.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import { BROWSER_SYNC_BODY_BYTES, BROWSER_SYNC_MAX_BYTES, parseBrowserSyncBody } from "./browser-sync.js";

const ORIGIN = "http://localhost:5173";
const good = { Origin: ORIGIN, "X-Requested-With": "private-mail", "Content-Type": "application/json" };
const env: Env = {
  DATABASE_URL: "postgresql://user:pw@127.0.0.1:1/db", // never connected to: every case below fails before a query
  SESSION_SECRET: "unit-test-session-secret-0123456789abcdef",
  CREDENTIAL_WRAP_KEY: Buffer.alloc(32, 7).toString("base64"),
  APP_ORIGIN: ORIGIN,
};
const app = createApp();
const call = (method: string, headers: Record<string, string> = {}, body?: string) =>
  app.request("/api/v1/browser-sync", { method, headers, ...(body !== undefined ? { body } : {}) }, env);
const errorCode = async (res: Response): Promise<string> => ((await res.json()) as { error: { code: string } }).error.code;

/** Base64 of `n` zero bytes. */
const b64 = (n: number): string => Buffer.alloc(n).toString("base64");

function thrown(fn: () => unknown): { status: number; code: string } {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApiError) return { status: e.status, code: e.code };
    throw e;
  }
  throw new Error("expected an ApiError");
}

describe("browser sync: authentication and CSRF", () => {
  it("answers 401 without a session on every method", async () => {
    expect((await call("GET")).status).toBe(401);
    expect((await call("PUT", good, JSON.stringify({ baseRevision: 0, data: "AAAA" }))).status).toBe(401);
    expect((await call("DELETE", good)).status).toBe(401);
    const res = await call("GET", { Cookie: "__Host-pm_session=not-a-real-token" });
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("unauthenticated");
  });

  it("enforces CSRF on PUT and DELETE before authentication", async () => {
    for (const method of ["PUT", "DELETE"]) {
      const noOrigin = await call(method, { "X-Requested-With": "private-mail" }, "{}");
      expect([noOrigin.status, await errorCode(noOrigin)]).toEqual([403, "csrf_origin"]);
      const evil = await call(method, { ...good, Origin: "https://evil.example" }, "{}");
      expect([evil.status, await errorCode(evil)]).toEqual([403, "csrf_origin"]);
      const noHeader = await call(method, { Origin: ORIGIN }, "{}");
      expect([noHeader.status, await errorCode(noHeader)]).toEqual([403, "csrf_header"]);
    }
  });

  it("does not apply CSRF to GET (reaches the session check)", async () => {
    expect((await call("GET", { Origin: "https://evil.example" })).status).toBe(401);
  });
});

describe("browser sync: body limit", () => {
  it("fits a maximal blob plus JSON overhead, and only on this path", () => {
    const maximal = JSON.stringify({ baseRevision: 2_147_483_646, data: b64(BROWSER_SYNC_MAX_BYTES) });
    expect(maximal.length).toBeLessThanOrEqual(BROWSER_SYNC_BODY_BYTES);
    expect(BROWSER_SYNC_BODY_BYTES).toBeLessThan(6 * 1024 * 1024);
  });

  it("accepts a 3 MiB body on /browser-sync (reaches the session check, not the 1 MiB default limit)", async () => {
    const body = JSON.stringify({ baseRevision: 0, data: b64(3 * 1024 * 1024) });
    expect(body.length).toBeGreaterThan(MAX_BODY_BYTES);
    const res = await call("PUT", { ...good, "Content-Length": String(body.length) }, body);
    expect(res.status).toBe(401);
  });

  it("rejects a body over the raised limit with 413 payload_too_large", async () => {
    const body = "x".repeat(BROWSER_SYNC_BODY_BYTES + 1);
    const res = await call("PUT", { ...good, "Content-Length": String(body.length) }, body);
    expect([res.status, await errorCode(res)]).toEqual([413, "payload_too_large"]);
  });

  it("keeps the default limit for other paths", async () => {
    const body = "x".repeat(MAX_BODY_BYTES + 1);
    const res = await app.request("/api/v1/sessions", { method: "POST", headers: { ...good, "Content-Length": String(body.length) }, body }, env);
    expect(res.status).toBe(413);
    const trailing = await app.request("/api/v1/browser-sync/", { method: "PUT", headers: { ...good, "Content-Length": String(body.length) }, body }, env);
    expect(trailing.status).toBe(413);
  });
});

describe("browser sync: body validation", () => {
  it("accepts standard padded base64 and any revision in range", () => {
    expect(parseBrowserSyncBody({ baseRevision: 0, data: "AAAA" })).toEqual({ baseRevision: 0, data: "AAAA" });
    expect(parseBrowserSyncBody({ baseRevision: 7, data: "QQ==" }).baseRevision).toBe(7);
    expect(parseBrowserSyncBody({ baseRevision: 1, data: "QUI=" }).data).toBe("QUI=");
    expect(parseBrowserSyncBody({ baseRevision: 1, data: "+/+/" }).data).toBe("+/+/");
  });

  it("rejects wrong types, missing or unknown keys with 400 invalid_request", () => {
    const bad: unknown[] = [
      null,
      [],
      "AAAA",
      {},
      { data: "AAAA" },
      { baseRevision: 0 },
      { baseRevision: "0", data: "AAAA" },
      { baseRevision: -1, data: "AAAA" },
      { baseRevision: 1.5, data: "AAAA" },
      { baseRevision: 2_147_483_647, data: "AAAA" },
      { baseRevision: 0, data: 1234 },
      { baseRevision: 0, data: ["AAAA"] },
      { baseRevision: 0, data: "AAAA", extra: true },
    ];
    for (const body of bad) expect(thrown(() => parseBrowserSyncBody(body)), JSON.stringify(body)).toEqual({ status: 400, code: "invalid_request" });
  });

  it("rejects invalid base64 (alphabet, length, padding, url-safe, whitespace, empty) with 400", () => {
    for (const data of ["", "A", "AAA", "AAAAA", "A===", "====", "AA=A", "AAA-", "AAA_", "AA AA", "AAAA\n", "QQ==QQ==", "@@@@"]) {
      expect(thrown(() => parseBrowserSyncBody({ baseRevision: 0, data })), JSON.stringify(data)).toEqual({ status: 400, code: "invalid_request" });
    }
  });

  it("accepts exactly 4 MiB decoded and rejects anything larger with 413 payload_too_large", () => {
    expect(parseBrowserSyncBody({ baseRevision: 0, data: b64(BROWSER_SYNC_MAX_BYTES) }).baseRevision).toBe(0);
    expect(thrown(() => parseBrowserSyncBody({ baseRevision: 0, data: b64(BROWSER_SYNC_MAX_BYTES + 1) }))).toEqual({ status: 413, code: "payload_too_large" });
    expect(thrown(() => parseBrowserSyncBody({ baseRevision: 0, data: b64(BROWSER_SYNC_MAX_BYTES + 3) }))).toEqual({ status: 413, code: "payload_too_large" });
  });
});
