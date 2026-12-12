// JMAP gateway security probes against the real Worker app + local Stalwart + Neon dev DB (nothing leaves the machine).
// Weaknesses found here were first reproduced as `it.fails(...)`; they are fixed, and the tests are normal tests that keep the
// original assertions. Controls that held are plain `it`. Skipped loudly when the stack or
// the dev secrets are missing. Objects are prefixed `p3s01-` (not `p3-`): the cleanup of the mail-gateway tests removes every `p3-` object, which would destroy these while they run when both files run in parallel.
import "../integration/helpers/dev-env.js";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, gte, inArray, like } from "drizzle-orm";
import { createDb, schema } from "@pm/database";
import { createAdminUser } from "@pm/auth";
import { createApp } from "../../apps/worker/src/app.js";
import type { Env } from "../../apps/worker/src/env.js";
import { downloadBlob, type MailContext } from "../../packages/mail/src/index.js";
import { pinnedFetch } from "../integration/helpers/pinned-fetch.js";
import { destroyP3S01Objects } from "../integration/helpers/stalwart-admin-cleanup.js";
import { JMAP_URL, checkAvailability, poll, type StalwartEnv } from "../integration/helpers/stalwart.js";

const availability = await checkAvailability();
const DATABASE_URL = process.env["DATABASE_URL"];
const SESSION_SECRET = process.env["SESSION_SECRET"];
const CREDENTIAL_WRAP_KEY = process.env["CREDENTIAL_WRAP_KEY"];
const PROVISIONING_KEY = process.env["STALWART_PROVISIONING_API_KEY"];
const ready = Boolean(availability.available && DATABASE_URL && SESSION_SECRET && CREDENTIAL_WRAP_KEY && PROVISIONING_KEY);
if (!ready) {
  console.warn(`[jmap-gateway-probes] SKIPPED: ${availability.available ? "dev secrets missing" : availability.reason}`);
}
const stalwartEnv = availability.env as StalwartEnv;

const RUN = randomBytes(3).toString("hex");
const ORIGIN = "http://localhost:5173";
const COOKIE = "__Host-pm_session";
const DOMAIN = `p3s01-${RUN}.test`;
const STARTED = new Date();
const EVIL = "ceo@evil.example";

const env: Env = {
  ...(DATABASE_URL ? { DATABASE_URL } : {}),
  ...(SESSION_SECRET ? { SESSION_SECRET } : {}),
  ...(CREDENTIAL_WRAP_KEY ? { CREDENTIAL_WRAP_KEY } : {}),
  ...(PROVISIONING_KEY ? { STALWART_PROVISIONING_API_KEY: PROVISIONING_KEY } : {}),
  ...(process.env["STALWART_MAILBOX_ROLE_ID"] ? { STALWART_MAILBOX_ROLE_ID: process.env["STALWART_MAILBOX_ROLE_ID"] } : {}),
  STALWART_URL: JMAP_URL,
};
const app = createApp(undefined, { ...(ready ? { stalwartFetch: pinnedFetch(stalwartEnv.ca) } : {}) });

let ipCounter = 0;
class Client {
  cookie: string | undefined;
  readonly ip = `2001:db8:5e1:${RUN.slice(0, 4)}::${(++ipCounter).toString(16)}`;
  async call(method: string, urlPath: string, o: { body?: unknown; raw?: ConstructorParameters<typeof Response>[0]; headers?: Record<string, string>; env?: Env } = {}): Promise<Response> {
    const headers: Record<string, string> = { "CF-Connecting-IP": this.ip, ...o.headers };
    if (method !== "GET") {
      headers["Origin"] = ORIGIN;
      headers["X-Requested-With"] = "private-mail";
    }
    if (this.cookie) headers["Cookie"] = `${COOKIE}=${this.cookie}`;
    let body: ConstructorParameters<typeof Response>[0] | undefined = o.raw;
    if (o.body !== undefined) {
      body = JSON.stringify(o.body);
      headers["Content-Type"] = "application/json";
    }
    const res = await app.request(`/api/v1${urlPath}`, { method, headers, ...(body !== undefined ? { body } : {}) }, o.env ?? env);
    for (const sc of res.headers.getSetCookie()) {
      if (!sc.startsWith(`${COOKIE}=`)) continue;
      const value = sc.slice(COOKIE.length + 1, sc.indexOf(";"));
      this.cookie = value === "" ? undefined : value;
    }
    return res;
  }
  get = (p: string) => this.call("GET", p);
  post = (p: string, body?: unknown, o: { raw?: ConstructorParameters<typeof Response>[0]; headers?: Record<string, string>; env?: Env } = {}) =>
    this.call("POST", p, body === undefined ? o : { ...o, body });
}

