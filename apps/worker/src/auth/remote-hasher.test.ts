// The remote hasher fails CLOSED and never falls back to in-process Argon2.
import { describe, expect, it } from "vitest";
import { PASSWORD_PARAMS, encodePhc, hashPassword, localPasswordHasher, verifyDummyPassword, verifyPassword } from "@pm/auth";
import { ApiError } from "../errors.js";
import { createRemoteHasher, selectPasswordHasher } from "./remote-hasher.js";

const SECRET = "g".repeat(48);
const BASE = "https://mx.example.test";
const FLOOR = { m: 19456, t: 2, p: 1 };
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const code = async (p: Promise<unknown>): Promise<{ status: number; code: string }> => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ApiError);
  return { status: (e as ApiError).status, code: (e as ApiError).code };
};

describe("remote hasher requests", () => {
  it("POSTs JSON with the secret header, redirect manual, to the internal path; answers are used as-is", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const real = await localPasswordHasher.hash("pw-for-verify-0001", FLOOR);
    const h = createRemoteHasher({
      baseUrl: BASE,
      secret: SECRET,
      fetch: async (url, init) => {
        seen.push({ url, init: init ?? {} });
        return url.endsWith("/hash") ? json({ phc: real }) : json({ ok: true });
      },
    });
    expect(await h.hash("pw-for-verify-0001", FLOOR)).toBe(real);
    expect(await h.verify("pw-for-verify-0001", real)).toBe(true);
    expect(seen.map((s) => s.url)).toEqual([`${BASE}/internal/argon2/hash`, `${BASE}/internal/argon2/verify`]);
    for (const s of seen) {
      expect(s.init.method).toBe("POST");
      expect(s.init.redirect).toBe("manual");
      expect(new Headers(s.init.headers).get("X-PM-Gateway")).toBe(SECRET);
    }
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ password: "pw-for-verify-0001", params: FLOOR });
  });

  it("a gateway `false` is a normal mismatch", async () => {
    const h = createRemoteHasher({ baseUrl: BASE, secret: SECRET, fetch: async () => json({ ok: false }) });
    expect(await h.verify("x", encodePhc(PASSWORD_PARAMS, new Uint8Array(16), new Uint8Array(32)))).toBe(false);
  });
});

describe("remote hasher fails closed (hasher_unavailable, 503)", () => {
  const phc = encodePhc(PASSWORD_PARAMS, new Uint8Array(16).fill(1), new Uint8Array(32).fill(2));
  const bad: Record<string, () => Promise<Response>> = {
    "network error": () => Promise.reject(new TypeError("fetch failed")),
    busy: async () => json({ error: "busy" }, 503),
    "404 (wrong secret)": async () => new Response(null, { status: 404 }),
    "redirect": async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    "500": async () => json({ error: "error" }, 500),
    "204": async () => new Response(null, { status: 204 }),
    "not json": async () => new Response("<html>", { status: 200 }),
    "wrong shape": async () => json({ ok: "yes", phc: 5 }),
  };
  for (const [name, f] of Object.entries(bad)) {
    it(`verify and hash: ${name}`, async () => {
      const h = createRemoteHasher({ baseUrl: BASE, secret: SECRET, fetch: f });
      expect(await code(h.verify("x", phc))).toEqual({ status: 503, code: "hasher_unavailable" });
      expect(await code(h.hash("x", FLOOR))).toEqual({ status: 503, code: "hasher_unavailable" });
    });
  }

  it("a timeout (aborted request) is an outage, not a result", async () => {
    const h = createRemoteHasher({
      baseUrl: BASE,
      secret: SECRET,
      timeoutMs: 20,
      fetch: (_url, init) => new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "TimeoutError")))),
    });
    expect(await code(h.verify("x", phc))).toEqual({ status: 503, code: "hasher_unavailable" });
  });

  it("rejects a hash answer whose parameters or format differ from what was requested", async () => {
    const other = encodePhc({ m: 8192, t: 1, p: 1 }, new Uint8Array(16).fill(1), new Uint8Array(32).fill(2));
    for (const answer of [{ phc: other }, { phc: "$argon2id$garbage" }, { phc: encodePhc(FLOOR, new Uint8Array(16), new Uint8Array(16)) }]) {
      const h = createRemoteHasher({ baseUrl: BASE, secret: SECRET, fetch: async () => json(answer) });
      expect(await code(h.hash("x", FLOOR))).toEqual({ status: 503, code: "hasher_unavailable" });
    }
  });

  it("refuses to be built with an insecure URL or an unusable secret", () => {
    expect(() => createRemoteHasher({ baseUrl: "http://mx.example.test", secret: SECRET })).toThrow(ApiError);
    expect(() => createRemoteHasher({ baseUrl: "not a url", secret: SECRET })).toThrow(ApiError);
    expect(() => createRemoteHasher({ baseUrl: BASE, secret: "short" })).toThrow(ApiError);
    expect(() => createRemoteHasher({ baseUrl: "http://127.0.0.1:9", secret: SECRET })).not.toThrow(); // loopback only (tests, local gateway)
  });

  it("flows through the auth helpers unchanged: an outage is never a successful or failed verify", async () => {
    const h = createRemoteHasher({ baseUrl: BASE, secret: SECRET, fetch: () => Promise.reject(new Error("down")) });
    const local = await hashPassword("a long enough password", FLOOR);
    expect(await code(verifyPassword("a long enough password", local, h))).toEqual({ status: 503, code: "hasher_unavailable" });
    expect(await code(verifyDummyPassword("whatever", h))).toEqual({ status: 503, code: "hasher_unavailable" });
    expect(await code(hashPassword("a long enough password", undefined, h))).toEqual({ status: 503, code: "hasher_unavailable" });
  });
});

describe("selectPasswordHasher (PASSWORD_HASHER)", () => {
  it("unset or local -> in-process (undefined)", () => {
    expect(selectPasswordHasher({})).toBeUndefined();
    expect(selectPasswordHasher({ PASSWORD_HASHER: "local" })).toBeUndefined();
  });
  it("gateway needs a URL and a usable secret; unknown values fail closed (no silent local fallback)", () => {
    expect(selectPasswordHasher({ PASSWORD_HASHER: "gateway", STALWART_URL: BASE, STALWART_GATEWAY_SECRET: SECRET })).toBeDefined();
    for (const env of [
      { PASSWORD_HASHER: "gateway" },
      { PASSWORD_HASHER: "gateway", STALWART_URL: BASE },
      { PASSWORD_HASHER: "gateway", STALWART_URL: BASE, STALWART_GATEWAY_SECRET: "short" },
      { PASSWORD_HASHER: "gatewy", STALWART_URL: BASE, STALWART_GATEWAY_SECRET: SECRET },
    ]) {
      expect(() => selectPasswordHasher(env)).toThrow(ApiError);
    }
  });
});
