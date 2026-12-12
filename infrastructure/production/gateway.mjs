#!/usr/bin/env node
// Gateway: the only thing between Caddy (public TLS on mx.example.net:443) and Stalwart's HTTP listener.
// No dependencies (node:24, built-in crypto.argon2). Rules, in order, for EVERY request:
//   1. the shared secret header `X-PM-Gateway` must match, compared in constant time (SHA-256 digests through
//      crypto.timingSafeEqual, so neither value nor length leaks through timing). A miss is answered 404 with an empty
//      body, identical to "no such path": an internet scanner learns nothing about what lives behind this host;
//   2. method + path must match the small allow-list the Worker actually uses. Everything else (web admin, /api,
//      /account, /login, /.well-known, /oauth ...) is 404 even WITH the secret;
//   3. POST /internal/argon2/{hash,verify} are answered HERE and never forwarded: the Worker's Argon2id work runs on this
//      host because the Cloudflare free plan allows 10 ms CPU per request, too little for Argon2id. See the argon2 section below;
//   4. any other request is streamed to Stalwart without the gateway header and without proxy headers; bodies are capped.
// Stalwart's own API key (Authorization header, set by the Worker) is the second, independent factor and is passed through.
// Nothing about a request (URL, headers, body) is ever logged; denials are counted by reason only.
import crypto from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

export const GATEWAY_HEADER = "x-pm-gateway";
export const MIN_SECRET_LENGTH = 32;

// The Worker's whole Stalwart surface (packages/mail: transport, blobs, eventsource) plus the liveness probe.
const SEG = "[^/?#\\\\]+";
const ALLOWED = [
  { method: "GET", re: /^\/healthz\/live$/ },
  { method: "GET", re: /^\/jmap\/session$/ },
  { method: "POST", re: /^\/jmap\/$/ },
  { method: "POST", re: new RegExp(`^/jmap/upload/${SEG}/$`) },
  { method: "GET", re: new RegExp(`^/jmap/download/${SEG}/${SEG}/${SEG}$`) },
  { method: "GET", re: /^\/jmap\/eventsource\/$/ },
];

const INTERNAL_ARGON2 = new Set(["/internal/argon2/hash", "/internal/argon2/verify"]);

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection"]);
const STRIP_REQUEST = new Set([...HOP_BY_HOP, GATEWAY_HEADER, "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "via"]);

/** Constant-time comparison of two strings of any length. */
export function secretsEqual(candidate, expectedDigest) {
  const digest = crypto.createHash("sha256").update(typeof candidate === "string" ? candidate : "").digest();
  return crypto.timingSafeEqual(digest, expectedDigest);
}

/** True when the request target is on the allow-list. `rawUrl` is the request target exactly as received. */
export function isAllowed(method, rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/") || rawUrl.startsWith("//")) return false;
  const q = rawUrl.indexOf("?");
  const pathname = q === -1 ? rawUrl : rawUrl.slice(0, q);
  if (pathname.includes("\\") || pathname.includes("\0") || pathname.includes("#")) return false;
  const segments = pathname.split("/").slice(1);
  for (const seg of segments) {
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return false;
    }
    if (decoded === "." || decoded === ".." || decoded.includes("\0") || decoded.includes("\\")) return false;
  }
  // The internal endpoints are exact paths: a query string is not accepted (and they are never proxied, see createGateway).
  if (INTERNAL_ARGON2.has(pathname)) return method === "POST" && rawUrl === pathname;
  return ALLOWED.some((r) => r.method === method && r.re.test(pathname));
}

// ---- argon2 -----------------------------------------------------------------------------------------------
// The Worker sends the NFKC-normalized password; this host does only the memory-hard derivation. PHC format is byte-identical
// to packages/auth/src/password.ts (unpadded standard base64, v=19). Nothing here is ever logged except counters.
export const ARGON2_FLOOR = { m: 19456, t: 2, p: 1 }; // OWASP minimum: never hash below it
export const ARGON2_CEIL = { m: 262144, t: 12, p: 4 };
export const ARGON2_BODY_MAX = 8 * 1024; // 1024 characters of password is at most 4 KiB of UTF-8, plus JSON escaping
const SALT_BYTES = 16;
const TAG_BYTES = 32;
const argon2Async = typeof crypto.argon2 === "function" ? promisify(crypto.argon2) : null;
export const argon2Supported = argon2Async !== null;

const b64 = (buf) => Buffer.from(buf).toString("base64").replace(/=+$/, "");
const PHC_RE = /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,3}),p=(\d{1,3})\$([A-Za-z0-9+/]{11,})\$([A-Za-z0-9+/]{22,})$/;

