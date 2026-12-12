// Guard for docs/THREAT_MODEL.md F-13 / TH-BD-07: the dev TLS trust arrangement must never leak into production configuration,
// and the local stack must keep its network posture. Static checks always run; live checks need the stack.
import { readFileSync, readdirSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ROOT,
  SMTP_HOST,
  SMTP_INBOUND_PORT,
  SMTP_SUBMISSION_PORT,
  basic,
  checkAvailability,
  jmapRequest,
} from "../integration/helpers/stalwart.js";

const read = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (["node_modules", ".git", ".wrangler", "dist", ".generated"].includes(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const SOURCE_DIRS = ["apps/worker/src", "packages", "infrastructure", "wrangler.jsonc"];
const sourceFiles = SOURCE_DIRS.flatMap((p) => {
  const full = path.join(ROOT, p);
  return statSync(full).isDirectory() ? walk(full) : [full];
}).filter((f) => /\.(ts|mjs|js|jsonc|json|ya?ml)$/.test(f));

describe("dev TLS trust never reaches production configuration", () => {
  it("no source or config file disables TLS verification or enables plaintext auth", () => {
    const forbidden = [/NODE_TLS_REJECT_UNAUTHORIZED/, /rejectUnauthorized\s*:\s*false/, /allowPlainTextAuth/i, /allow[_-]?plain[_-]?text/i];
    const offenders = sourceFiles
      .filter((f) => !f.endsWith("stalwart-tls-guard.test.ts"))
      .flatMap((f) => forbidden.filter((re) => re.test(readFileSync(f, "utf8"))).map((re) => `${path.relative(ROOT, f)} matches ${re}`));
    expect(offenders).toEqual([]);
  });

  it("the Worker config carries no Stalwart URL, no secret and no CA override", () => {
    const wrangler = read("wrangler.jsonc").replace(/^\s*\/\/.*$/gm, ""); // ignore comments
    expect(wrangler).not.toMatch(/STALWART_/);
    expect(wrangler).not.toMatch(/NODE_EXTRA_CA_CERTS/);
    expect(wrangler).not.toMatch(/\.generated|mail\.localhost/);
  });

  it("the dev CA is injected only by the local dev launcher, never by Worker source or committed vars", () => {
    const users = sourceFiles
      .filter((f) => !f.endsWith("stalwart-tls-guard.test.ts"))
      .filter((f) => readFileSync(f, "utf8").includes("NODE_EXTRA_CA_CERTS"))
      .map((f) => path.relative(ROOT, f).replaceAll("\\", "/"));
    expect(users).toEqual(["infrastructure/infra.mjs"]);
  });

  it("the Worker health check only ever talks to the URL it is configured with, over whatever scheme is configured (no http fallback)", () => {
    const health = read("apps/worker/src/routes/health.ts");
    expect(health).not.toMatch(/["'`]http:\/\//);
    expect(health).toMatch(/redirect:\s*"manual"/);
  });
});

describe("local stack network posture (compose.yaml)", () => {
  const compose = read("infrastructure/compose.yaml");
  const portLines = compose.split(/\r?\n/).filter((l) => /^\s*-\s*"[^"]*:\d+:\d+(\/\w+)?"/.test(l) || /^\s*-\s*"\d+:\d+"/.test(l));

  it("publishes ports, all bound to 127.0.0.1", () => {
    expect(portLines.length).toBeGreaterThanOrEqual(5);
    for (const l of portLines) expect(l).toMatch(/"127\.0\.0\.1:\d+:\d+/);
  });

  it("never publishes 8080 and never sets the recovery administrator", () => {
    for (const l of portLines) expect(l).not.toMatch(/(^|[:"])8080[:"]/);
    expect(compose).not.toMatch(/^\s*[^#\n]*STALWART_RECOVERY_ADMIN/m);
  });

  it("pins exact image versions (no latest, no floating major tags)", () => {
    const images = [...compose.matchAll(/^\s*image:\s*(\S+)/gm)].map((m) => m[1] ?? "");
    expect(images.length).toBe(2);
    for (const image of images) expect(image).toMatch(/:v\d+\.\d+\.\d+$/);
  });
});

function smtpEhlo(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: SMTP_HOST, port });
    let buf = "";
    socket.setEncoding("utf8");
    socket.setTimeout(8000, () => {
      socket.destroy();
      reject(new Error("timeout"));
    });
    socket.on("data", (d: string) => {
      buf += d;
      if (/^220 /m.test(buf) && !buf.includes("250 ")) socket.write("EHLO guard.test\r\n");
      if (/^250 /m.test(buf)) {
        socket.end("QUIT\r\n");
        resolve(buf);
      }
    });
    socket.on("error", reject);
  });
}

const availability = await checkAvailability();
if (!availability.available) console.warn(`[stalwart-tls-guard] live checks SKIPPED: ${availability.reason}`);

describe.skipIf(!availability.available)("live server refuses credentials without TLS", () => {
  it.each([SMTP_SUBMISSION_PORT, SMTP_INBOUND_PORT])("port %i: EHLO before STARTTLS offers STARTTLS and no AUTH mechanism", async (port) => {
    const banner = await smtpEhlo(port);
    expect(banner).toMatch(/STARTTLS/);
    expect(banner).not.toMatch(/\bAUTH\b/);
  });

  it("the server setting that allows plaintext authentication (x:Imap.allowPlainTextAuth) is off", async () => {
    const env = availability.env;
    if (!env) throw new Error("unreachable");
    const auth = basic("admin@alpha.test", env.adminPassword);
    const session = await jmapRequest(env.ca, auth, "/jmap/session");
    const accountId = (session.json["primaryAccounts"] as Record<string, string>)["urn:stalwart:jmap"];
    const res = await jmapRequest(env.ca, auth, "/jmap/", {
      using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
      methodCalls: [["x:Imap/get", { accountId, ids: ["singleton"] }, "i"]],
    });
    const first = (res.json["methodResponses"] as [string, { list?: { allowPlainTextAuth?: boolean }[] }, string][])[0];
    expect(first?.[0]).toBe("x:Imap/get");
    expect(first?.[1].list?.[0]?.allowPlainTextAuth ?? false).toBe(false);
  });

  it("the HTTPS port does not answer plain HTTP", async () => {
    await expect(fetch("http://127.0.0.1:18443/healthz/live", { signal: AbortSignal.timeout(4000) })).rejects.toThrow();
  });
});
