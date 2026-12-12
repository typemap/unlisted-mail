import { describe, expect, it } from "vitest";
import { app as defaultApp, createApp, MAX_BODY_BYTES } from "./app.js";
import { ApiError } from "./errors.js";
import type { Env } from "./env.js";

const ORIGIN = "http://localhost:5173";
const good = { Origin: ORIGIN, "X-Requested-With": "private-mail" };
const call = (path: string, init?: RequestInit, env: Env = {}, a = defaultApp) =>
  a.request(path, init, env);

describe("health", () => {
  it("is a static 200 with no component status and no version", async () => {
    const res = await call("/api/v1/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("does not touch the database or Stalwart, whatever the bindings say", async () => {
    const env = { DATABASE_URL: "postgresql://user:hunter2secret@127.0.0.1:1/db", STALWART_URL: "http://127.0.0.1:1" };
    const started = performance.now();
    const res = await call("/api/v1/health", undefined, env);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("hunter2secret");
    expect(JSON.parse(text)).toEqual({ status: "ok" });
    expect(performance.now() - started).toBeLessThan(1000); // no connection attempt, no 2 s probe timeout
  });

  it("keeps the detailed check behind a session", async () => {
    const res = await call("/api/v1/health/details");
    expect([401, 503]).toContain(res.status); // 401 with auth configured (integration tests), 503 without any bindings
    expect(await res.text()).not.toContain("checks");
  });
});

describe("security headers", () => {
  for (const [name, path] of [
    ["200", "/api/v1/health"],
    ["404", "/api/v1/nope"],
  ] as const) {
    it(`present on ${name}`, async () => {
      const res = await call(path);
      expect(res.headers.get("content-security-policy")).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(res.headers.get("permissions-policy")).toBeTruthy();
      expect(res.headers.get("strict-transport-security")).toBeTruthy();
      expect(res.headers.get("cache-control")).toBe("no-store");
    });
  }

  it("404 is JSON", async () => {
    const res = await call("/api/v1/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
  });
});

describe("csrf", () => {
  const post = (headers: Record<string, string>) =>
    call("/api/v1/nope", { method: "POST", headers, body: "{}" });

  it("rejects missing Origin", async () => {
    const res = await post({ "X-Requested-With": "private-mail" });
    expect(res.status).toBe(403);
  });
  it("rejects wrong Origin", async () => {
    const res = await post({ ...good, Origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });
  it("rejects missing custom header", async () => {
    const res = await post({ Origin: ORIGIN });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("csrf_header");
  });
  it("accepts valid request (reaches 404 handler)", async () => {
    expect((await post(good)).status).toBe(404);
  });
  it("honours APP_ORIGIN", async () => {
    const env = { APP_ORIGIN: "https://mail.example" };
    const ok = await call(
      "/api/v1/nope",
      {
        method: "DELETE",
        headers: { ...good, Origin: "https://mail.example" },
      },
      env,
    );
    expect(ok.status).toBe(404);
    const bad = await call("/api/v1/nope", { method: "DELETE", headers: good }, env);
    expect(bad.status).toBe(403);
  });
  it("does not apply to GET", async () => {
    expect((await call("/api/v1/nope")).status).toBe(404);
  });
});

describe("body limit", () => {
  it("rejects oversized bodies with 413", async () => {
    const res = await call("/api/v1/nope", {
      method: "POST",
      headers: { ...good, "Content-Length": String(MAX_BODY_BYTES + 1) },
      body: "x".repeat(MAX_BODY_BYTES + 1),
    });
    expect(res.status).toBe(413);
  });
});

describe("error handler", () => {
  it("does not leak 500 error details", async () => {
    const app = createApp((a) => {
      a.get("/boom", () => {
        throw new Error("secret-db-password-leak");
      });
      a.get("/safe", () => {
        throw new ApiError(400, "bad", "Visible message");
      });
    });
    const res = await call("/api/v1/boom", undefined, {}, app);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("secret-db-password-leak");
    expect(JSON.parse(text)).toEqual({
      error: { code: "internal_error", message: "Internal server error" },
    });
    const safe = await call("/api/v1/safe", undefined, {}, app);
    expect(safe.status).toBe(400);
  });
});
