// Helpers for tests that talk to the local Stalwart + Mailpit stack (infrastructure/compose.yaml).
// Credentials come from the repo-root .dev.vars (Worker vars) and infrastructure/.secrets/dev-admin.env (admin/test-only
// vars the Worker never sees). Loaded with process.loadEnvFile; values are never printed.
import { existsSync, readFileSync } from "node:fs";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "..", "..", "..");
export const ADMIN_ENV_FILE = path.join(ROOT, "infrastructure", ".secrets", "dev-admin.env");
export const CA_FILE = path.join(ROOT, "infrastructure", "stalwart", ".generated", "mail.localhost.crt");

export const JMAP_URL = "https://127.0.0.1:18443";
export const SMTP_HOST = "127.0.0.1";
export const SMTP_INBOUND_PORT = 2525;
export const SMTP_SUBMISSION_PORT = 2587;
export const MAILPIT_URL = "http://127.0.0.1:18025";

export const ALICE = "alice@alpha.test";
export const BOB = "bob@beta.test";

export interface StalwartEnv {
  ca: Buffer;
  mailboxPassword: string;
  adminPassword: string;
}

export interface Availability {
  available: boolean;
  /** Why the suite is skipped (printed in the skip message). */
  reason: string;
  env?: StalwartEnv;
}

function loadDevVars(): void {
  for (const file of [path.join(ROOT, ".dev.vars"), ADMIN_ENV_FILE]) {
    if (existsSync(file)) process.loadEnvFile(file);
  }
}

function probeHealth(ca: Buffer): Promise<boolean> {
  return new Promise((resolve) => {
    const req = https.get(
      `${JMAP_URL}/healthz/live`,
      { ca, timeout: 2000 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

async function probeMailpit(): Promise<boolean> {
  try {
    const res = await fetch(`${MAILPIT_URL}/api/v1/info`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Resolves whether the local stack is up and bootstrapped. Never throws. */
export async function checkAvailability(): Promise<Availability> {
  loadDevVars();
  if (!existsSync(CA_FILE)) {
    return { available: false, reason: "dev TLS certificate missing (run `pnpm infra:up && pnpm infra:bootstrap`)" };
  }
  const mailboxPassword = process.env["STALWART_TEST_MAILBOX_PASSWORD"];
  const adminPassword = process.env["STALWART_ADMIN_PASSWORD"];
  if (!mailboxPassword || !adminPassword) {
    return { available: false, reason: "STALWART_* variables missing from infrastructure/.secrets/dev-admin.env (run `pnpm infra:bootstrap`)" };
  }
  const ca = readFileSync(CA_FILE);
  if (!(await probeHealth(ca))) {
    return { available: false, reason: `Stalwart not reachable at ${JMAP_URL} (run \`pnpm infra:up\`)` };
  }
  if (!(await probeMailpit())) {
    return { available: false, reason: `Mailpit not reachable at ${MAILPIT_URL} (run \`pnpm infra:up\`)` };
  }
  return { available: true, reason: "", env: { ca, mailboxPassword, adminPassword } };
}

// ---------------------------------------------------------------------------------------------
// JMAP

type JsonObject = Record<string, unknown>;

export function basic(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

export function jmapRequest(
  ca: Buffer,
  authorization: string,
  path_: string,
  body?: unknown,
): Promise<{ status: number; json: JsonObject }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request(
      {
        ca,
        host: "127.0.0.1",
        port: 18443,
        path: path_,
        method: payload === undefined ? "GET" : "POST",
        headers: {
          authorization,
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
        },
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject });
          } catch (e) {
            reject(e instanceof Error ? e : new Error("invalid JSON"));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export interface MailSummary {
  id: string;
  subject: string | null;
  from: string[];
  to: string[];
  mailboxIds: string[];
  keywords: string[];
  preview: string | null;
}

interface JmapEmail {
  id: string;
  subject?: string | null;
  from?: { email: string }[] | null;
  to?: { email: string }[] | null;
  mailboxIds?: Record<string, boolean>;
  keywords?: Record<string, boolean>;
  preview?: string | null;
}

/** All emails of a mailbox whose subject contains `needle`, read over JMAP with the mailbox's own credential. */
export async function findEmailsBySubject(env: StalwartEnv, user: string, needle: string): Promise<MailSummary[]> {
  const auth = basic(user, env.mailboxPassword);
  const session = await jmapRequest(env.ca, auth, "/jmap/session");
  const accountId = (session.json["primaryAccounts"] as Record<string, string>)["urn:ietf:params:jmap:mail"];
  if (!accountId) throw new Error(`no mail account for ${user}`);
  const res = await jmapRequest(env.ca, auth, "/jmap/", {
    using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
    methodCalls: [
      ["Email/query", { accountId, filter: { subject: needle } }, "q"],
      [
        "Email/get",
        {
          accountId,
          "#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
          properties: ["id", "subject", "from", "to", "mailboxIds", "keywords", "preview"],
        },
        "g",
      ],
    ],
  });
  const responses = res.json["methodResponses"] as [string, { list?: JmapEmail[] }, string][];
  const get = responses.find((r) => r[0] === "Email/get");
  if (!get) throw new Error(`unexpected JMAP response: ${JSON.stringify(responses).slice(0, 200)}`);
  return (get[1].list ?? []).map((e) => ({
    id: e.id,
    subject: e.subject ?? null,
    from: (e.from ?? []).map((a) => a.email),
    to: (e.to ?? []).map((a) => a.email),
    mailboxIds: Object.keys(e.mailboxIds ?? {}),
    keywords: Object.keys(e.keywords ?? {}),
    preview: e.preview ?? null,
  }));
}

/** Number of messages waiting in the Stalwart outbound queue (needs the admin credential). */
export async function queuedMessageCount(env: StalwartEnv): Promise<number> {
  const auth = basic("admin@alpha.test", env.adminPassword);
  const session = await jmapRequest(env.ca, auth, "/jmap/session");
  const accountId = (session.json["primaryAccounts"] as Record<string, string>)["urn:stalwart:jmap"];
  const res = await jmapRequest(env.ca, auth, "/jmap/", {
    using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
    methodCalls: [["x:QueuedMessage/query", { accountId }, "q"]],
  });
  const responses = res.json["methodResponses"] as [string, { ids?: string[] }, string][];
  const first = responses[0];
  if (!first || first[0] !== "x:QueuedMessage/query") throw new Error("unexpected queue response");
  return first[1].ids?.length ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Mailpit

export interface SinkMessage {
  ID: string;
  Subject: string;
  From: { Address: string };
  To: { Address: string }[];
}

export async function sinkSearch(subjectNeedle: string): Promise<SinkMessage[]> {
  const res = await fetch(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`subject:"${subjectNeedle}"`)}`);
  if (!res.ok) throw new Error(`mailpit search failed: ${res.status}`);
  const json = (await res.json()) as { messages?: SinkMessage[] };
  return json.messages ?? [];
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function poll<T>(
  fn: () => Promise<T | undefined | null | false>,
  { timeoutMs = 20_000, intervalMs = 500 } = {},
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return undefined;
    await sleep(intervalMs);
  }
}

export function uniqueToken(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