/** Same acceptance rules as parsePhc in packages/auth (upper bounds protect against a corrupted row; no floor on verify). */
export function parsePhc(phc) {
  const m = typeof phc === "string" && phc.length <= 512 ? PHC_RE.exec(phc) : null;
  if (!m) return null;
  const params = { m: Number(m[1]), t: Number(m[2]), p: Number(m[3]) };
  if (params.m < 8 * params.p || params.m > ARGON2_CEIL.m || params.t < 1 || params.t > ARGON2_CEIL.t || params.p < 1 || params.p > ARGON2_CEIL.p) return null;
  const salt = Buffer.from(m[4], "base64");
  const hash = Buffer.from(m[5], "base64");
  if (salt.length < 8 || hash.length < 16 || hash.length > 128) return null;
  return { params, salt, hash };
}

const deriveRaw = (password, salt, params, tagLength) =>
  argon2Async("argon2id", { message: Buffer.from(password, "utf8"), nonce: salt, memory: params.m, passes: params.t, parallelism: params.p, tagLength });

/**
 * Bounded concurrency: at most `maxConcurrent` jobs and `memBudgetKiB` of Argon2 memory in flight, `maxQueue` waiting for at
 * most `queueWaitMs`. Anything beyond is refused at once (503 busy) so the Worker fails closed quickly instead of piling up.
 */
export function createLimiter({ maxConcurrent = 4, maxQueue = 8, memBudgetKiB = 262144, queueWaitMs = 5_000 } = {}) {
  let running = 0;
  let mem = 0;
  const waiters = [];
  const fits = (kib) => running < maxConcurrent && (running === 0 || mem + kib <= memBudgetKiB);
  const take = (kib) => {
    running++;
    mem += kib;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      running--;
      mem -= kib;
      pump();
    };
  };
  function pump() {
    while (waiters.length > 0 && fits(waiters[0].kib)) {
      const w = waiters.shift();
      clearTimeout(w.timer);
      w.resolve(take(w.kib));
    }
  }
  return {
    /** Resolves a release function, or null when busy. */
    acquire(kib) {
      if (waiters.length === 0 && fits(kib)) return Promise.resolve(take(kib));
      if (waiters.length >= maxQueue) return Promise.resolve(null);
      return new Promise((resolve) => {
        const w = {
          kib,
          resolve,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1);
            resolve(null);
          }, queueWaitMs),
        };
        waiters.push(w);
      });
    },
    get inFlight() {
      return running;
    },
    get queued() {
      return waiters.length;
    },
  };
}

const sendJson = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store" });
  res.end(text);
};

/** Reads a JSON object body up to `max` bytes; resolves undefined (after answering) on any problem. */
function readJson(req, res, max) {
  return new Promise((resolve) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > max) {
      sendJson(res, 413, { error: "too_large" });
      req.resume();
      return resolve(undefined);
    }
    const chunks = [];
    let size = 0;
    let over = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > max) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on("error", () => resolve(undefined));
    req.on("end", () => {
      if (over) {
        sendJson(res, 413, { error: "too_large" });
        return resolve(undefined);
      }
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("shape");
        resolve(v);
      } catch {
        sendJson(res, 400, { error: "bad_request" });
        resolve(undefined);
      }
    });
  });
}

