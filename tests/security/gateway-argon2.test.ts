// The Argon2 endpoints of the VPS gateway (infrastructure/production/gateway.mjs; Argon2id is offloaded there because the
// Workers free plan CPU limit is too small for it). Local only: the real gateway on a
// loopback port with a fake upstream that records everything it receives (it must receive nothing for /internal/argon2/*).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ARGON2_BODY_MAX, argon2Supported, createGateway, createLimiter, isAllowed, parsePhc } from "../../infrastructure/production/gateway.mjs";
import { hashPassword, localPasswordHasher, verifyPassword } from "@pm/auth";
import { createRemoteHasher } from "../../apps/worker/src/auth/remote-hasher.js";
import { ApiError } from "../../apps/worker/src/errors.js";

const SECRET = "s3cret-".padEnd(48, "x");
const FLOOR = { m: 19456, t: 2, p: 1 };
const listen = (s: http.Server): Promise<number> => new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

describe("gateway Argon2 endpoints", () => {
  const upstreamSeen: string[] = [];
  let upstream: http.Server;
  let gw: ReturnType<typeof createGateway>;
  let base = "";

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      upstreamSeen.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(200).end("{}");
    });
    const up = await listen(upstream);
    gw = createGateway({ secret: SECRET, upstreamHost: "127.0.0.1", upstreamPort: up, quiet: true });
    base = `http://127.0.0.1:${await listen(gw)}`;
  });
  afterAll(async () => {
    for (const s of [gw, upstream]) await new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())));
  });

  const post = (path: string, body: unknown, init: { secret?: string | null; type?: string | null; raw?: string } = {}, root = base) => {
    const { secret = SECRET, type = "application/json", raw } = init;
    return fetch(`${root}${path}`, {
      method: "POST",
      headers: { ...(secret === null ? {} : { "X-PM-Gateway": secret }), ...(type === null ? {} : { "Content-Type": type }) },
      body: raw ?? JSON.stringify(body),
    });
  };
  const hash = (password: string, params: unknown = FLOOR) => post("/internal/argon2/hash", { password, params });

  it("runs on a Node with crypto.argon2", () => {
    expect(argon2Supported).toBe(true);
  });

  it("is on the allow-list for POST only, and never forwarded to the upstream", async () => {
    expect(isAllowed("POST", "/internal/argon2/hash")).toBe(true);
    expect(isAllowed("POST", "/internal/argon2/verify")).toBe(true);
    for (const [m, u] of [["GET", "/internal/argon2/hash"], ["PUT", "/internal/argon2/verify"], ["POST", "/internal/argon2/other"], ["POST", "/internal/argon2/hash/"], ["POST", "/internal/"], ["POST", "/internal/argon2/%2e%2e/hash"]] as const) {
      expect(isAllowed(m, u), `${m} ${u}`).toBe(false);
    }
    const before = upstreamSeen.length;
    expect((await hash("a long enough password")).status).toBe(200);
    expect((await post("/internal/argon2/verify", { password: "x", phc: "nope" })).status).toBe(200);
    expect((await fetch(`${base}/internal/argon2/hash`, { headers: { "X-PM-Gateway": SECRET } })).status).toBe(404);
    expect((await post("/internal/argon2/hash?x=1", { password: "x", params: FLOOR })).status).toBe(404); // exact path only, never proxied
    expect(upstreamSeen.length).toBe(before); // nothing reached Stalwart
  });

  it("answers 404 with an empty body without the secret (or with a wrong one), like any other path", async () => {
    for (const secret of [null, "", "wrong", SECRET.slice(1), `${SECRET}x`]) {
      for (const ep of ["hash", "verify"]) {
        const res = await post(`/internal/argon2/${ep}`, { password: "x", params: FLOOR, phc: "x" }, { secret });
        expect(res.status).toBe(404);
        expect(await res.text()).toBe("");
      }
    }
  });

  it("hashes with the requested parameters, a fresh 16-byte salt, and a PHC the Worker-side verifier accepts", async () => {
    const a = (await (await hash("correct horse battery staple", { m: 32768, t: 3, p: 1 })).json()) as { phc: string };
    const b = (await (await hash("correct horse battery staple", { m: 32768, t: 3, p: 1 })).json()) as { phc: string };
    expect(a.phc).toMatch(/^\$argon2id\$v=19\$m=32768,t=3,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(a.phc).not.toBe(b.phc);
    expect(await verifyPassword("correct horse battery staple", a.phc)).toBe(true); // noble verifies what node produced
    expect(await verifyPassword("correct horse battery stapl3", a.phc)).toBe(false);
  });

  it("verifies PHCs produced locally (including a stored low-parameter hash), and rejects wrong passwords", async () => {
    const local = await hashPassword("correct horse battery staple"); // PASSWORD_PARAMS, noble
    const lowParams = await localPasswordHasher.hash("legacy-password-12345", { m: 4096, t: 1, p: 1 }); // below the floor: still verifiable
    const v = async (password: string, phc: string) => ((await (await post("/internal/argon2/verify", { password, phc })).json()) as { ok: boolean }).ok;
    expect(await v("correct horse battery staple", local)).toBe(true);
    expect(await v("correct horse battery stapl3", local)).toBe(false);
    expect(await v("legacy-password-12345", lowParams)).toBe(true);
    expect(await v("legacy-password-12345", "$argon2id$v=19$m=999999999,t=1,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA")).toBe(false); // above the ceiling: refused, nothing allocated
    expect(await v("x", "$argon2i$v=19$m=19456,t=2,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA")).toBe(false);
  });

  it("enforces the parameter bounds server-side (OWASP floor and ceiling)", async () => {
    const refused = [
      { m: 19455, t: 2, p: 1 },
      { m: 19456, t: 1, p: 1 },
      { m: 19456, t: 2, p: 0 },
      { m: 262145, t: 2, p: 1 },
      { m: 19456, t: 13, p: 1 },
      { m: 19456, t: 2, p: 5 },
      { m: 19456.5, t: 2, p: 1 },
      { m: "19456", t: 2, p: 1 },
      {},
      null,
    ];
    for (const p of refused) expect((await hash("a long enough password", p)).status, JSON.stringify(p)).toBe(400);
    expect((await post("/internal/argon2/hash", { password: "a long enough password" })).status).toBe(400); // params are required
    expect((await hash("a long enough password", { m: 19456, t: 2, p: 1 })).status).toBe(200);
    expect((await hash("a long enough password", { m: 19456, t: 12, p: 4 })).status).toBe(200);
  }, 30_000);

  it("validates the body: type, size cap, shape", async () => {
    expect((await post("/internal/argon2/hash", {}, { type: "text/plain", raw: "{}" })).status).toBe(415);
    expect((await post("/internal/argon2/hash", {}, { type: null, raw: "{}" })).status).toBe(415);
    expect((await post("/internal/argon2/hash", null, { raw: "not json" })).status).toBe(400);
    expect((await post("/internal/argon2/hash", null, { raw: "[1,2]" })).status).toBe(400);
    expect((await post("/internal/argon2/hash", { password: 5, params: FLOOR })).status).toBe(400);
    expect((await post("/internal/argon2/hash", { password: "x".repeat(4097), params: FLOOR })).status).toBe(400);
    expect((await post("/internal/argon2/hash", { password: "x".repeat(ARGON2_BODY_MAX), params: FLOOR })).status).toBe(413);
    expect((await post("/internal/argon2/verify", { password: "x", phc: 5 })).status).toBe(200); // malformed stored hash == mismatch, no work
  });

  it("never logs or echoes the password or the PHC", async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      const noisy = createGateway({ secret: SECRET, upstreamHost: "127.0.0.1", upstreamPort: 1 });
      const port = await listen(noisy);
      await post("/internal/argon2/hash", { password: "TopSecretPassword-123", params: { m: 1, t: 1, p: 1 } }, {}, `http://127.0.0.1:${port}`);
      await post("/internal/argon2/hash", { password: "TopSecretPassword-123", params: FLOOR }, { secret: "wrong" }, `http://127.0.0.1:${port}`);
      await new Promise<void>((r) => (noisy.closeAllConnections(), noisy.close(() => r())));
    } finally {
      console.log = orig;
    }
    expect(lines.join("\n")).not.toContain("TopSecretPassword");
  });

  it("round trip through the Worker's remote hasher against the real gateway (hash remote -> verify local, hash local -> verify remote)", async () => {
    const remote = createRemoteHasher({ baseUrl: base, secret: SECRET });
    const phc = await hashPassword("Ｒound-trip-password-1", FLOOR, remote); // NFKC happens in the Worker before the call
    expect(parsePhc(phc)?.params).toEqual(FLOOR);
    expect(await verifyPassword("Round-trip-password-1", phc)).toBe(true); // local verifies the remote hash
    expect(await verifyPassword("Round-trip-password-1", phc, remote)).toBe(true);
    expect(await verifyPassword("Round-trip-password-2", phc, remote)).toBe(false);
    const local = await hashPassword("Round-trip-password-1", FLOOR);
    expect(await verifyPassword("Round-trip-password-1", local, remote)).toBe(true); // remote verifies the local hash
  });

  it("a wrong secret in the Worker makes the remote hasher fail closed (404 -> hasher_unavailable)", async () => {
    const remote = createRemoteHasher({ baseUrl: base, secret: "w".repeat(48) });
    const local = await hashPassword("Round-trip-password-1", FLOOR);
    await expect(verifyPassword("Round-trip-password-1", local, remote)).rejects.toMatchObject({ status: 503, code: "hasher_unavailable" });
    await expect(verifyPassword("Round-trip-password-1", local, remote)).rejects.toBeInstanceOf(ApiError);
  });

  it("refuses with 503 busy when the queue is full, and recovers", async () => {
    const tight = createGateway({ secret: SECRET, upstreamHost: "127.0.0.1", upstreamPort: 1, quiet: true, argon2: { maxConcurrent: 1, maxQueue: 1, queueWaitMs: 10_000 } });
    const root = `http://127.0.0.1:${await listen(tight)}`;
    try {
      const heavy = { m: 65536, t: 4, p: 1 }; // keeps the single slot busy for a moment
      const statuses = (await Promise.all(Array.from({ length: 5 }, () => post("/internal/argon2/hash", { password: "a long enough password", params: heavy }, {}, root)))).map((r) => r.status);
      expect(statuses.filter((s) => s === 200).length).toBeGreaterThanOrEqual(2); // one running + one queued
      expect(statuses.filter((s) => s === 503).length).toBeGreaterThanOrEqual(1);
      expect(statuses.every((s) => s === 200 || s === 503)).toBe(true);
      expect(tight.stats["argon2_busy"]).toBeGreaterThanOrEqual(1);
      expect((await post("/internal/argon2/hash", { password: "a long enough password", params: FLOOR }, {}, root)).status).toBe(200); // recovered
      expect(tight.limiter.inFlight).toBe(0);
      expect(tight.limiter.queued).toBe(0);
    } finally {
      await new Promise<void>((r) => (tight.closeAllConnections(), tight.close(() => r())));
    }
  }, 60_000);

  it("a job past its deadline answers 503 and frees its slot", async () => {
    const slow = createGateway({ secret: SECRET, upstreamHost: "127.0.0.1", upstreamPort: 1, quiet: true, argon2JobTimeoutMs: 1, argon2: { maxConcurrent: 1 } });
    const root = `http://127.0.0.1:${await listen(slow)}`;
    try {
      const res = await post("/internal/argon2/hash", { password: "a long enough password", params: { m: 131072, t: 6, p: 1 } }, {}, root);
      expect(res.status).toBe(503);
      expect(slow.stats["argon2_timeout"]).toBe(1);
      expect(slow.limiter.inFlight).toBe(0);
    } finally {
      await new Promise<void>((r) => (slow.closeAllConnections(), slow.close(() => r())));
    }
  }, 30_000);
});

describe("createLimiter", () => {
  it("caps concurrency and memory, queues FIFO, times out waiters, and ignores double release", async () => {
    const l = createLimiter({ maxConcurrent: 2, maxQueue: 1, memBudgetKiB: 100, queueWaitMs: 30 });
    const r1 = (await l.acquire(60)) as () => void;
    expect(r1).toBeTypeOf("function");
    const pending = l.acquire(60); // memory budget (60+60 > 100): waits
    expect(l.queued).toBe(1);
    expect(await l.acquire(1)).toBeNull(); // queue full
    r1();
    r1(); // double release is harmless
    const r2 = (await pending) as () => void;
    expect(r2).toBeTypeOf("function");
    expect(l.inFlight).toBe(1);
    const waiter = l.acquire(60);
    expect(await waiter).toBeNull(); // timed out in the queue
    expect(l.queued).toBe(0);
    r2();
    expect(l.inFlight).toBe(0);
  });
});
