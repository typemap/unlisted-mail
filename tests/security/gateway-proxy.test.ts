// The VPS gateway (infrastructure/production/gateway.mjs) that guards Stalwart's HTTP behind a shared secret. Pure local test: a fake Stalwart upstream and the
// real gateway on loopback ports; no database, no network beyond 127.0.0.1.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGateway, isAllowed, secretsEqual, MIN_SECRET_LENGTH } from "../../infrastructure/production/gateway.mjs";
import crypto from "node:crypto";

const SECRET = "s3cret-".padEnd(48, "x");
interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

describe("production gateway", () => {
  const seen: Seen[] = [];
  let upstream: http.Server;
  let gw: ReturnType<typeof createGateway>;
  let small: ReturnType<typeof createGateway>;
  let base = "";
  let smallBase = "";
  const listen = (s: http.Server): Promise<number> => new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString() });
        if (req.url?.startsWith("/jmap/eventsource/")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("event: ping\ndata: {}\n\n");
          setTimeout(() => res.end(), 400);
          return;
        }
        res.writeHead(200, { "content-type": "application/json", "x-upstream": "yes", "set-cookie": "a=b" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const up = await listen(upstream);
    gw = createGateway({ secret: SECRET, upstreamHost: "127.0.0.1", upstreamPort: up, quiet: true });
    small = createGateway({ secret: SECRET, upstreamHost: "127.0.0.1", upstreamPort: up, maxBodyBytes: 1000, quiet: true });
    base = `http://127.0.0.1:${await listen(gw)}`;
    smallBase = `http://127.0.0.1:${await listen(small)}`;
  });
  afterAll(async () => {
    for (const s of [gw, small, upstream]) await new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())));
  });

  const call = (path: string, init: RequestInit & { secret?: string | null } = {}, root = base) => {
    const { secret = SECRET, headers, ...rest } = init;
    return fetch(`${root}${path}`, { ...rest, headers: { ...(secret === null ? {} : { "X-PM-Gateway": secret }), ...(headers as Record<string, string> | undefined) } });
  };
  const hitsBefore = () => seen.length;

  it("refuses to start with a short secret", () => {
    expect(() => createGateway({ secret: "x".repeat(MIN_SECRET_LENGTH - 1), upstreamHost: "h", upstreamPort: 1 })).toThrow();
    expect(() => createGateway({ secret: "", upstreamHost: "h", upstreamPort: 1 })).toThrow();
  });

  it("answers an identical empty 404 for a missing/wrong secret, for allowed and unknown paths alike, and never reaches Stalwart", async () => {
    const n = hitsBefore();
    const wrong = [null, "", "wrong", SECRET.slice(0, -1), `${SECRET}x`, SECRET.toUpperCase()];
    for (const secret of wrong) {
      for (const path of ["/jmap/session", "/admin", "/healthz/live", "/"]) {
        const r = await call(path, { secret });
        expect(r.status, `${secret} ${path}`).toBe(404);
        expect(await r.text()).toBe("");
        expect(r.headers.get("x-upstream")).toBeNull();
      }
    }
    expect(seen.length).toBe(n);
    expect(gw.stats["no_secret"]).toBeGreaterThanOrEqual(wrong.length * 4);
  });

  it("a repeated secret header is not accepted", async () => {
    const r = await new Promise<number>((resolve, reject) => {
      const u = new URL(`${base}/jmap/session`);
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, headers: { "x-pm-gateway": [SECRET, SECRET] } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      req.on("error", reject);
      req.end();
    });
    expect(r).toBe(404);
  });

  it("with the right secret, everything outside the Worker's allow-list is still 404 (web admin, management REST, login, well-known, traversal)", async () => {
    const n = hitsBefore();
    const blocked: [string, string][] = [
      ["GET", "/"],
      ["GET", "/admin"],
      ["GET", "/admin/"],
      ["GET", "/account"],
      ["GET", "/login"],
      ["POST", "/login"],
      ["GET", "/api/principal"],
      ["POST", "/api/oauth"],
      ["GET", "/.well-known/jmap"],
      ["GET", "/.well-known/acme-challenge/x"],
      ["GET", "/auth/token"],
      ["GET", "/metrics"],
      ["GET", "/jmap/"],
      ["POST", "/jmap/session"],
      ["POST", "/jmap"],
      ["GET", "/jmap/upload/acc/"],
      ["POST", "/jmap/eventsource/"],
      ["GET", "/jmap/download/a/b"],
      ["GET", "/jmap/download/a/b/c/d"],
      ["GET", "/jmap/%2e%2e/admin"],
      ["GET", "/jmap/download/a/%2e%2e/c"],
      ["GET", "/jmap/download/a/../c"],
      ["GET", "/jmap/download/a/b/%2E%2E"],
      ["GET", "/jmap/session/../../admin"],
      ["GET", "//admin"],
      ["GET", "/healthz/live/"],
      ["GET", "/healthz/ready"],
      ["DELETE", "/jmap/"],
      ["PUT", "/jmap/"],
    ];
    for (const [method, path] of blocked) {
      const r = await fetch(`${base}${path}`, { method, headers: { "X-PM-Gateway": SECRET }, ...(method === "POST" ? { body: "{}" } : {}) });
      expect(r.status, `${method} ${path}`).toBe(404);
    }
    expect(seen.length, "nothing blocked reached Stalwart").toBe(n);
  });

  it("isAllowed rejects malformed targets", () => {
    for (const u of ["jmap/session", "/jmap/session#x", "/jmap\\session", "/jmap/%00", "/jmap/%zz", "/jmap/download/%2e/b/c", "", "/jmap/upload/%5c/"]) expect(isAllowed("GET", u), u).toBe(false);
    expect(isAllowed("GET", "/jmap/session?x=1")).toBe(true);
    expect(isAllowed("GET", "/jmap/download/acc1/blob-1/mail%2Fname.txt?accept=application%2Foctet-stream")).toBe(true);
  });

  it("forwards the Worker's calls: JMAP POST, upload, download, session, health; strips the gateway and proxy headers, keeps Authorization", async () => {
    const n = hitsBefore();
    const jmap = await call("/jmap/", { method: "POST", body: '{"using":[]}', headers: { authorization: "Bearer provisioning-key", "content-type": "application/json", "x-forwarded-for": "6.6.6.6", via: "evil" } });
    expect(jmap.status).toBe(200);
    expect(jmap.headers.get("x-upstream")).toBe("yes");
    expect(await jmap.json()).toEqual({ ok: true });
    expect((await call("/jmap/session", { headers: { authorization: "Basic abc" } })).status).toBe(200);
    expect((await call("/jmap/upload/acc1/", { method: "POST", body: "raw-bytes", headers: { "content-type": "message/rfc822" } })).status).toBe(200);
    expect((await call("/jmap/download/acc1/blob-1/m.eml?accept=application%2Foctet-stream")).status).toBe(200);
    expect((await call("/healthz/live")).status).toBe(200);
    const got = seen.slice(n);
    expect(got.map((s) => `${s.method} ${s.url}`)).toEqual([
      "POST /jmap/",
      "GET /jmap/session",
      "POST /jmap/upload/acc1/",
      "GET /jmap/download/acc1/blob-1/m.eml?accept=application%2Foctet-stream",
      "GET /healthz/live",
    ]);
    expect(got[0]?.body).toBe('{"using":[]}');
    expect(got[0]?.headers["authorization"]).toBe("Bearer provisioning-key");
    expect(got[2]?.body).toBe("raw-bytes");
    for (const s of got) {
      expect(s.headers["x-pm-gateway"], "the secret never travels on to Stalwart").toBeUndefined();
      expect(s.headers["x-forwarded-for"]).toBeUndefined();
      expect(s.headers["via"]).toBeUndefined();
    }
  });

  it("streams the SSE endpoint without buffering", async () => {
    const t0 = Date.now();
    const r = await call("/jmap/eventsource/?types=*&closeafter=no&ping=30");
    expect(r.status).toBe(200);
    const reader = (r.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("event: ping");
    expect(Date.now() - t0, "first chunk arrives before the upstream finishes").toBeLessThan(350);
    await reader.cancel();
  });

  it("caps request bodies (declared and streamed) and reports an unreachable Stalwart as 502", async () => {
    const n = hitsBefore();
    const big = "x".repeat(5000);
    expect((await call("/jmap/upload/acc1/", { method: "POST", body: big }, smallBase)).status).toBe(413);
    expect(seen.length).toBe(n);
    const dead = createGateway({ secret: SECRET, upstreamHost: "127.0.0.1", upstreamPort: 1, quiet: true });
    const port = await listen(dead);
    try {
      expect((await call("/jmap/session", {}, `http://127.0.0.1:${port}`)).status).toBe(502);
    } finally {
      dead.closeAllConnections();
      dead.close();
    }
  });

  it("serves its own health probe on loopback without the secret (Docker healthcheck), and nothing else", async () => {
    const ok = await fetch(`${base}/__gw/health`);
    expect(ok.status).toBe(200);
    expect((await fetch(`${base}/__gw/other`)).status).toBe(404);
  });

  it("secretsEqual compares values of any length without throwing", () => {
    const d = crypto.createHash("sha256").update(SECRET).digest();
    expect(secretsEqual(SECRET, d)).toBe(true);
    expect(secretsEqual("", d)).toBe(false);
    expect(secretsEqual(undefined, d)).toBe(false);
    expect(secretsEqual(SECRET + SECRET, d)).toBe(false);
  });
});