const isInt = (n) => Number.isInteger(n);
const bump = (stats, k) => {
  stats[k] = (stats[k] ?? 0) + 1;
};

/** Runs `job` under the limiter and a deadline; answers 503 busy / 500. The slot is released at the deadline even if the job hangs. */
async function runLimited(res, limiter, kib, jobTimeoutMs, stats, job) {
  const release = await limiter.acquire(kib);
  if (!release) {
    bump(stats, "argon2_busy");
    return sendJson(res, 503, { error: "busy" });
  }
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), jobTimeoutMs);
    });
    const result = await Promise.race([job(), deadline]);
    return sendJson(res, 200, result);
  } catch (e) {
    const timedOut = e instanceof Error && e.message === "timeout";
    bump(stats, timedOut ? "argon2_timeout" : "argon2_error");
    return sendJson(res, timedOut ? 503 : 500, { error: timedOut ? "busy" : "error" });
  } finally {
    clearTimeout(timer);
    release();
  }
}

async function handleArgon2(req, res, limiter, opts, stats) {
  if (!argon2Async) {
    req.resume();
    return sendJson(res, 503, { error: "unsupported" });
  }
  const ct = req.headers["content-type"];
  if (typeof ct !== "string" || !ct.toLowerCase().startsWith("application/json")) {
    req.resume();
    return sendJson(res, 415, { error: "bad_request" });
  }
  const body = await readJson(req, res, ARGON2_BODY_MAX);
  if (!body) return;
  const jobTimeoutMs = opts.argon2JobTimeoutMs ?? 15_000;
  if (typeof body.password !== "string" || Buffer.byteLength(body.password, "utf8") > 4096) return sendJson(res, 400, { error: "bad_request" });

  if (req.url === "/internal/argon2/hash") {
    const params = body.params;
    if (params === null || typeof params !== "object") return sendJson(res, 400, { error: "bad_request" });
    const { m, t, p } = params;
    if (![m, t, p].every(isInt) || m < ARGON2_FLOOR.m || t < ARGON2_FLOOR.t || p < ARGON2_FLOOR.p || m > ARGON2_CEIL.m || t > ARGON2_CEIL.t || p > ARGON2_CEIL.p) {
      return sendJson(res, 400, { error: "bad_params" });
    }
    return runLimited(res, limiter, m, jobTimeoutMs, stats, async () => {
      const salt = crypto.randomBytes(SALT_BYTES);
      const tag = await deriveRaw(body.password, salt, { m, t, p }, TAG_BYTES);
      return { phc: `$argon2id$v=19$m=${m},t=${t},p=${p}$${b64(salt)}$${b64(tag)}` };
    });
  }

  const parsed = typeof body.phc === "string" ? parsePhc(body.phc) : null;
  if (!parsed) return sendJson(res, 200, { ok: false }); // malformed stored hash: same answer as the in-process verifier, no work done
  return runLimited(res, limiter, parsed.params.m, jobTimeoutMs, stats, async () => {
    const tag = await deriveRaw(body.password, parsed.salt, parsed.params, parsed.hash.length);
    return { ok: crypto.timingSafeEqual(tag, parsed.hash) };
  });
}

function deny(res, reason, stats, quiet) {
  stats[reason] = (stats[reason] ?? 0) + 1;
  if (!quiet) console.log(JSON.stringify({ event: "denied", reason, count: stats[reason] }));
  res.writeHead(404, { "content-length": "0", "cache-control": "no-store" });
  res.end();
}

/**
 * @param {{ secret: string, upstreamHost: string, upstreamPort: number, maxBodyBytes?: number, idleTimeoutMs?: number, quiet?: boolean, argon2?: { maxConcurrent?: number, maxQueue?: number, memBudgetKiB?: number, queueWaitMs?: number }, argon2JobTimeoutMs?: number }} opts
 */