type Json = Record<string, unknown>;
type Call = [string, Json, string];
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const CORE = "urn:ietf:params:jmap:core";
const USING = [CORE, MAIL, SUBMISSION];

/** True when `id` appears as a string value or an object key anywhere in the JSON (not as a substring: Stalwart ids are 1-3 characters). */
function containsId(value: unknown, id: string): boolean {
  if (typeof value === "string") return value === id;
  if (Array.isArray(value)) return value.some((v) => containsId(v, id));
  if (typeof value === "object" && value !== null) return Object.entries(value).some(([k, v]) => k === id || containsId(v, id));
  return false;
}

describe.skipIf(!ready)("JMAP gateway probes (Worker + Stalwart + Neon dev)", () => {
  const db = createDb(DATABASE_URL ?? "postgresql://unused");
  const { users, domains, mailboxes, securityEvents, rateLimits } = schema;
  const userIds: string[] = [];
  const x = new Client();
  const y = new Client();
  const everything: unknown[] = []; // every parsed response body, scanned for Stalwart ids at the end
  let A = "";
  let B = "";
  let C = ""; // y's mailbox
  let addrA = "";
  let addrB = "";
  let addrC = "";
  let stalwartIdA = "";
  let stalwartIdC = "";

  async function jmap(client: Client, calls: Call[], using: string[] = USING, callEnv?: Env) {
    const res = await client.post("/jmap", { using, methodCalls: calls }, callEnv ? { env: callEnv } : {});
    const body = (await res.json()) as Json;
    everything.push(body);
    return { res, body };
  }
  const responses = (b: Json) => (b["methodResponses"] ?? []) as [string, Json, string][];

  async function mkUser(label: string, client: Client): Promise<void> {
    const login = `${RUN}-s01${label}@test.invalid`;
    const password = `Pw-${RUN}-${randomBytes(6).toString("hex")}`;
    const user = await createAdminUser(db, { login, password });
    userIds.push(user.id);
    expect((await client.post("/auth/login", { login, password })).status).toBe(200);
  }

  async function folder(client: Client, account: string, role: string): Promise<string> {
    const { body } = await jmap(client, [["Mailbox/get", { accountId: account, ids: null }, "m"]]);
    const list = (responses(body)[0]?.[1]["list"] ?? []) as { id: string; role: string | null }[];
    return list.find((m) => m.role === role)?.id as string;
  }

  async function identityOf(client: Client, account: string): Promise<string> {
    const { body } = await jmap(client, [["Identity/get", { accountId: account, ids: null }, "i"]]);
    return ((responses(body)[0]?.[1]["list"] ?? []) as { id: string }[])[0]?.id as string;
  }

  /** What mailbox B (read by x) actually received for `subject`: JMAP `from` plus every raw From header. */
  async function receivedInB(subject: string): Promise<{ from: string[]; rawFrom: string[] } | undefined> {
    const hit = await poll(async () => {
      const { body } = await jmap(x, [
        ["Email/query", { accountId: B, filter: { subject }, limit: 5 }, "q"],
        ["Email/get", { accountId: B, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["from", "header:From:all"] }, "g"],
      ]);
      return ((responses(body)[1]?.[1]["list"] ?? []) as Json[])[0];
    }, { timeoutMs: 8000, intervalMs: 500 });
    if (!hit) return undefined;
    return {
      from: ((hit["from"] ?? []) as { email: string }[]).map((a) => a.email),
      rawFrom: ((hit["header:From:all"] ?? []) as string[]).map((s) => s.trim()),
    };
  }

  const submission = (account: string, identityId: string, emailId: string, mailFrom: string): Call => [
    "EmailSubmission/set",
    { accountId: account, create: { s: { identityId, emailId, envelope: { mailFrom: { email: mailFrom }, rcptTo: [{ email: addrB }] } } } },
    "s",
  ];

  beforeAll(async () => {
    await mkUser("x", x);
    await mkUser("y", y);
    const d = await x.post("/domains", { name: DOMAIN });
    const domainId = ((await d.json()) as Json)["id"] as string;
    const mk = async (c: Client, lp: string) => (await (await c.post("/mailboxes", { localPart: `p3s01-${RUN}-${lp}`, domainId })).json()) as Json;
    const a = await mk(x, "a");
    const b = await mk(x, "b");
    const cc = await mk(y, "c");
    A = a["id"] as string;
    B = b["id"] as string;
    C = cc["id"] as string;
    addrA = a["address"] as string;
    addrB = b["address"] as string;
    addrC = cc["address"] as string;
    const rows = await db.select().from(mailboxes).where(inArray(mailboxes.id, [A, C]));
    stalwartIdA = rows.find((r) => r.id === A)?.stalwartAccountId ?? "";
    stalwartIdC = rows.find((r) => r.id === C)?.stalwartAccountId ?? "";
    expect(stalwartIdA && stalwartIdC).toBeTruthy();
  }, 120_000);

  afterAll(async () => {
    await destroyP3S01Objects(stalwartEnv).catch(() => undefined);
    if (userIds.length > 0) {
      await db.delete(securityEvents).where(inArray(securityEvents.userId, userIds));
      await db.delete(users).where(inArray(users.id, userIds));
    }
    await db.delete(domains).where(like(domains.name, `p3s01-${RUN}%`));
    await db.delete(rateLimits).where(and(inArray(rateLimits.scope, ["send:idem", "send:budget", "send:user", "jmap:req", "upload:req", "admin:req"]), gte(rateLimits.windowStart, STARTED)));
  });

  // -------------------------------------------------------------------------------------------------------
  describe("From-header enforcement", () => {
    const draftBody = (drafts: string, from: string, subject: string, extra: Json = {}): Json => ({
      mailboxIds: { [drafts]: true },
      from: [{ email: from }],
      to: [{ email: addrB }],
      subject,
      bodyValues: { t: { value: "x" } },
      textBody: [{ partId: "t", type: "text/plain" }],
      ...extra,
    });
    const idem = (): Json => ({ keywords: { $draft: true, [`$pm-idem-${crypto.randomUUID()}`]: true } });

    // Regression: the gateway used to read the From of the FIRST Email/set that uses a creation id, Stalwart resolves
    // `#d` to the LAST one. A second Email/set re-using the id swaps the checked draft for a spoofed one.
    it("a creation id re-used by a second Email/set cannot change the From that is sent (own mailbox)", async () => {
      const drafts = await folder(x, A, "drafts");
      const identityId = await identityOf(x, A);
      const subject = `s01 reuse ${RUN}`;
      await jmap(x, [
        ["Email/set", { accountId: A, create: { d: draftBody(drafts, addrA, subject, idem()) } }, "e1"],
        ["Email/set", { accountId: A, create: { d: draftBody(drafts, EVIL, subject, { keywords: { $draft: true } }) } }, "e2"],
        submission(A, identityId, "#d", addrA),
      ]);
      const got = await receivedInB(subject);
      expect(got?.from ?? [], "spoofed From was delivered").not.toContain(EVIL);
    });

    // Same flaw seen as cross-user impersonation: y (own mailbox C) sends with the visible From of x's mailbox A.
    it("user Y cannot send with the visible From of user X's mailbox", async () => {
      const drafts = await folder(y, C, "drafts");
      const identityId = await identityOf(y, C);
      const subject = `s01 xuser ${RUN}`;
      await jmap(y, [
        ["Email/set", { accountId: C, create: { d: draftBody(drafts, addrC, subject, idem()) } }, "e1"],
        ["Email/set", { accountId: C, create: { d: draftBody(drafts, addrA, subject, { keywords: { $draft: true } }) } }, "e2"],
        submission(C, identityId, "#d", addrC),
      ]);
      const got = await receivedInB(subject);
      expect(got?.from ?? [], "Y impersonated X").not.toContain(addrA);
    });

    // Regression: a body-part `header:From` is merged into the message as a second From header; the gateway
    // only looks at top-level keys, and JMAP's `from` reports the LAST From header.
    it("`header:From` on bodyStructure cannot add a second From header", async () => {
      const drafts = await folder(x, A, "drafts");
      const identityId = await identityOf(x, A);
      const subject = `s01 bodypart ${RUN}`;
      await jmap(x, [
        ["Email/set", { accountId: A, create: { d: draftBody(drafts, addrA, subject, { ...idem(), textBody: undefined, bodyStructure: { partId: "t", type: "text/plain", "header:From": `<${EVIL}>` } }) } }, "e"],
        submission(A, identityId, "#d", addrA),
      ]);
      const got = await receivedInB(subject);
      expect(got?.rawFrom.length ?? 1, "more than one From header was delivered").toBe(1);
      expect(got?.from ?? []).not.toContain(EVIL);
    });

    // Email/import of a raw message with two From headers, the allowed one LAST. Email/import is no longer a gateway method at all.
    it("Email/import is refused, so a message with two From headers cannot enter or be submitted", async () => {
      const drafts = await folder(x, A, "drafts");
      const subject = `s01 import2from ${RUN}`;
      const raw = `From: <${EVIL}>\r\nFrom: <${addrA}>\r\nTo: <${addrB}>\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@probe.test>\r\nDate: Mon, 14 Dec 2026 10:00:00 +0000\r\n\r\nbody\r\n`;
      const up = await x.call("POST", `/jmap/upload/${A}`, { raw: new TextEncoder().encode(raw), headers: { "Content-Type": "message/rfc822" } });
      expect(up.status).toBe(201);
      const { blobId } = (await up.json()) as { blobId: string };
      const imp = await jmap(x, [["Email/import", { accountId: A, emails: { i: { blobId, mailboxIds: { [drafts]: true }, ...idem() } } }, "imp"]]);
      expect(imp.res.status).toBe(400);
      expect(imp.body).toMatchObject({ code: "method_not_allowed" });
      const q = await jmap(x, [["Email/query", { accountId: A, filter: { subject }, limit: 5 }, "q"]]);
      expect(responses(q.body)[0]?.[1]["ids"], "nothing was imported").toEqual([]);
      expect(await receivedInB(subject), "nothing was delivered").toBeUndefined();
    });

    // Two-phase submission: the draft is created, the stored headers are read back, and a wrong From or Sender
    // is answered per call with the JMAP SetError `forbiddenFrom` (HTTP 200, draft left in place, nothing submitted).
    it("controls: single wrong From, wrong Sender and a group From are refused with forbiddenFrom and nothing is sent", async () => {
      const drafts = await folder(x, A, "drafts");
      const identityId = await identityOf(x, A);
      for (const [label, extra] of [
        ["wrong from", { from: [{ email: EVIL }] }],
        ["wrong sender", { sender: [{ email: EVIL }] }],
        ["group", { from: [{ email: addrA }, { email: EVIL }] }],
      ] as [string, Json][]) {
        const subject = `s01 ctl ${label} ${RUN}`;
        const r = await jmap(x, [["Email/set", { accountId: A, create: { d: draftBody(drafts, addrA, subject, { ...idem(), ...extra }) } }, "e"], submission(A, identityId, "#d", addrA)]);
        expect(r.res.status, label).toBe(200);
        const [set, sub] = responses(r.body);
        expect(Object.keys((set?.[1]["created"] ?? {}) as Json), `${label}: draft left`).toEqual(["d"]);
        expect(sub?.[0], label).toBe("EmailSubmission/set");
        expect((sub?.[1]["notCreated"] as Record<string, { type: string }>)["s"]?.type, label).toBe("forbiddenFrom");
        expect(sub?.[1]["created"] ?? null, label).toBeNull();
        const q = await jmap(x, [["Email/query", { accountId: B, filter: { subject }, limit: 5 }, "q"]]);
        expect(responses(q.body)[0]?.[1]["ids"], `${label}: nothing delivered`).toEqual([]);
      }
    });

    it("controls: top-level header properties are refused with 403 header_property_forbidden", async () => {
      const drafts = await folder(x, A, "drafts");
      for (const extra of [{ "header:From:asAddresses": [{ email: EVIL }] }, { "header:Sender": EVIL }, { headers: [{ name: "From", value: EVIL }] }] as Json[]) {
        const r = await jmap(x, [["Email/set", { accountId: A, create: { d: draftBody(drafts, addrA, "s01 hdr", { ...idem(), ...extra }) } }, "e"]]);
        expect(r.res.status, JSON.stringify(extra)).toBe(403);
        expect(r.body).toMatchObject({ code: "header_property_forbidden" });
      }
    });

    it("controls: a creation id re-used across calls is refused before anything runs", async () => {
      const drafts = await folder(x, A, "drafts");
      const r = await jmap(x, [
        ["Email/set", { accountId: A, create: { d: draftBody(drafts, addrA, "s01 dup1", idem()) } }, "e1"],
        ["Email/set", { accountId: A, create: { d: draftBody(drafts, addrA, "s01 dup2", idem()) } }, "e2"],
      ]);
      expect(r.res.status).toBe(400);
      expect(r.body).toMatchObject({ code: "duplicate_creation_id" });
      const q = await jmap(x, [["Email/query", { accountId: A, filter: { subject: "s01 dup1" }, limit: 5 }, "q"]]);
      expect(responses(q.body)[0]?.[1]["ids"], "nothing was created").toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------------------
  describe("tenant isolation and information leakage", () => {
    it("a blob uploaded to another user's mailbox cannot be imported or downloaded through mine", async () => {
      const up = await x.call("POST", `/jmap/upload/${A}`, { raw: new TextEncoder().encode(`From: <${addrA}>\r\nSubject: s01 blob ${RUN}\r\n\r\nsecret\r\n`), headers: { "Content-Type": "message/rfc822" } });
      expect(up.status).toBe(201);
      const { blobId } = (await up.json()) as { blobId: string };
      const inboxC = await folder(y, C, "inbox");
      const imp = await jmap(y, [["Email/import", { accountId: C, emails: { i: { blobId, mailboxIds: { [inboxC]: true } } } }, "imp"]]);
      expect(imp.res.status).toBe(400);
      expect(imp.body).toMatchObject({ code: "method_not_allowed" });
      expect(Object.keys((responses(imp.body)[0]?.[1]["created"] ?? {}) as Json), "foreign blob imported").toEqual([]);
      expect((await y.get(`/jmap/download/${C}/${blobId}/x.txt`)).status).toBe(404);
    });

    it("Mailbox/set sharing properties are refused in every spelling", async () => {
      const inbox = await folder(x, A, "inbox");
      for (const upd of [{ "shareWith/anyone": { mayReadItems: true } }, { shareWith: { anyone: {} } }, { acl: {} }]) {
        const r = await jmap(x, [["Mailbox/set", { accountId: A, update: { [inbox]: upd } }, "m"]]);
        expect(r.res.status).toBe(403);
      }
    });

    it("no gateway response of this run exposes a Stalwart account id", () => {
      for (const id of [stalwartIdA, stalwartIdC]) expect(everything.some((b) => containsId(b, id)), `id ${id}`).toBe(false);
    });
  });

  // -------------------------------------------------------------------------------------------------------
  describe("download route", () => {
    it("filename tricks cannot inject headers; type is always octet-stream/attachment/sandbox", async () => {
      const up = await x.call("POST", `/jmap/upload/${A}`, { raw: new TextEncoder().encode("<html><script>1</script></html>"), headers: { "Content-Type": "text/html" } });
      const { blobId } = (await up.json()) as { blobId: string };
      for (const name of ["a%0d%0aSet-Cookie:%20x=1.txt", "%22;%20filename=%22evil.html", "%E2%80%AEtxt.exe", "x%00y", "a%2F..%2Fb"]) {
        const dl = await x.get(`/jmap/download/${A}/${blobId}/${name}`);
        expect(dl.status, name).toBe(200);
        expect(dl.headers.get("content-type")).toBe("application/octet-stream");
        expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
        expect(dl.headers.get("content-security-policy")).toBe("sandbox");
        expect(dl.headers.get("set-cookie")).toBeNull();
        const cd = dl.headers.get("content-disposition") ?? "";
        expect(cd.startsWith("attachment;"), cd).toBe(true);
        expect(cd).not.toMatch(/[\r\n]/);
        await dl.arrayBuffer();
      }
    });

    it("`.`/`..` segments in blobId or name stay below /jmap/download/<account>/ upstream", async () => {
      const seen: string[] = [];
      const ctx = {
        stalwartUrl: "https://stalwart.invalid",
        fetch: (input: string) => {
          seen.push(input);
          return Promise.resolve(new Response("x", { status: 200 }));
        },
      } as unknown as MailContext;
      const account = { mailboxId: A, stalwartAccountId: "acc1", key: "k" };
      for (const [blob, name] of [["..", "x"], ["..", ".."], ["x", ".."], [".", "."]] as const) {
        await downloadBlob(ctx, account, blob, name);
      }
      for (const u of seen) expect(new URL(u).pathname.startsWith("/jmap/download/acc1/"), u).toBe(true);
    });
  });

  // -------------------------------------------------------------------------------------------------------
  describe("send budget, recipient and download hardening", () => {
    const sendCalls = (account: string, drafts: string, identityId: string, from: string, rcpts: string[], subject: string): Call[] => [
      ["Email/set", { accountId: account, create: { m: { mailboxIds: { [drafts]: true }, keywords: { $draft: true, [`$pm-idem-${crypto.randomUUID()}`]: true }, from: [{ email: from }], to: rcpts.map((email) => ({ email })), subject, bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } }, "e"],
      ["EmailSubmission/set", { accountId: account, create: { s: { identityId, emailId: "#m", envelope: { mailFrom: { email: from }, rcptTo: rcpts.map((email) => ({ email })) } } } }, "s"],
    ];

    it("a mailbox has a daily recipient budget (SEND_DAILY_RECIPIENTS): over it the request is refused with 429 before anything is created", async () => {
      const small: Env = { ...env, SEND_DAILY_RECIPIENTS: "3" };
      const drafts = await folder(x, B, "drafts");
      const identityId = await identityOf(x, B);
      const first = await jmap(x, sendCalls(B, drafts, identityId, addrB, [addrA, addrC], `s01 budget1 ${RUN}`), USING, small);
      expect(first.res.status).toBe(200);
      expect(Object.keys((responses(first.body)[1]?.[1]["created"] ?? {}) as Json), "first submission accepted (2 of 3)").toEqual(["s"]);
      const subject = `s01 budget2 ${RUN}`;
      const second = await jmap(x, sendCalls(B, drafts, identityId, addrB, [addrA, addrC], subject), USING, small);
      expect(second.res.status).toBe(429);
      expect(second.res.headers.get("retry-after")).toMatch(/^\d+$/);
      expect(second.res.headers.get("content-type")).toMatch(/application\/problem\+json/);
      expect(second.body).toMatchObject({ code: "send_budget_exceeded", status: 429 });
      const q = await jmap(x, [["Email/query", { accountId: B, filter: { subject }, limit: 5 }, "q"]]);
      expect(responses(q.body)[0]?.[1]["ids"], "refused before the draft was created").toEqual([]);
      const third = await jmap(x, sendCalls(B, drafts, identityId, addrB, [addrA], `s01 budget3 ${RUN}`), USING, small);
      expect(Object.keys((responses(third.body)[1]?.[1]["created"] ?? {}) as Json), "the remaining 1 of 3").toEqual(["s"]);
    }, 60_000);

    it("a submission Stalwart refuses gives its recipients back to the budget", async () => {
      const small: Env = { ...env, SEND_DAILY_RECIPIENTS: "3" };
      const drafts = await folder(y, C, "drafts");
      for (let i = 0; i < 3; i++) {
        const r = await jmap(y, sendCalls(C, drafts, "no-such-identity", addrC, [addrA, addrB, addrC], `s01 refund${i} ${RUN}`), USING, small);
        expect(r.res.status, `attempt ${i} must not hit the budget`).toBe(200);
        expect((responses(r.body)[1]?.[1]["notCreated"] as Record<string, unknown>)["s"], "refused by Stalwart").toBeTruthy();
      }
    }, 60_000);

    it("more than 50 recipients in one request are refused", async () => {
      const drafts = await folder(x, A, "drafts");
      const identityId = await identityOf(x, A);
      const rcpts = Array.from({ length: 51 }, (_, i) => `r${i}@example.test`);
      const r = await jmap(x, sendCalls(A, drafts, identityId, addrA, rcpts, "s01 many"));
      expect(r.res.status).toBe(400);
      expect(r.body).toMatchObject({ code: "too_many_recipients" });
    });

    it("POST /jmap is limited per session: 130 parallel requests -> exactly 120 reach the handler, the rest get 429 problem+json", async () => {
      const z = new Client();
      await mkUser("z", z);
      const tries = await Promise.all(Array.from({ length: 130 }, () => z.post("/jmap", undefined, { raw: "{", headers: { "Content-Type": "application/json" } })));
      expect(tries.filter((r) => r.status === 400).length).toBe(120);
      const limited = tries.filter((r) => r.status === 429);
      expect(limited.length).toBe(10);
      expect(limited[0]?.headers.get("retry-after")).toMatch(/^\d+$/);
      expect(limited[0]?.headers.get("content-type")).toMatch(/application\/problem\+json/);
      expect(await limited[0]?.json()).toMatchObject({ code: "rate_limited" });
      expect((await x.get("/jmap/session")).status, "another session is unaffected").toBe(200);
    }, 120_000);

    it("uploads: over 25 MiB is refused (413) with or without a declared length; empty is refused", async () => {
      const big = new Uint8Array(25 * 1024 * 1024 + 1);
      const declared = await x.call("POST", `/jmap/upload/${A}`, { raw: big, headers: { "Content-Type": "application/octet-stream", "Content-Length": String(big.byteLength) } });
      expect(declared.status).toBe(413);
      const streamed = await x.call("POST", `/jmap/upload/${A}`, { raw: big, headers: { "Content-Type": "application/octet-stream" } }); // no declared length: counted while reading
      expect(streamed.status).toBe(413);
      expect((await x.call("POST", `/jmap/upload/${A}`, { raw: new Uint8Array(0), headers: { "Content-Type": "application/octet-stream" } })).status).toBe(400);
    }, 60_000);

    it("SSE: at most 5 open event streams per session; closing one frees a slot", async () => {
      const w = new Client();
      await mkUser("w", w);
      const none = await w.get("/jmap/events");
      expect(none.status, "no mailboxes -> an empty relay is still a stream slot").toBeLessThan(500);
      await none.body?.cancel();
      const open: Response[] = [];
      for (let i = 0; i < 5; i++) {
        const r = await x.get(`/jmap/events?mailboxIds=${A}`);
        expect(r.status, `stream ${i}`).toBe(200);
        open.push(r);
      }
      const sixth = await x.get(`/jmap/events?mailboxIds=${A}`);
      expect(sixth.status).toBe(429);
      expect(sixth.headers.get("retry-after")).toBeTruthy();
      await open[0]?.body?.cancel();
      await new Promise((r) => setTimeout(r, 100));
      const again = await x.get(`/jmap/events?mailboxIds=${A}`);
      expect(again.status).toBe(200);
      for (const r of [...open.slice(1), again]) await r.body?.cancel();
    }, 60_000);

    it("Stalwart error descriptions never reach the browser (method errors and per-object SetErrors)", async () => {
      const drafts = await folder(x, A, "drafts");
      const blob = `no-such-blob-${RUN}`;
      const r = await jmap(x, [
        ["Email/set", { accountId: A, create: { d: { mailboxIds: { [drafts]: true }, from: [{ email: addrA }], to: [{ email: addrB }], subject: "s01 l5", bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }], attachments: [{ blobId: blob, type: "text/plain", name: "a.txt" }] } } }, "e"],
        ["Email/changes", { accountId: A, sinceState: `bogus-state-${RUN}` }, "c"],
      ]);
      const [set, changes] = responses(r.body);
      const failure = ((set?.[1]["notCreated"] ?? {}) as Record<string, { type: string; description: string }>)["d"];
      expect(failure?.type).toBeTruthy();
      expect(failure?.description).toMatch(/^[A-Z][^]*\.$/);
      expect(changes?.[0]).toBe("error");
      expect(typeof changes?.[1]["description"]).toBe("string");
      const text = JSON.stringify(r.body);
      expect(text).not.toContain(blob);
      expect(text).not.toContain(`bogus-state-${RUN}`);
    });

    it("/health is static for everyone; the detailed check needs an administrator session", async () => {
      const anon = await new Client().get("/health");
      expect(anon.status).toBe(200);
      expect(await anon.json()).toEqual({ status: "ok" });
      expect((await new Client().get("/health/details")).status).toBe(401);
      const detail = await x.get("/health/details");
      const body = (await detail.json()) as { status: string; checks: Record<string, string> };
      expect(body.checks["database"]).toBe("ok");
      expect(Object.keys(body.checks).sort()).toEqual(["database", "stalwart"]);
    });
  });
});
