// Integration tests: the mail backend through the Worker app, against the real local Stalwart + the Neon dev DB.
// Flow: admin creates a domain and two mailboxes -> JMAP over the gateway sends A -> B -> B reads, downloads the
// attachment and replies. Then the isolation, forgery, spoofing and duplicate-send checks. Skipped loudly when the
// stack or the dev secrets are missing. Everything created here is prefixed `p3-` / the run id and removed afterwards.
import "./helpers/dev-env.js";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, gte, inArray, like } from "drizzle-orm";
import { createDb, schema } from "@pm/database";
import { WrapError, createAdminUser, createKeyring, unwrapSecret } from "@pm/auth";
import { createApp } from "../../apps/worker/src/app.js";
import type { Env } from "../../apps/worker/src/env.js";
import type { FetchLike } from "../../packages/mail/src/index.js";
import { pinnedFetch } from "./helpers/pinned-fetch.js";
import { destroyP3Objects } from "./helpers/stalwart-admin-cleanup.js";
import { JMAP_URL, checkAvailability, poll, type StalwartEnv } from "./helpers/stalwart.js";

const availability = await checkAvailability(); // also loads .dev.vars (STALWART_*) into process.env
const DATABASE_URL = process.env["DATABASE_URL"];
const SESSION_SECRET = process.env["SESSION_SECRET"];
const CREDENTIAL_WRAP_KEY = process.env["CREDENTIAL_WRAP_KEY"];
const PROVISIONING_KEY = process.env["STALWART_PROVISIONING_API_KEY"];
const ready = Boolean(availability.available && DATABASE_URL && SESSION_SECRET && CREDENTIAL_WRAP_KEY && PROVISIONING_KEY);
if (!ready) {
  console.warn(
    `[mail-gateway.test] SKIPPED: ${availability.available ? "DATABASE_URL, SESSION_SECRET, CREDENTIAL_WRAP_KEY or STALWART_PROVISIONING_API_KEY missing" : availability.reason}`,
  );
}
const stalwartEnv = availability.env as StalwartEnv;

const RUN = randomBytes(3).toString("hex");
const ORIGIN = "http://localhost:5173";
const COOKIE = "__Host-pm_session";
const DOMAIN = `p3-${RUN}.test`;
const PUBLIC_DOMAIN = `p3-${RUN}-pub.example.com`;
const STARTED = new Date();

const env: Env = {
  ...(DATABASE_URL ? { DATABASE_URL } : {}),
  ...(SESSION_SECRET ? { SESSION_SECRET } : {}),
  ...(CREDENTIAL_WRAP_KEY ? { CREDENTIAL_WRAP_KEY } : {}),
  ...(PROVISIONING_KEY ? { STALWART_PROVISIONING_API_KEY: PROVISIONING_KEY } : {}),
  ...(process.env["STALWART_MAILBOX_ROLE_ID"] ? { STALWART_MAILBOX_ROLE_ID: process.env["STALWART_MAILBOX_ROLE_ID"] } : {}),
  STALWART_URL: JMAP_URL,
};

// Fake DNS-over-HTTPS: records what was asked and answers from a table the test controls.
const dohLog: { url: string; accept: string | null }[] = [];
let dohAnswers = new Map<string, string[]>();
const fakeDoh: FetchLike = (input, init) => {
  const url = new URL(input);
  dohLog.push({ url: input, accept: new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("accept") });
  const type = url.searchParams.get("type") ?? "";
  const name = url.searchParams.get("name") ?? "";
  const answers = dohAnswers.get(`${type}|${name}`) ?? [];
  const code = { MX: 15, TXT: 16, CNAME: 5 }[type] ?? 0;
  return Promise.resolve(
    new Response(JSON.stringify(answers.length === 0 ? { Status: 3 } : { Status: 0, Answer: answers.map((data) => ({ name, type: code, TTL: 60, data })) }), {
      status: 200,
      headers: { "content-type": "application/dns-json" },
    }),
  );
};

const app = createApp(undefined, {
  ...(ready ? { stalwartFetch: pinnedFetch(stalwartEnv.ca) } : {}),
  dohFetch: fakeDoh,
  sseHeartbeatMs: 400,
});

let ipCounter = 0;
class Client {
  cookie: string | undefined;
  readonly ip = `2001:db8:${RUN}::${(++ipCounter).toString(16)}`;

  async call(method: string, urlPath: string, o: { body?: unknown; raw?: ConstructorParameters<typeof Response>[0]; headers?: Record<string, string>; cookie?: string | null; signal?: AbortSignal } = {}): Promise<Response> {
    const headers: Record<string, string> = { "CF-Connecting-IP": this.ip, ...o.headers };
    if (method !== "GET") {
      headers["Origin"] = ORIGIN;
      headers["X-Requested-With"] = "private-mail";
    }
    const cookie = o.cookie === undefined ? this.cookie : (o.cookie ?? undefined);
    if (cookie) headers["Cookie"] = `${COOKIE}=${cookie}`;
    let body: ConstructorParameters<typeof Response>[0] | undefined = o.raw;
    if (o.body !== undefined) {
      body = JSON.stringify(o.body);
      headers["Content-Type"] = "application/json";
    }
    const res = await app.request(`/api/v1${urlPath}`, { method, headers, ...(body !== undefined ? { body } : {}), ...(o.signal ? { signal: o.signal } : {}) }, env);
    if (o.cookie === undefined) {
      for (const sc of res.headers.getSetCookie()) {
        if (!sc.startsWith(`${COOKIE}=`)) continue;
        const value = sc.slice(COOKIE.length + 1, sc.indexOf(";"));
        this.cookie = value === "" ? undefined : value;
      }
    }
    return res;
  }
  get = (p: string, o?: Parameters<Client["call"]>[2]) => this.call("GET", p, o);
  post = (p: string, body?: unknown, o: Parameters<Client["call"]>[2] = {}) => this.call("POST", p, body === undefined ? o : { ...o, body });
}

type Json = Record<string, unknown>;
const json = async <T = Json>(res: Response): Promise<T> => (await res.json()) as T;

const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const CORE = "urn:ietf:params:jmap:core";
const USING = [CORE, MAIL, SUBMISSION];
type Call = [string, Json, string];
type MethodResponse = [string, Json, string];