export function createGateway(opts) {
  if (typeof opts.secret !== "string" || opts.secret.length < MIN_SECRET_LENGTH) throw new Error(`gateway secret must be at least ${MIN_SECRET_LENGTH} characters`);
  const expected = crypto.createHash("sha256").update(opts.secret).digest();
  const maxBody = opts.maxBodyBytes ?? 64 * 1024 * 1024;
  const idleMs = opts.idleTimeoutMs ?? 120_000;
  const stats = {};
  const limiter = createLimiter(opts.argon2);

  const server = http.createServer((req, res) => {
    const remote = req.socket.remoteAddress ?? "";
    if (req.url === "/__gw/health" && (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1")) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    const header = req.headers[GATEWAY_HEADER];
    // A repeated header arrives as an array (or a comma-joined string): never acceptable.
    if (!secretsEqual(typeof header === "string" ? header : undefined, expected)) return deny(res, "no_secret", stats, opts.quiet);
    if (!isAllowed(req.method ?? "", req.url ?? "")) return deny(res, "not_allowed", stats, opts.quiet);

    // Answered here, never forwarded (isAllowed above only admits the exact path; query strings are not accepted).
    if (req.method === "POST" && INTERNAL_ARGON2.has(req.url ?? "")) {
      handleArgon2(req, res, limiter, opts, stats).catch(() => {
        bump(stats, "argon2_error");
        if (!res.headersSent) sendJson(res, 500, { error: "error" });
        else res.destroy();
      });
      return;
    }

    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBody) {
      res.writeHead(413, { "content-length": "0" });
      res.end();
      req.resume();
      return;
    }

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!STRIP_REQUEST.has(k) && v !== undefined) headers[k] = v;
    const up = http.request({ host: opts.upstreamHost, port: opts.upstreamPort, method: req.method, path: req.url, headers, timeout: idleMs });
    let sent = 0;
    const fail = (code) => {
      if (!res.headersSent) {
        res.writeHead(code, { "content-length": "0" });
        res.end();
      } else res.destroy();
      up.destroy();
    };
    up.on("timeout", () => fail(504));
    up.on("error", () => fail(502));
    up.on("response", (ur) => {
      const out = {};
      for (const [k, v] of Object.entries(ur.headers)) if (!HOP_BY_HOP.has(k) && v !== undefined) out[k] = v;
      res.writeHead(ur.statusCode ?? 502, out);
      ur.pipe(res);
      ur.on("error", () => res.destroy());
    });
    req.on("data", (chunk) => {
      sent += chunk.length;
      if (sent > maxBody) {
        req.unpipe(up);
        fail(413);
      }
    });
    req.on("aborted", () => up.destroy());
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  server.stats = stats;
  server.limiter = limiter;
  server.headersTimeout = 15_000;
  server.requestTimeout = 0; // long uploads and the SSE stream; idle sockets are bounded by the upstream timeout above
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const secret = process.env.GATEWAY_SECRET ?? "";
  const port = Number(process.env.GATEWAY_PORT ?? 8081);
  const upstreamHost = process.env.UPSTREAM_HOST ?? "stalwart";
  const upstreamPort = Number(process.env.UPSTREAM_PORT ?? 8080);
  let server;
  try {
    server = createGateway({ secret, upstreamHost, upstreamPort });
  } catch (e) {
    console.error(`[gateway] ${e instanceof Error ? e.message : "invalid configuration"}`);
    process.exit(1);
  }
  if (!argon2Supported) console.error("[gateway] WARNING: crypto.argon2 is missing (needs Node 24.7+); /internal/argon2/* answers 503");
  server.listen(port, "0.0.0.0", () => console.log(`[gateway] listening on :${port} -> ${upstreamHost}:${upstreamPort}`));
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
}