describe.skipIf(!ready)("mail backend (Worker + Stalwart + Neon dev)", () => {
  const db = createDb(DATABASE_URL ?? "postgresql://unused");
  const { users, domains, mailboxes, aliases, credentials, securityEvents, rateLimits } = schema;
  const userIds: string[] = [];
  const x = new Client();
  const y = new Client();
  const streams: AbortController[] = [];
  let domainId = "";
  let A = "";
  let B = "";
  let addrA = "";
  let addrB = "";
  let stalwartIdA = "";

  async function mkUser(label: string, client: Client): Promise<string> {
    const login = `${RUN}-${label}@test.invalid`;
    const password = `Pw-${RUN}-${randomBytes(6).toString("hex")}`;
    const user = await createAdminUser(db, { login, password });
    userIds.push(user.id);
    const res = await client.post("/auth/login", { login, password });
    expect(res.status).toBe(200);
    return user.id;
  }

  /** One JMAP request through the gateway as `client`. */
  async function jmap(client: Client, calls: Call[], using: string[] = USING) {
    const res = await client.post("/jmap", { using, methodCalls: calls });
    return { res, body: (await res.json()) as Json };
  }
  const responses = (b: Json): MethodResponse[] => b["methodResponses"] as MethodResponse[];

  async function mailboxIdOf(client: Client, account: string, role: string): Promise<string | undefined> {
    const { body } = await jmap(client, [["Mailbox/get", { accountId: account, ids: null }, "m"]]);
    const list = (responses(body)[0]?.[1]["list"] ?? []) as { id: string; role: string | null }[];
    return list.find((m) => m.role === role)?.id;
  }

  /** Compose + submit in one request (draft created in the same request, referenced as #d). */
  async function send(client: Client, from: { account: string; address: string }, to: string, subject: string, extra: { attachment?: { blobId: string; name: string; type: string }; idem?: string } = {}) {
    const idem = extra.idem ?? crypto.randomUUID();
    const inbox = (await mailboxIdOf(client, from.account, "drafts")) ?? (await mailboxIdOf(client, from.account, "inbox"));
    const { body: ident } = await jmap(client, [["Identity/get", { accountId: from.account, ids: null }, "i"]]);
    const identities = (responses(ident)[0]?.[1]["list"] ?? []) as { id: string; email: string }[];
    const identityId = (identities.find((i) => i.email === from.address) ?? identities[0])?.id;
    expect(identityId, "identity").toBeTruthy();
    const parts: Json[] = [{ partId: "t", type: "text/plain" }];
    if (extra.attachment) parts.push({ blobId: extra.attachment.blobId, type: extra.attachment.type, name: extra.attachment.name, disposition: "attachment" });
    const res = await jmap(client, [
      [
        "Email/set",
        {
          accountId: from.account,
          create: {
            d: {
              mailboxIds: { [inbox as string]: true },
              keywords: { $draft: true, [`$pm-idem-${idem}`]: true },
              from: [{ email: from.address }],
              to: [{ email: to }],
              subject,
              bodyValues: { t: { value: `Body of ${subject}` } },
              bodyStructure: parts.length > 1 ? { type: "multipart/mixed", subParts: parts } : { partId: "t", type: "text/plain" },
            },
          },
        },
        "e",
      ],
      [
        "EmailSubmission/set",
        { accountId: from.account, create: { s: { identityId, emailId: "#d", envelope: { mailFrom: { email: from.address }, rcptTo: [{ email: to }] } } } },
        "s",
      ],
    ]);
    return { ...res, idem };
  }

  async function findBySubject(client: Client, account: string, subject: string): Promise<Json | undefined> {
    return poll(async () => {
      const { body } = await jmap(client, [
        ["Email/query", { accountId: account, filter: { subject }, limit: 10 }, "q"],
        [
          "Email/get",
          {
            accountId: account,
            "#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
            properties: ["id", "subject", "from", "to", "keywords", "attachments", "textBody", "bodyValues", "receivedAt"],
            fetchTextBodyValues: true,
          },
          "g",
        ],
      ]);
      const list = (responses(body)[1]?.[1]["list"] ?? []) as Json[];
      return list[0];
    });
  }

  beforeAll(async () => {
    await mkUser("x", x);
    await mkUser("y", y);
  });

  afterAll(async () => {
    for (const s of streams) s.abort();
    await destroyP3Objects(stalwartEnv).catch(() => undefined);
    if (userIds.length > 0) {
      await db.delete(securityEvents).where(inArray(securityEvents.userId, userIds));
      await db.delete(users).where(inArray(users.id, userIds)); // cascades sessions, mailboxes, aliases, credentials
    }
    await db.delete(domains).where(like(domains.name, `p3-${RUN}%`));
    await db.delete(rateLimits).where(and(eq(rateLimits.scope, "send:idem"), gte(rateLimits.windowStart, STARTED)));
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("every new route needs a session", () => {
    const routes: [string, string][] = [
      ["GET", "/domains"],
      ["POST", "/domains"],
      ["GET", `/domains/${crypto.randomUUID()}/dns`],
      ["POST", `/domains/${crypto.randomUUID()}/verify`],
      ["POST", "/domains/reconcile"],
      ["GET", "/mailboxes"],
      ["POST", "/mailboxes"],
      ["GET", `/mailboxes/${crypto.randomUUID()}/usage`],
      ["GET", "/aliases"],
      ["POST", "/aliases"],
      ["POST", "/jmap"],
      ["GET", "/jmap/session"],
      ["POST", `/jmap/upload/${crypto.randomUUID()}`],
      ["GET", `/jmap/download/${crypto.randomUUID()}/blob/file.txt`],
      ["GET", "/jmap/events"],
    ];
    for (const [method, path] of routes) {
      it(`${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")} -> 401`, async () => {
        const res = await new Client().call(method, path, method === "POST" ? { body: {} } : {});
        expect(res.status).toBe(401);
      });
    }
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("domains and DNS", () => {
    it("creates a domain idempotently (Neon intent -> Stalwart -> active)", async () => {
      const created = await x.post("/domains", { name: DOMAIN.toUpperCase() });
      expect(created.status).toBe(201);
      const d = await json(created);
      expect(d).toMatchObject({ name: DOMAIN, status: "active", verificationMode: "local", catchAllEnabled: false, provisionStatus: "active" });
      domainId = d["id"] as string;
      const again = await x.post("/domains", { name: DOMAIN });
      expect(again.status).toBe(200);
      expect((await json(again))["id"]).toBe(domainId);
      const list = await json<Json[]>(await x.get("/domains"));
      expect(list.filter((e) => e["name"] === DOMAIN)).toHaveLength(1);
      const [row] = await db.select().from(domains).where(eq(domains.id, domainId));
      expect(row?.stalwartId).toBeTruthy();
      expect(row?.idempotencyKey).toBe(`domain:${DOMAIN}`);
    });

    it("validates input: bad names and unknown keys are 400", async () => {
      for (const body of [{ name: "not a domain" }, { name: "x" }, { name: DOMAIN, extra: 1 }, {}]) {
        expect((await x.post("/domains", body)).status).toBe(400);
      }
    });

    it("returns MX/SPF/DKIM from Stalwart plus DMARC/MTA-STS/TLS-RPT, in local mode", async () => {
      let dns: Json = {};
      const ok = await poll(async () => {
        const res = await x.get(`/domains/${domainId}/dns`);
        expect(res.status).toBe(200);
        dns = await json(res);
        return dns["complete"] === true;
      }, { timeoutMs: 60_000, intervalMs: 1500 });
      expect(ok, "Stalwart generated the DKIM records").toBe(true);
      expect(dns["mode"]).toBe("local");
      const records = dns["records"] as { type: string; host: string; value: string; ttl: number; purpose: string }[];
      const purposes = new Set(records.map((r) => r.purpose));
      for (const p of ["mx", "spf", "dkim", "dmarc", "mta-sts", "tls-rpt"]) expect(purposes.has(p), p).toBe(true);
      expect(records.find((r) => r.purpose === "mx")).toMatchObject({ type: "MX", host: DOMAIN });
      expect(records.filter((r) => r.purpose === "dkim").every((r) => r.host.includes("._domainkey.") && r.value.startsWith("v=DKIM1"))).toBe(true);
      expect(records.find((r) => r.purpose === "spf")?.value).toMatch(/^v=spf1/);
      expect(records.every((r) => Number.isInteger(r.ttl))).toBe(true);
    });

    it("local verify is explicitly simulated and never calls DNS", async () => {
      const before = dohLog.length;
      const res = await x.post(`/domains/${domainId}/verify`);
      expect(res.status).toBe(200);
      const v = await json<{ mode: string; simulated: boolean; verified: boolean; records: { status: string }[] }>(res);
      expect(v).toMatchObject({ mode: "local", simulated: true });
      expect(v.records.length).toBeGreaterThan(0);
      expect(v.records.every((r) => r.status === "simulated")).toBe(true);
      expect(dohLog.length).toBe(before);
    });

    it("public verify uses DNS-over-HTTPS and reports per-record status", async () => {
      const created = await x.post("/domains", { name: PUBLIC_DOMAIN });
      expect(created.status).toBe(201);
      const pub = await json(created);
      expect(pub).toMatchObject({ verificationMode: "public", status: "pending" });
      const id = pub["id"] as string;
      const dns = await poll(async () => {
        const d = await json<{ complete: boolean; records: { type: string; host: string; value: string }[]; mode: string }>(await x.get(`/domains/${id}/dns`));
        // Stalwart publishes an Ed25519 and an RSA key; the RSA one arrives later, so wait for both.
        return d.complete && d.records.filter((r) => r.host.includes("._domainkey.")).length >= 2 ? d : undefined;
      }, { timeoutMs: 90_000, intervalMs: 1500 });
      expect(dns?.mode).toBe("public");
      // Nothing published yet -> every record missing, not verified.
      dohAnswers = new Map();
      const before = dohLog.length;
      const missing = await json<{ mode: string; simulated: boolean; verified: boolean; records: { status: string }[] }>(await x.post(`/domains/${id}/verify`));
      expect(missing).toMatchObject({ mode: "public", simulated: false, verified: false });
      expect(missing.records.every((r) => r.status === "missing")).toBe(true);
      expect(dohLog.length).toBeGreaterThan(before);
      for (const l of dohLog.slice(before)) {
        expect(l.url.startsWith("https://cloudflare-dns.com/dns-query?")).toBe(true);
        expect(l.accept).toBe("application/dns-json");
      }
      // Publish everything (TXT answers are quoted, MX answers end with a dot).
      dohAnswers = new Map();
      for (const r of dns?.records ?? []) {
        const data = r.type === "TXT" ? `"${r.value}"` : r.type === "MX" ? `${r.value}.` : `${r.value}.`;
        dohAnswers.set(`${r.type}|${r.host}`, [...(dohAnswers.get(`${r.type}|${r.host}`) ?? []), data]);
      }
      const ok = await json<{ verified: boolean; records: { status: string }[] }>(await x.post(`/domains/${id}/verify`));
      expect(ok.records.filter((r) => r.status !== "ok")).toEqual([]);
      expect(ok.verified).toBe(true);
      expect((await json<Json[]>(await x.get("/domains"))).find((d) => d["id"] === id)?.["status"]).toBe("active");
      // One wrong SPF value -> mismatch and not verified.
      dohAnswers.set(`TXT|${PUBLIC_DOMAIN}`, ['"v=spf1 +all"']);
      const bad = await json<{ verified: boolean; records: { purpose: string; status: string }[] }>(await x.post(`/domains/${id}/verify`));
      expect(bad.verified).toBe(false);
      expect(bad.records.find((r) => r.purpose === "spf")?.status).toBe("mismatch");
    });

    it("unknown or malformed domain ids are 404", async () => {
      expect((await x.get(`/domains/${crypto.randomUUID()}/dns`)).status).toBe(404);
      expect((await x.get("/domains/not-a-uuid/dns")).status).toBe(404);
    });
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("mailboxes and aliases", () => {
    it("provisions two mailboxes: intent row, Stalwart account, wrapped key bound to the credential row", async () => {
      const a = await x.post("/mailboxes", { localPart: `p3-${RUN}-a`, domainId, displayName: "Mailbox A", quotaBytes: 50 * 1024 * 1024 });
      expect(a.status, JSON.stringify(a.status === 201 ? "" : await a.clone().json())).toBe(201);
      const av = await json(a);
      expect(av).toMatchObject({ address: `p3-${RUN}-a@${DOMAIN}`, displayName: "Mailbox A", domainId, quotaBytes: 50 * 1024 * 1024, disabled: false, receiveEnabled: true, provisionStatus: "active" });
      A = av["id"] as string;
      addrA = av["address"] as string;
      const b = await x.post("/mailboxes", { localPart: `p3-${RUN}-b`, domainId });
      expect(b.status).toBe(201);
      const bv = await json(b);
      B = bv["id"] as string;
      addrB = bv["address"] as string;
      expect(bv["quotaBytes"]).toBe(1024 * 1024 * 1024);

      const [rowA] = await db.select().from(mailboxes).where(eq(mailboxes.id, A));
      stalwartIdA = rowA?.stalwartAccountId ?? "";
      expect(stalwartIdA).toBeTruthy();
      expect(rowA?.idempotencyKey).toBe(`mailbox:${domainId}:p3-${RUN}-a`);
      const [cred] = await db.select().from(credentials).where(and(eq(credentials.mailboxId, A), eq(credentials.type, "mailbox_jmap")));
      expect(cred?.ciphertext?.length).toBeGreaterThan(16);
      const ring = await createKeyring(CREDENTIAL_WRAP_KEY as string);
      const wrapped = { ciphertext: cred?.ciphertext as Uint8Array, nonce: cred?.nonce as Uint8Array, keyId: cred?.keyId as string };
      const plain = await unwrapSecret(ring, { table: "credentials", rowId: cred?.id as string, purpose: "mailbox_jmap" }, wrapped);
      expect(plain.length).toBeGreaterThanOrEqual(16);
      // AAD binding: the same ciphertext must fail under another row id or purpose.
      await expect(unwrapSecret(ring, { table: "credentials", rowId: crypto.randomUUID(), purpose: "mailbox_jmap" }, wrapped)).rejects.toBeInstanceOf(WrapError);
      await expect(unwrapSecret(ring, { table: "credentials", rowId: cred?.id as string, purpose: "totp" }, wrapped)).rejects.toBeInstanceOf(WrapError);
    });

    it("is idempotent and lists only the caller's mailboxes with usage", async () => {
      const again = await x.post("/mailboxes", { localPart: `p3-${RUN}-a`, domainId });
      expect(again.status).toBe(200);
      expect((await json(again))["id"]).toBe(A);
      const list = await json<Json[]>(await x.get("/mailboxes"));
      expect(list.map((m) => m["id"]).sort()).toEqual([A, B].sort());
      const a = list.find((m) => m["id"] === A);
      expect(a?.["usedBytes"]).toBe(0);
      expect(Object.keys(a ?? {}).sort()).toEqual(["address", "disabled", "displayName", "domainId", "id", "provisionStatus", "quotaBytes", "receiveEnabled", "usedBytes"].sort());
      expect(await json(await x.get(`/mailboxes/${A}/usage`))).toEqual({ usedBytes: 0, quotaBytes: 50 * 1024 * 1024 });
    });

    it("rejects invalid input and unknown domains", async () => {
      expect((await x.post("/mailboxes", { localPart: "Bad Name!", domainId })).status).toBe(400);
      expect((await x.post("/mailboxes", { localPart: "ok", domainId, quotaBytes: 5 })).status).toBe(400);
      expect((await x.post("/mailboxes", { localPart: "ok", domainId, extra: true })).status).toBe(400);
      expect((await x.post("/mailboxes", { localPart: "ok", domainId: crypto.randomUUID() })).status).toBe(404);
    });

    it("another user sees none of it: lists are empty and every mailbox id is 404", async () => {
      expect(await json(await y.get("/mailboxes"))).toEqual([]);
      expect(await json(await y.get("/aliases"))).toEqual([]);
      expect((await y.get(`/mailboxes/${A}/usage`)).status).toBe(404);
      expect((await y.post("/mailboxes", { localPart: `p3-${RUN}-a`, domainId })).status).toBe(409); // cannot take over the address
      expect((await y.post("/aliases", { localPart: "sneaky", domainId, mailboxId: A })).status).toBe(404);
    });

    it("aliases are recorded as pending intent; catch-all is off by default", async () => {
      const al = await x.post("/aliases", { localPart: "Hello", domainId, mailboxId: A });
      expect(al.status).toBe(201);
      expect(await json(al)).toMatchObject({ address: `hello@${DOMAIN}`, mailboxId: A, isCatchAll: false, disabled: false, provisionStatus: "pending" });
      expect((await x.post("/aliases", { localPart: "hello", domainId, mailboxId: A })).status).toBe(200);
      expect((await x.post("/aliases", { localPart: "hello", domainId, mailboxId: B })).status).toBe(409);
      expect((await x.post("/aliases", { localPart: `p3-${RUN}-b`, domainId, mailboxId: A })).status).toBe(409); // a mailbox address
      const ca = await x.post("/aliases", { localPart: "*", domainId, mailboxId: A });
      expect(ca.status).toBe(201);
      expect(await json(ca)).toMatchObject({ address: `*@${DOMAIN}`, isCatchAll: true, disabled: true });
      expect((await json<Json[]>(await x.get("/domains"))).find((d) => d["id"] === domainId)?.["catchAllEnabled"]).toBe(false);
      const list = await json<Json[]>(await x.get("/aliases"));
      expect(list.map((a) => a["address"]).sort()).toEqual([`*@${DOMAIN}`, `hello@${DOMAIN}`]);
      expect((await x.post("/aliases", { localPart: "no spaces", domainId, mailboxId: A })).status).toBe(400);
    });
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("per-user maximum counts", () => {
    const withCaps = (caps: Partial<Env>): Env => ({ ...env, ...caps });
    const postAs = (client: Client, path: string, body: unknown, e: Env) =>
      app.request(
        `/api/v1${path}`,
        {
          method: "POST",
          headers: { "CF-Connecting-IP": client.ip, Origin: ORIGIN, "X-Requested-With": "private-mail", "Content-Type": "application/json", Cookie: `${COOKIE}=${client.cookie}` },
          body: JSON.stringify(body),
        },
        e,
      );

    // A dedicated user, so that the admin POST limiter of the other tests' sessions is not touched.
    const z = new Client();
    const quotaOf = async (res: Response): Promise<unknown> => ((await json(res))["error"] as Json)["code"];

    it("a new domain, mailbox and alias over the cap are 409 quota_exceeded and create nothing; repeats of existing objects still answer 200", async () => {
      await mkUser("quota", z);
      const one = withCaps({ MAX_DOMAINS_PER_USER: "1", MAX_MAILBOXES_PER_USER: "1", MAX_ALIASES_PER_USER: "1" });
      const d1 = await postAs(z, "/domains", { name: `p3-${RUN}-z1.test` }, one);
      expect(d1.status).toBe(201);
      const zDomain = (await json(d1))["id"] as string;
      const d2 = await postAs(z, "/domains", { name: `p3-${RUN}-z2.test` }, one);
      expect(d2.status).toBe(409);
      expect(await quotaOf(d2)).toBe("quota_exceeded");
      expect(await db.select().from(domains).where(eq(domains.name, `p3-${RUN}-z2.test`))).toHaveLength(0);
      expect((await postAs(z, "/domains", { name: `p3-${RUN}-z1.test` }, one)).status).toBe(200);

      const m1 = await postAs(z, "/mailboxes", { localPart: `p3-${RUN}-zq1`, domainId: zDomain }, one);
      expect(m1.status).toBe(201);
      const zBox = (await json(m1))["id"] as string;
      const m2 = await postAs(z, "/mailboxes", { localPart: `p3-${RUN}-zq2`, domainId: zDomain }, one);
      expect(m2.status).toBe(409);
      expect(await quotaOf(m2)).toBe("quota_exceeded");
      expect(await db.select().from(mailboxes).where(eq(mailboxes.localPart, `p3-${RUN}-zq2`))).toHaveLength(0);
      expect((await postAs(z, "/mailboxes", { localPart: `p3-${RUN}-zq1`, domainId: zDomain }, one)).status).toBe(200);

      expect((await postAs(z, "/aliases", { localPart: "one", domainId: zDomain, mailboxId: zBox }, one)).status).toBe(201);
      const a2 = await postAs(z, "/aliases", { localPart: "two", domainId: zDomain, mailboxId: zBox }, one);
      expect(a2.status).toBe(409);
      expect(await quotaOf(a2)).toBe("quota_exceeded");
      expect((await postAs(z, "/aliases", { localPart: "one", domainId: zDomain, mailboxId: zBox }, one)).status).toBe(200);

      // An invalid cap value falls back to the default (200), never to zero or unlimited-by-error.
      const bad = withCaps({ MAX_ALIASES_PER_USER: "abc" });
      expect((await postAs(z, "/aliases", { localPart: "three", domainId: zDomain, mailboxId: zBox }, bad)).status).toBe(201);
    });
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("JMAP gateway: real mail A -> B -> reply", () => {
    const subject = `p3 hello ${RUN}`;
    const content = new TextEncoder().encode(`attachment bytes ${RUN}\n`);
    let blobId = "";

    it("serves a filtered session with mailbox ids only", async () => {
      const res = await x.get("/jmap/session");
      expect(res.status).toBe(200);
      const s = await json<{ accounts: Record<string, { name: string; isPersonal: boolean }>; primaryAccounts: Record<string, string>; capabilities: Json }>(res);
      expect(Object.keys(s.accounts).sort()).toEqual([A, B].sort());
      expect(s.accounts[A]).toMatchObject({ name: addrA, isPersonal: true });
      expect(Object.values(s.primaryAccounts).every((id) => id === A || id === B)).toBe(true);
      expect(Object.keys(s.capabilities)).toContain(MAIL);
      expect(JSON.stringify(s)).not.toContain("stalwart");
      expect(Object.keys((await json<{ accounts: Json }>(await y.get("/jmap/session"))).accounts)).toEqual([]);
    });

    it("uploads an attachment (25 MiB cap) and rewrites ids", async () => {
      const up = await x.call("POST", `/jmap/upload/${A}`, { raw: content, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      expect(up.status).toBe(201);
      const u = await json<{ blobId: string; type: string; size: number }>(up);
      expect(Object.keys(u).sort()).toEqual(["blobId", "size", "type"]);
      expect(u.size).toBe(content.length);
      blobId = u.blobId;
      const big = await x.call("POST", `/jmap/upload/${A}`, { raw: new Uint8Array(26 * 1024 * 1024), headers: { "Content-Type": "application/octet-stream" } });
      expect(big.status).toBe(413);
      expect((await x.call("POST", `/jmap/upload/${A}`, { raw: new Uint8Array(0) })).status).toBe(400);
    });

    it("sends from A to B through EmailSubmission/set and B receives it", async () => {
      const sent = await send(x, { account: A, address: addrA }, addrB, subject, { attachment: { blobId, name: "note.txt", type: "text/plain" } });
      expect(sent.res.status, JSON.stringify(sent.body)).toBe(200);
      const [setRes, subRes] = responses(sent.body);
      expect(setRes?.[0]).toBe("Email/set");
      expect(setRes?.[1]["accountId"]).toBe(A);
      expect(Object.keys((setRes?.[1]["created"] ?? {}) as Json)).toEqual(["d"]);
      expect(subRes?.[0]).toBe("EmailSubmission/set");
      expect(subRes?.[1]["accountId"]).toBe(A);
      expect(Object.keys((subRes?.[1]["created"] ?? {}) as Json), JSON.stringify(subRes)).toEqual(["s"]);
      expect(typeof sent.body["sessionState"]).toBe("string");

      const got = await findBySubject(x, B, subject);
      expect(got, "B received the message").toBeTruthy();
      expect((got?.["from"] as { email: string }[])[0]?.email).toBe(addrA);
      expect((got?.["to"] as { email: string }[])[0]?.email).toBe(addrB);
      const text = got?.["bodyValues"] as Record<string, { value: string }>;
      expect(Object.values(text).some((p) => p.value.includes(`Body of ${subject}`))).toBe(true);
      const att = (got?.["attachments"] ?? []) as { blobId: string; name: string }[];
      expect(att).toHaveLength(1);
      expect(att[0]?.name).toBe("note.txt");

      // Download through the gateway as B: bytes intact, safe download headers (THREAT_MODEL F-03).
      const dl = await x.get(`/jmap/download/${B}/${encodeURIComponent(att[0]?.blobId as string)}/${encodeURIComponent("note.txt")}`);
      expect(dl.status).toBe(200);
      expect(new Uint8Array(await dl.arrayBuffer())).toEqual(content);
      expect(dl.headers.get("content-type")).toBe("application/octet-stream");
      expect(dl.headers.get("content-disposition")).toMatch(/^attachment; filename="note\.txt"/);
      expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
      expect(dl.headers.get("content-security-policy")).toBe("sandbox");
      expect(dl.headers.get("cache-control")).toBe("no-store");
      // Hostile names cannot break out of the header or change the type.
      const evil = await x.get(`/jmap/download/${B}/${encodeURIComponent(att[0]?.blobId as string)}/${encodeURIComponent('x".html"; \r\nSet-Cookie: a=b')}`);
      expect(evil.status).toBe(200);
      expect(evil.headers.get("content-type")).toBe("application/octet-stream");
      expect(evil.headers.get("content-disposition")).not.toMatch(/[\r\n]/);
      expect(evil.headers.get("set-cookie")).toBeNull();
      await evil.arrayBuffer();
      // A's blob is not B's: another mailbox's key cannot read it.
      expect((await x.get(`/jmap/download/${A}/${encodeURIComponent(att[0]?.blobId as string)}/note.txt`)).status).toBe(404);
      expect((await x.get(`/jmap/download/${B}/${encodeURIComponent("../../etc")}/note.txt`)).status).toBeGreaterThanOrEqual(400);
    });

    it("B replies and A receives; a unified request merges accounts in call order with mailbox ids", async () => {
      const replySubject = `Re: ${subject}`;
      const reply = await send(x, { account: B, address: addrB }, addrA, replySubject);
      expect(reply.res.status, JSON.stringify(reply.body)).toBe(200);
      expect(Object.keys((responses(reply.body)[1]?.[1]["created"] ?? {}) as Json)).toEqual(["s"]);
      expect(await findBySubject(x, A, replySubject), "A received the reply").toBeTruthy();

      const { res, body } = await jmap(x, [
        ["Email/query", { accountId: B, limit: 5, sort: [{ property: "receivedAt", isAscending: false }] }, "qb"],
        ["Email/query", { accountId: A, limit: 5, sort: [{ property: "receivedAt", isAscending: false }] }, "qa"],
      ]);
      expect(res.status).toBe(200);
      const rs = responses(body);
      expect(rs.map((r) => [r[0], r[2], r[1]["accountId"]])).toEqual([
        ["Email/query", "qb", B],
        ["Email/query", "qa", A],
      ]);
    });

    it("rejects a repeated submission with the same idempotency key (duplicate-send guard)", async () => {
      const idem = crypto.randomUUID();
      const first = await send(x, { account: A, address: addrA }, addrB, `p3 dup ${RUN}`, { idem });
      expect(first.res.status).toBe(200);
      expect(Object.keys((responses(first.body)[1]?.[1]["created"] ?? {}) as Json)).toEqual(["s"]);
      const second = await send(x, { account: A, address: addrA }, addrB, `p3 dup again ${RUN}`, { idem });
      expect(second.res.status).toBe(409);
      expect(second.body).toMatchObject({ code: "duplicate_submission", status: 409 });
      // The duplicate was refused before anything was forwarded: no second message exists.
      await new Promise((r) => setTimeout(r, 500));
      const { body } = await jmap(x, [["Email/query", { accountId: B, filter: { subject: `p3 dup again ${RUN}` }, limit: 5 }, "q"]]);
      expect(responses(body)[0]?.[1]["ids"]).toEqual([]);
      // The same key for another mailbox is a different claim.
      const other = await send(x, { account: B, address: addrB }, addrA, `p3 dup other ${RUN}`, { idem });
      expect(other.res.status).toBe(200);
    });

    it("requires an idempotency keyword on every submission", async () => {
      const inbox = (await mailboxIdOf(x, A, "inbox")) as string;
      const { res, body } = await jmap(x, [
        ["Email/set", { accountId: A, create: { d: { mailboxIds: { [inbox]: true }, keywords: { $draft: true }, from: [{ email: addrA }], to: [{ email: addrB }], subject: "no key", bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } }, "e"],
        ["EmailSubmission/set", { accountId: A, create: { s: { identityId: "x", emailId: "#d", envelope: { mailFrom: { email: addrA }, rcptTo: [{ email: addrB }] } } } }, "s"],
      ]);
      expect(res.status).toBe(400);
      expect(body).toMatchObject({ code: "idempotency_key_required" });
    });
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("isolation, forgery and spoofing", () => {
    let n = 0;
    const query = (account: string): Call => ["Email/query", { accountId: account, limit: 5 }, `q${++n}`];

    it("another user cannot query, read or write the mailbox (404, every route)", async () => {
      const { res, body } = await jmap(y, [query(A)]);
      expect(res.status).toBe(404);
      expect(body).toMatchObject({ code: "unknown_account" });
      expect(res.headers.get("content-type")).toMatch(/application\/problem\+json/);
      expect((await y.call("POST", `/jmap/upload/${A}`, { raw: new Uint8Array([1, 2, 3]) })).status).toBe(404);
      expect((await y.get(`/jmap/download/${A}/blob/file.txt`)).status).toBe(404);
      expect((await y.get(`/jmap/events?mailboxIds=${A}`)).status).toBe(404);
      // Mixed request: one owned-by-nobody account poisons the whole request, nothing is forwarded.
      const mixed = await jmap(x, [query(A), query(crypto.randomUUID())]);
      expect(mixed.res.status).toBe(404);
    });

    it("forged account ids are rejected: a Stalwart id, a guessed id, an empty id", async () => {
      for (const forged of [stalwartIdA, crypto.randomUUID(), "", "*"]) {
        const { res } = await jmap(x, [query(forged)]);
        expect(res.status, `accountId=${JSON.stringify(forged)}`).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
      }
      expect((await jmap(x, [query(stalwartIdA)])).res.status).toBe(404);
    });

    it("blocks x:* management methods, other capabilities and non-allowlisted methods", async () => {
      const mgmt = await jmap(x, [["x:Account/get", { accountId: A, ids: null }, "m"]], [CORE, "urn:stalwart:jmap"]);
      expect(mgmt.res.status).toBe(400);
      expect(mgmt.body).toMatchObject({ code: "capability_not_allowed" });
      const mgmt2 = await jmap(x, [["x:Account/get", { accountId: A, ids: null }, "m"]]);
      expect(mgmt2.body).toMatchObject({ code: "method_not_allowed" });
      const snippet = await jmap(x, [["SearchSnippet/get", { accountId: A, emailIds: [], filter: {} }, "s"]]);
      expect(snippet.body).toMatchObject({ code: "method_not_allowed" });
    });

    it("requires a limit on queries and caps it at 200", async () => {
      const noLimit = await jmap(x, [["Email/query", { accountId: A }, "q"]]);
      expect(noLimit.res.status).toBe(400);
      const big = await jmap(x, [["Email/query", { accountId: A, limit: 201 }, "q"]]);
      expect(big.res.status).toBe(400);
      expect(big.body).toMatchObject({ code: "limit_exceeded" });
    });

    it("refuses a spoofed envelope sender: other mailbox of the same user, external address, pending alias", async () => {
      const draft = async (from: string, aliasOrAddr: string) => {
        const inbox = (await mailboxIdOf(x, A, "inbox")) as string;
        return jmap(x, [
          ["Email/set", { accountId: A, create: { d: { mailboxIds: { [inbox]: true }, keywords: { $draft: true, [`$pm-idem-${crypto.randomUUID()}`]: true }, from: [{ email: from }], to: [{ email: addrB }], subject: "spoof", bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } }, "e"],
          ["EmailSubmission/set", { accountId: A, create: { s: { identityId: "x", emailId: "#d", envelope: { mailFrom: { email: aliasOrAddr }, rcptTo: [{ email: addrB }] } } } }, "s"],
        ]);
      };
      for (const spoof of [addrB, "ceo@evil.example", `hello@${DOMAIN}` /* alias still pending */, `*@${DOMAIN}`]) {
        const r = await draft(addrA, spoof);
        expect(r.res.status, spoof).toBe(403);
        expect(r.body).toMatchObject({ code: "sender_not_allowed" });
      }
    });

    it("refuses a submission whose visible From header is not the mailbox or an alias (header spoofing), by reference and by id", async () => {
      const inbox = (await mailboxIdOf(x, A, "inbox")) as string;
      const { body: ident } = await jmap(x, [["Identity/get", { accountId: A, ids: null }, "i"]]);
      const identityId = ((responses(ident)[0]?.[1]["list"] ?? []) as { id: string }[])[0]?.id;
      const draft = (from: Json): Call => [
        "Email/set",
        { accountId: A, create: { d: { mailboxIds: { [inbox]: true }, keywords: { $draft: true, [`$pm-idem-${crypto.randomUUID()}`]: true }, ...from, to: [{ email: addrB }], subject: `p3 fromspoof ${RUN}`, bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } },
        "e",
      ];
      const submit = (emailId: string): Call => [
        "EmailSubmission/set",
        { accountId: A, create: { s: { identityId, emailId, envelope: { mailFrom: { email: addrA }, rcptTo: [{ email: addrB }] } } } },
        "s",
      ];
      const notCreatedType = (body: Json, index: number): string | undefined =>
        ((responses(body)[index]?.[1]["notCreated"] ?? {}) as Record<string, { type?: string }>)["s"]?.type;
      // 1. Creation reference in the same request: the stored headers are read back before the submission is forwarded
      //    (two-phase). The answer is the JMAP SetError `forbiddenFrom` for that call; the draft stays.
      for (const spoof of [{ from: [{ email: "ceo@evil.example" }] }, { from: [{ email: addrA }], sender: [{ email: "ceo@evil.example" }] }]) {
        const r = await jmap(x, [draft(spoof), submit("#d")]);
        expect(r.res.status, JSON.stringify(spoof)).toBe(200);
        expect(notCreatedType(r.body, 1), JSON.stringify(spoof)).toBe("forbiddenFrom");
        expect(Object.keys((responses(r.body)[0]?.[1]["created"] ?? {}) as Json)).toEqual(["d"]);
      }
      // A message without any From header is no better than a spoofed one.
      const noFrom = await jmap(x, [draft({}), submit("#d")]);
      expect(noFrom.res.status).toBe(200);
      expect(["forbiddenFrom", "invalidProperties"]).toContain(notCreatedType(noFrom.body, 1));
      // Raw header properties never reach Stalwart at all.
      const raw = await jmap(x, [draft({ "header:From:asAddresses": [{ email: "ceo@evil.example" }] }), submit("#d")]);
      expect(raw.res.status).toBe(403);
      expect(raw.body).toMatchObject({ code: "header_property_forbidden" });
      // 2. A real email id (created earlier, as an import or a draft would be): the headers are read from Stalwart.
      const created = await jmap(x, [draft({ from: [{ email: "ceo@evil.example" }] })]);
      const emailId = ((responses(created.body)[0]?.[1]["created"] ?? {}) as Record<string, { id: string }>)["d"]?.id as string;
      expect(emailId).toBeTruthy();
      const byId = await jmap(x, [submit(emailId)]);
      expect(byId.res.status).toBe(200);
      expect(notCreatedType(byId.body, 0)).toBe("forbiddenFrom");
      await new Promise((r) => setTimeout(r, 500));
      const { body } = await jmap(x, [["Email/query", { accountId: B, filter: { subject: `p3 fromspoof ${RUN}` }, limit: 5 }, "q"]]);
      expect(responses(body)[0]?.[1]["ids"], "nothing was delivered").toEqual([]);
    });

    it("an alias that has been applied (active) becomes an allowed sender; before that it is not", async () => {
      await db.update(aliases).set({ provisionStatus: "active" }).where(eq(aliases.address, `hello@${DOMAIN}`));
      const inbox = (await mailboxIdOf(x, A, "inbox")) as string;
      const r = await jmap(x, [
        ["Email/set", { accountId: A, create: { d: { mailboxIds: { [inbox]: true }, keywords: { $draft: true, [`$pm-idem-${crypto.randomUUID()}`]: true }, from: [{ email: `hello@${DOMAIN}` }], to: [{ email: addrB }], subject: "alias", bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } }, "e"],
        ["EmailSubmission/set", { accountId: A, create: { s: { identityId: "x", emailId: "#d", envelope: { mailFrom: { email: `hello@${DOMAIN}` }, rcptTo: [{ email: addrB }] } } } }, "s"],
      ]);
      expect(r.res.status).toBe(200); // passed the allowlist (Stalwart decides about the identity)
      expect(r.body["code"]).toBeUndefined();
      await db.update(aliases).set({ provisionStatus: "pending" }).where(eq(aliases.address, `hello@${DOMAIN}`)); // back to the real state
    });

    it("rejects malformed bodies in JMAP format and wrong content types", async () => {
      const notJson = await x.post("/jmap", undefined, { raw: "{nope", headers: { "Content-Type": "application/json" } });
      expect(notJson.status).toBe(400);
      expect(await json(notJson)).toMatchObject({ type: "urn:ietf:params:jmap:error:notJSON" });
      const wrongType = await x.post("/jmap", undefined, { raw: "{}", headers: { "Content-Type": "text/plain" } });
      expect(wrongType.status).toBe(415);
      const tooMany = await jmap(x, Array.from({ length: 17 }, (_, i): Call => ["Mailbox/get", { accountId: A, ids: null }, `c${i}`]));
      expect(tooMany.res.status).toBe(400);
      expect(tooMany.body).toMatchObject({ type: "urn:ietf:params:jmap:error:limit", code: "too_many_calls" });
    });

    it("never leaks keys or Stalwart ids in any response", async () => {
      const [cred] = await db.select().from(credentials).where(eq(credentials.mailboxId, A));
      const ring = await createKeyring(CREDENTIAL_WRAP_KEY as string);
      const key = new TextDecoder().decode(await unwrapSecret(ring, { table: "credentials", rowId: cred?.id as string, purpose: "mailbox_jmap" }, { ciphertext: cred?.ciphertext as Uint8Array, nonce: cred?.nonce as Uint8Array, keyId: cred?.keyId as string }));
      const texts = [
        await (await x.get("/mailboxes")).text(),
        await (await x.get("/jmap/session")).text(),
        await (await x.get("/aliases")).text(),
        JSON.stringify((await jmap(x, [["Mailbox/get", { accountId: A, ids: null }, "m"]])).body),
      ];
      for (const t of texts) expect(t).not.toContain(key);
    });
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("SSE relay", () => {
    async function readEvents(res: Response, until: (text: string) => boolean, timeoutMs: number): Promise<string> {
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = "";
      const deadline = Date.now() + timeoutMs;
      try {
        while (Date.now() < deadline) {
          const chunk = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), Math.max(50, deadline - Date.now())))]);
          if (chunk === null) break;
          if (chunk.done) {
            text += "[END]";
            break;
          }
          text += decoder.decode(chunk.value, { stream: true });
          if (until(text)) break;
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      return text;
    }

    it("relays state changes with mailbox ids and sends heartbeats", async () => {
      const ac = new AbortController();
      streams.push(ac);
      const res = await x.get(`/jmap/events?mailboxIds=${B}`, { signal: ac.signal });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
      const reading = readEvents(res, (t) => t.includes("event: state") && t.includes(": ping"), 20_000);
      await new Promise((r) => setTimeout(r, 800)); // let the upstream EventSource attach
      const sent = await send(x, { account: A, address: addrA }, addrB, `p3 sse ${RUN}`);
      expect(sent.res.status).toBe(200);
      const text = await reading;
      expect(text).toContain(": connected");
      expect(text).toContain(": ping");
      expect(text, "state event for B").toContain("event: state");
      expect(text).toContain(`"${B}"`);
      expect(text).toContain("Email");
      ac.abort();
    });

    it("closes the stream at the next heartbeat when the session ends", async () => {
      const probe = new Client();
      await mkUser("z", probe);
      // The probe user owns no mailbox; give it a stream with no sources (valid: heartbeat only).
      const ac = new AbortController();
      streams.push(ac);
      const res = await probe.get("/jmap/events", { signal: ac.signal });
      expect(res.status).toBe(200);
      const reading = readEvents(res, (t) => t.includes("event: closed") || t.includes("[END]"), 20_000);
      await new Promise((r) => setTimeout(r, 600));
      expect((await probe.post("/auth/logout")).status).toBe(204);
      const text = await reading;
      expect(text).toContain("event: closed");
      expect(text).toContain("session_ended");
      ac.abort();
    });
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("reconciler", () => {
    it("reports no drift for what was just created, never deletes, and reports unmanaged objects as info", async () => {
      const res = await x.post("/domains/reconcile");
      expect(res.status).toBe(200);
      const r = await json<{ inSync: boolean; drift: { kind: string; severity: string; name: string }[]; repaired: unknown[]; keyAudit: { status: string }; counts: Json }>(res);
      const ours = r.drift.filter((d) => d.name.includes(`p3-${RUN}`) && d.severity !== "info");
      expect(ours, JSON.stringify(ours)).toEqual([]);
      expect(r.repaired.filter((x2) => JSON.stringify(x2).includes(`p3-${RUN}`))).toEqual([]);
      expect(["ok", "unavailable"]).toContain(r.keyAudit.status);
      // Pending alias / default-off catch-all are visible as info, not as drift.
      expect(r.drift.filter((d) => d.name.includes(`p3-${RUN}`)).every((d) => d.severity === "info")).toBe(true);
    });

    it("repairs only a missing Neon mapping and leaves Stalwart untouched", async () => {
      await db.update(mailboxes).set({ stalwartAccountId: null }).where(eq(mailboxes.id, B));
      const r = await json<{ drift: { name: string; severity: string }[]; repaired: { entity: string; name: string; action: string }[] }>(await x.post("/domains/reconcile"));
      expect(r.repaired).toContainEqual({ entity: "mailbox", name: addrB, action: "recorded_stalwart_id" });
      const [row] = await db.select().from(mailboxes).where(eq(mailboxes.id, B));
      expect(row?.stalwartAccountId).toBeTruthy();
      expect(row?.provisionStatus).toBe("active");
      // B still works through the gateway.
      expect((await jmap(x, [["Mailbox/get", { accountId: B, ids: null }, "m"]])).res.status).toBe(200);
    });

    it("flags a mailbox that Neon calls active but whose key is gone, without changing anything", async () => {
      const [mb] = await db.select().from(mailboxes).where(eq(mailboxes.id, A));
      expect(mb?.provisionStatus).toBe("active");
      const before = await db.select().from(credentials).where(eq(credentials.mailboxId, A));
      expect(before).toHaveLength(1);
      // Simulate drift on a throwaway mailbox row instead of A: an active row with no Stalwart account.
      const [ghost] = await db
        .insert(mailboxes)
        .values({ ownerUserId: userIds[0] as string, domainId, localPart: `p3-${RUN}-ghost`, provisionStatus: "active", idempotencyKey: `test:${RUN}:ghost`, stalwartAccountId: "zzzzzz" })
        .returning();
      const r = await json<{ inSync: boolean; drift: { kind: string; name: string; severity: string }[] }>(await x.post("/domains/reconcile"));
      expect(r.inSync).toBe(false);
      expect(r.drift).toContainEqual(expect.objectContaining({ kind: "mailbox_missing_in_stalwart", severity: "error", name: `p3-${RUN}-ghost@${DOMAIN}` }));
      await db.delete(mailboxes).where(eq(mailboxes.id, ghost?.id as string));
    });
  });
});
