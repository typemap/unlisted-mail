// Header-injection and send-budget probes against the real Worker app + local Stalwart + Neon dev DB (nothing leaves the machine).
// Each weakness was first reproduced as an `it.fails(...)`; all of them are fixed and are plain `it` now.
// Objects use the prefix `p3re-` (own cleanup, so parallel test files cannot destroy each other's live objects).
import "../integration/helpers/dev-env.js";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, gte, inArray, like } from "drizzle-orm";
import { createDb, schema } from "@pm/database";
import { accountKeyHash, createAdminUser, deleteLimitRows, hkdfSha256, hmacSha256, ipKeyHash, utf8 } from "@pm/auth";
import { createApp } from "../../apps/worker/src/app.js";
import type { Env } from "../../apps/worker/src/env.js";
import { pinnedFetch } from "../integration/helpers/pinned-fetch.js";
import { destroyP3ReObjects } from "../integration/helpers/stalwart-admin-cleanup.js";
import { JMAP_URL, checkAvailability, poll, type StalwartEnv } from "../integration/helpers/stalwart.js";

const availability = await checkAvailability();
const DATABASE_URL = process.env["DATABASE_URL"];
const SESSION_SECRET = process.env["SESSION_SECRET"];
const CREDENTIAL_WRAP_KEY = process.env["CREDENTIAL_WRAP_KEY"];
const PROVISIONING_KEY = process.env["STALWART_PROVISIONING_API_KEY"];
const ready = Boolean(availability.available && DATABASE_URL && SESSION_SECRET && CREDENTIAL_WRAP_KEY && PROVISIONING_KEY);
if (!ready) console.warn(`[jmap-header-injection-probes] SKIPPED: ${availability.available ? "dev secrets missing" : availability.reason}`);
const stalwartEnv = availability.env as StalwartEnv;

const RUN = randomBytes(3).toString("hex");
const ORIGIN = "http://localhost:5173";
const COOKIE = "__Host-pm_session";
const DOMAIN = `p3re-${RUN}.test`;
const STARTED = new Date();
const EVIL = "ceo@evil.example";
const IP = `2001:db8:5e9:${RUN.slice(0, 4)}::1`;

const env: Env = {
  ...(DATABASE_URL ? { DATABASE_URL } : {}),
  ...(SESSION_SECRET ? { SESSION_SECRET } : {}),
  ...(CREDENTIAL_WRAP_KEY ? { CREDENTIAL_WRAP_KEY } : {}),
  ...(PROVISIONING_KEY ? { STALWART_PROVISIONING_API_KEY: PROVISIONING_KEY } : {}),
  ...(process.env["STALWART_MAILBOX_ROLE_ID"] ? { STALWART_MAILBOX_ROLE_ID: process.env["STALWART_MAILBOX_ROLE_ID"] } : {}),
  STALWART_URL: JMAP_URL,
};
const app = createApp(undefined, { ...(ready ? { stalwartFetch: pinnedFetch(stalwartEnv.ca) } : {}) });

class Client {
  cookie: string | undefined;
  async call(method: string, urlPath: string, o: { body?: unknown; raw?: ConstructorParameters<typeof Response>[0]; headers?: Record<string, string>; env?: Env } = {}): Promise<Response> {
    const headers: Record<string, string> = { "CF-Connecting-IP": IP, ...o.headers };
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
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];

describe.skipIf(!ready)("header-injection and send-budget probes (Worker + Stalwart + Neon dev)", () => {
  const db = createDb(DATABASE_URL ?? "postgresql://unused");
  const { users, domains, securityEvents, rateLimits } = schema;
  const userIds: string[] = [];
  const creds = { login: `${RUN}-re@test.invalid`, password: `Pw-${RUN}-${randomBytes(6).toString("hex")}` };
  let x = new Client();
  let A = "";
  let B = "";
  let domainId = "";
  let addrA = "";
  let addrB = "";

  /** A new session per test (the per-session limiter is 120 requests per minute). */
  const fresh = async (): Promise<void> => {
    x = new Client();
    expect((await x.post("/auth/login", creds)).status).toBe(200);
  };
  const responses = (b: Json) => (b["methodResponses"] ?? []) as [string, Json, string][];
  async function jmap(calls: Call[], callEnv?: Env) {
    const res = await x.post("/jmap", { using: USING, methodCalls: calls }, callEnv ? { env: callEnv } : {});
    return { res, body: (await res.json()) as Json };
  }
  async function folder(account: string, role: string): Promise<string> {
    const { body } = await jmap([["Mailbox/get", { accountId: account, ids: null }, "m"]]);
    return ((responses(body)[0]?.[1]["list"] ?? []) as { id: string; role: string | null }[]).find((m) => m.role === role)?.id as string;
  }
  async function identityOf(account: string): Promise<string> {
    const { body } = await jmap([["Identity/get", { accountId: account, ids: null }, "i"]]);
    return ((responses(body)[0]?.[1]["list"] ?? []) as { id: string }[])[0]?.id as string;
  }
  const idem = (): Json => ({ $draft: true, [`$pm-idem-${crypto.randomUUID()}`]: true });
  const stamp = () => `Date: Mon, 14 Dec 2026 10:00:00 +0000\r\nMessage-ID: <${crypto.randomUUID()}@probe.test>\r\n`;

  /** Uploads `raw` and tries to import it. The gateway has no Email/import: the call must be refused. */
  async function tryImport(account: string, raw: string, subject: string) {
    const drafts = await folder(account, "drafts");
    const up = await x.call("POST", `/jmap/upload/${account}`, { raw: new TextEncoder().encode(raw), headers: { "Content-Type": "message/rfc822" } });
    const { blobId } = (await up.json()) as { blobId: string };
    const imp = await jmap([["Email/import", { accountId: account, emails: { i: { blobId, mailboxIds: { [drafts]: true }, keywords: idem() } } }, "imp"]]);
    const q = await jmap([["Email/query", { accountId: account, filter: { subject }, limit: 5 }, "q"]]);
    return { imp, stored: (responses(q.body)[0]?.[1]["ids"] ?? []) as string[] };
  }
  const submitCall = (identityId: string, emailId: string): Call => [
    "EmailSubmission/set",
    { accountId: A, create: { s: { identityId, emailId, envelope: { mailFrom: { email: addrA }, rcptTo: [{ email: addrB }] } } } },
    "s",
  ];
  const sentOk = (b: Json, index = 0): boolean => Boolean((responses(b)[index]?.[1]["created"] as Json | null | undefined)?.["s"]);
  const failType = (b: Json, index = 0): string | undefined => ((responses(b)[index]?.[1]["notCreated"] ?? {}) as Record<string, { type: string }>)["s"]?.type;

  /** The raw header block of what mailbox B received for `subject`, or undefined when nothing arrived. */
  async function deliveredHeaders(subject: string): Promise<string | undefined> {
    const id = await poll(async () => {
      const q = await jmap([["Email/query", { accountId: B, filter: { subject }, limit: 5 }, "q"]]);
      return ((responses(q.body)[0]?.[1]["ids"] ?? []) as string[])[0];
    }, { timeoutMs: 8000, intervalMs: 500 });
    if (!id) return undefined;
    const g = await jmap([["Email/get", { accountId: B, ids: [id], properties: ["blobId"] }, "g"]]);
    const blobId = ((responses(g.body)[0]?.[1]["list"] ?? []) as { blobId: string }[])[0]?.blobId as string;
    const raw = await (await x.get(`/jmap/download/${B}/${blobId}/m.eml`)).text();
    return raw.split(/\r\n\r\n/)[0] ?? raw;
  }

  const budgetKey = async (mailboxId: string): Promise<Uint8Array> => hmacSha256(await hkdfSha256(utf8(SESSION_SECRET as string), "pm:send-budget:v1", 32), utf8(mailboxId));
  const userBudgetKey = async (userId: string): Promise<Uint8Array> => hmacSha256(await hkdfSha256(utf8(SESSION_SECRET as string), "pm:send-user-budget:v1", 32), utf8(userId));
  const budgetCount = async (mailboxId: string): Promise<number> => {
    const [row] = await db.select().from(rateLimits).where(and(eq(rateLimits.scope, "send:budget"), eq(rateLimits.keyHash, await budgetKey(mailboxId))));
    return row?.count ?? 0;
  };

  /** Email/set create of a draft in A (from addrA to addrB) with extra fields, then submit `#d`. Returns the response and the subject. */
  async function draftAndSend(label: string, extra: Json, callEnv?: Env) {
    const drafts = await folder(A, "drafts");
    const identityId = await identityOf(A);
    const subject = `re-${label}-${RUN}`;
    const r = await jmap(
      [
        ["Email/set", { accountId: A, create: { d: { mailboxIds: { [drafts]: true }, keywords: idem(), from: [{ email: addrA }], to: [{ email: addrB }], subject, bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }], ...extra } } }, "e"],
        ["EmailSubmission/set", { accountId: A, create: { s: { identityId, emailId: "#d", envelope: { mailFrom: { email: addrA }, rcptTo: [{ email: addrB }] } } } }, "s"],
      ],
      callEnv,
    );
    return { r, subject };
  }

  beforeAll(async () => {
    userIds.push((await createAdminUser(db, creds)).id);
    await fresh();
    const d = await x.post("/domains", { name: DOMAIN });
    domainId = ((await d.json()) as Json)["id"] as string;
    const mk = async (lp: string) => (await (await x.post("/mailboxes", { localPart: `p3re-${RUN}-${lp}`, domainId })).json()) as Json;
    const a = await mk("a");
    const b = await mk("b");
    A = a["id"] as string;
    B = b["id"] as string;
    addrA = a["address"] as string;
    addrB = b["address"] as string;
  }, 120_000);

  afterAll(async () => {
    await destroyP3ReObjects(stalwartEnv).catch(() => undefined);
    if (userIds.length > 0) {
      await db.delete(securityEvents).where(inArray(securityEvents.userId, userIds));
      await db.delete(users).where(inArray(users.id, userIds));
    }
    await db.delete(domains).where(like(domains.name, `p3re-${RUN}%`));
    await db.delete(rateLimits).where(and(inArray(rateLimits.scope, ["send:idem", "send:budget", "send:user", "jmap:req", "upload:req", "admin:req"]), gte(rateLimits.windowStart, STARTED)));
    await deleteLimitRows(db, "login:account", [await accountKeyHash(SESSION_SECRET as string, creds.login)]);
    await deleteLimitRows(db, "login:ip", [await ipKeyHash(SESSION_SECRET as string, IP, new Date())]);
  });

  // -------------------------------------------------------------------------------------------------------
  describe("From enforcement: the stored message decides", () => {
    it("controls: Email/import is refused for every raw From spelling (nothing is imported, nothing can be submitted from an import)", async () => {
      await fresh();
      const cases: [string, string][] = [
        ["space-colon", `From: <${addrA}>\r\nFrom : <${EVIL}>\r\n`],
        ["tab-colon", `From: <${addrA}>\r\nFrom\t: <${EVIL}>\r\n`],
        ["upper", `From: <${addrA}>\r\nFROM: <${EVIL}>\r\n`],
        ["bare-lf", `From: <${addrA}>\nFrom: <${EVIL}>\n`],
        ["multi-address", `From: <${addrA}>, <${EVIL}>\r\n`],
        ["group", `From: Grp: <${addrA}>, <${EVIL}>;\r\n`],
        ["dup-sender", `From: <${addrA}>\r\nSender: <${addrA}>\r\nSender: <${EVIL}>\r\n`],
        ["evil-only", `From: <${EVIL}>\r\n`],
        ["no-from", `Subject: s\r\n`],
      ];
      for (const [label, hdr] of cases) {
        const subject = `re-h1-${label}-${RUN}`;
        const r = await tryImport(A, `${hdr}To: <${addrB}>\r\nSubject: ${subject}\r\n${stamp()}\r\nbody\r\n`, subject);
        expect(r.imp.res.status, label).toBe(400);
        expect(r.imp.body, label).toMatchObject({ code: "method_not_allowed" });
        expect(r.stored, `${label}: nothing imported`).toEqual([]);
        expect(await deliveredHeaders(subject), `${label}: nothing delivered`).toBeUndefined();
      }
    }, 180_000);

    it("controls: Email/import + submit in ONE request (`#i`) is refused as a whole; `#d` from another account is refused", async () => {
      await fresh();
      const drafts = await folder(A, "drafts");
      const identityId = await identityOf(A);
      const identityB = await identityOf(B);
      const subject = `re-imp-${RUN}`;
      const raw = `From: <${EVIL}>\r\nFrom: <${addrA}>\r\nTo: <${addrB}>\r\nSubject: ${subject}\r\n${stamp()}\r\nbody\r\n`;
      const up = await x.call("POST", `/jmap/upload/${A}`, { raw: new TextEncoder().encode(raw), headers: { "Content-Type": "message/rfc822" } });
      const { blobId } = (await up.json()) as { blobId: string };
      const one = await jmap([
        ["Email/import", { accountId: A, emails: { i: { blobId, mailboxIds: { [drafts]: true }, keywords: idem() } } }, "imp"],
        ["EmailSubmission/set", { accountId: A, create: { s: { identityId, emailId: "#i", envelope: { mailFrom: { email: addrA }, rcptTo: [{ email: addrB }] } } } }, "s"],
      ]);
      expect(one.res.status).toBe(400);
      expect(one.body).toMatchObject({ code: "method_not_allowed" });
      expect(await deliveredHeaders(subject), "nothing delivered").toBeUndefined();
      // creation id from account A used in a submission of account B
      const cross = await jmap([
        ["Email/set", { accountId: A, create: { d: { mailboxIds: { [drafts]: true }, keywords: idem(), from: [{ email: EVIL }], to: [{ email: addrB }], subject: `re-x-${RUN}`, bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } }, "e"],
        ["EmailSubmission/set", { accountId: B, create: { s: { identityId: identityB, emailId: "#d", envelope: { mailFrom: { email: addrB }, rcptTo: [{ email: addrA }] } } } }, "s"],
      ]);
      expect(failType(cross.body, 1)).toBe("invalidProperties");
    }, 60_000);

    it("controls: a RECEIVED message (From: someone else) cannot be submitted by its real id (the stored From is checked for real ids too)", async () => {
      await fresh();
      const subject = `re-recv-${RUN}`;
      const draftsB = await folder(B, "drafts");
      const identityB = await identityOf(B);
      const sent = await jmap([
        ["Email/set", { accountId: B, create: { d: { mailboxIds: { [draftsB]: true }, keywords: idem(), from: [{ email: addrB }], to: [{ email: addrA }], subject, bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } }, "e"],
        ["EmailSubmission/set", { accountId: B, create: { s: { identityId: identityB, emailId: "#d", envelope: { mailFrom: { email: addrB }, rcptTo: [{ email: addrA }] } } } }, "s"],
      ]);
      expect(sentOk(sent.body, 1)).toBe(true);
      const received = await poll(async () => {
        const q = await jmap([["Email/query", { accountId: A, filter: { subject }, limit: 5 }, "q"]]);
        return ((responses(q.body)[0]?.[1]["ids"] ?? []) as string[])[0];
      }, { timeoutMs: 8000, intervalMs: 500 });
      expect(received).toBeTruthy();
      const identityId = await identityOf(A);
      const r = await jmap([submitCall(identityId, received as string)]);
      expect(sentOk(r.body)).toBe(false);
      expect(failType(r.body)).toBe("forbiddenFrom");
    }, 90_000);

    it("controls: header property spellings in Email/set update are refused (403) or unknown (400); Email/copy is not a gateway method", async () => {
      await fresh();
      const drafts = await folder(A, "drafts");
      const c = await jmap([["Email/set", { accountId: A, create: { d: { mailboxIds: { [drafts]: true }, keywords: { $draft: true }, from: [{ email: addrA }], to: [{ email: addrB }], subject: "re-upd", bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } }, "c"]]);
      const id = ((responses(c.body)[0]?.[1]["created"] ?? {}) as Record<string, { id: string }>)["d"]?.id as string;
      for (const key of ["header:From", "HEADER:From", " header:From", "\theader:From", "Header:from:asText", "hEaDeR:From:asAddresses", "headers", "headers/0"]) {
        const r = await jmap([["Email/set", { accountId: A, update: { [id]: { [key]: "x" } } }, "u"]]);
        expect(r.res.status, key).toBe(403);
      }
      for (const key of ["header​:From", "from", "subject", "bodyStructure", "keywords/$x/../from"]) {
        const r = await jmap([["Email/set", { accountId: A, update: { [id]: { [key]: "x" } } }, "u"]]);
        expect(r.res.status, key).toBe(400);
      }
      const copy = await jmap([["Email/copy", { fromAccountId: A, accountId: B, create: {} }, "c"]]);
      expect(copy.body).toMatchObject({ code: "method_not_allowed" });
    }, 60_000);

    it("controls: Stalwart's id for an email is not reused after destroy (a verified real id cannot be swapped inside one request)", async () => {
      await fresh();
      const drafts = await folder(A, "drafts");
      const mk = (s: string): Json => ({ mailboxIds: { [drafts]: true }, keywords: { $draft: true }, from: [{ email: addrA }], to: [{ email: addrB }], subject: s, bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] });
      const first = await jmap([["Email/set", { accountId: A, create: { d: mk("re-id1") } }, "c"]]);
      const id1 = ((responses(first.body)[0]?.[1]["created"] ?? {}) as Record<string, { id: string }>)["d"]?.id as string;
      const second = await jmap([
        ["Email/set", { accountId: A, destroy: [id1] }, "d"],
        ["Email/set", { accountId: A, create: { n: mk("re-id2") } }, "c"],
      ]);
      const id2 = ((responses(second.body)[1]?.[1]["created"] ?? {}) as Record<string, { id: string }>)["n"]?.id as string;
      expect(id2).toBeTruthy();
      expect(id2).not.toBe(id1);
    }, 60_000);

    it("controls: a CRLF injected through messageId that adds a second From is refused at the allowlist (400), nothing is created", async () => {
      await fresh();
      const { r, subject } = await draftAndSend("crlf-from", { messageId: [`x@y>\r\nFrom: <${EVIL}`] });
      expect(r.res.status).toBe(400);
      expect(r.body).toMatchObject({ code: "invalid_arguments" });
      const q = await jmap([["Email/query", { accountId: A, filter: { subject }, limit: 5 }, "q"]]);
      expect(responses(q.body)[0]?.[1]["ids"], "no draft was created").toEqual([]);
    }, 60_000);

    // ---- header injection through Email/set and Email/import (fixed) ------------------------------------------------------------------------------
    // (a) `messageId`, `references` and `inReplyTo` used to be free strings that Stalwart wrote into the header block unescaped. A bare CR is
    // invisible to Stalwart's own parser, so the two-phase check passed while parsers that treat a bare CR as a line break read a second From.
    // Fix: msg-id shape + no control characters in any string of Email/set, and a raw header-block scan of the stored message before forwarding.
    for (const field of ["messageId", "references", "inReplyTo"] as const) {
      it(`a bare CR in ${field} cannot reach the wire (header smuggling of a second From)`, async () => {
        await fresh();
        const { r, subject } = await draftAndSend(`cr-${field}`, { [field]: [`x@y>\rFrom: <${EVIL}`] });
        expect(r.res.status, "refused at the allowlist").toBe(400);
        const headers = await deliveredHeaders(subject);
        expect(headers === undefined ? "refused" : /\r(?!\n)/.test(headers) ? "bare CR delivered" : "clean", `submission answered ${JSON.stringify(failType(r.body, 1) ?? "created")}`).not.toBe("bare CR delivered");
      }, 60_000);
    }

    // (b) the same injection with CRLF used to add arbitrary headers other than From/Sender: Reply-To, Return-Path, Bcc, MIME headers, a blank line.
    it("a CRLF in messageId cannot add arbitrary headers (Reply-To, Return-Path, X-*)", async () => {
      await fresh();
      const { r, subject } = await draftAndSend("crlf-other", { messageId: [`x@y>\r\nReply-To: <${EVIL}>\r\nReturn-Path: <${EVIL}>\r\nX-Pwn: 1`] });
      expect(r.res.status).toBe(400);
      const headers = await deliveredHeaders(subject);
      const injected = (headers ?? "").split("\r\n").filter((l) => /^(Reply-To|Return-Path|X-Pwn):/i.test(l));
      expect(injected, "injected header lines on the wire").toEqual([]);
    }, 60_000);

    // (b2) every other string field: CR, LF, NUL, DEL, NEL, LS, PS in subject, names, keywords, mailbox ids, part fields.
    it("control characters in any Email/set string are refused (subject, display name, keyword, part type/name/cid)", async () => {
      for (const c of ["\r", "\n", "\0", "\u007f", "\u0085", "\u2028", "\u2029"]) {
        await fresh();
        const tag = `re-ctl-${RUN}`;
        for (const extra of [
          { subject: `${tag} a${c}b` },
          { to: [{ name: `a${c}b`, email: addrB }] },
          { keywords: { ...idem(), [`k${c}k`]: true } },
          { textBody: [{ partId: "t", type: "text/plain", name: `a${c}b` }] },
          { attachments: [{ blobId: "b1", type: "text/plain", cid: `a${c}b` }] },
        ]) {
          const { r } = await draftAndSend("ctl", extra);
          expect(r.res.status, `${JSON.stringify(c)} ${Object.keys(extra)[0]}`).toBe(400);
        }
        const q = await jmap([["Email/query", { accountId: A, filter: { subject: tag }, limit: 5 }, "q"]]);
        expect(responses(q.body)[0]?.[1]["ids"], "nothing created").toEqual([]);
      }
    }, 120_000);

    // (c)/(d) Email/import took any blob, so a bare CR in a raw header (a Subject hiding `From: evil` behind a bare CR, or a From line pair that
    // Stalwart reads as the allowed address only) passed the check. The method is no longer in the allowlist.
    it("an imported message with a bare CR with a bare CR inside the header block cannot be imported or submitted (Email/import is refused)", async () => {
      await fresh();
      const subject = `re-h3c-${RUN}`;
      const r = await tryImport(A, `From: <${addrA}>\r\nTo: <${addrB}>\r\nSubject: ${subject}\rFrom: <${EVIL}>\r\n${stamp()}\r\nbody\r\n`, subject);
      expect(r.imp.res.status).toBe(400);
      expect(r.imp.body).toMatchObject({ code: "method_not_allowed" });
      expect(r.stored, "nothing imported").toEqual([]);
      expect(await deliveredHeaders(subject), "nothing delivered").toBeUndefined();
    }, 60_000);

    it("an imported message with a From pair `From: <evil>\\rFrom: <own>` (Stalwart reads only the own address) cannot be imported or submitted (Email/import is refused)", async () => {
      await fresh();
      const subject = `re-h3d-${RUN}`;
      const r = await tryImport(A, `From: <${EVIL}>\rFrom: <${addrA}>\r\nTo: <${addrB}>\r\nSubject: ${subject}\r\n${stamp()}\r\nbody\r\n`, subject);
      expect(r.imp.res.status).toBe(400);
      expect(r.imp.body).toMatchObject({ code: "method_not_allowed" });
      expect(r.stored, "nothing imported").toEqual([]);
      expect(await deliveredHeaders(subject), "nothing delivered").toBeUndefined();
    }, 60_000);
  });

  // -------------------------------------------------------------------------------------------------------
  describe("send budget", () => {
    const sendOne = (c: Client, account: string, drafts: string, identityId: string, from: string, to: string, tag: string, callEnv: Env) =>
      c.post(
        "/jmap",
        {
          using: USING,
          methodCalls: [
            ["Email/set", { accountId: account, create: { m: { mailboxIds: { [drafts]: true }, keywords: idem(), from: [{ email: from }], to: [{ email: to }], subject: `re-${tag}-${RUN}`, bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } }, "e"],
            ["EmailSubmission/set", { accountId: account, create: { s: { identityId, emailId: "#m", envelope: { mailFrom: { email: from }, rcptTo: [{ email: to }] } } } }, "s"],
          ],
        },
        { env: callEnv },
      );

    it("12 parallel sessions against a budget of 3 recipients: exactly 3 are accepted and the counter says 3", async () => {
      const small: Env = { ...env, SEND_DAILY_RECIPIENTS: "3" };
      await fresh();
      const drafts = await folder(B, "drafts");
      const identityB = await identityOf(B);
      const sessions: Client[] = [];
      for (let i = 0; i < 12; i++) {
        const c = new Client();
        expect((await c.post("/auth/login", creds)).status).toBe(200);
        sessions.push(c);
      }
      // earlier tests of this file may have sent from B (e.g. the received-message control): start from a clean counter
      await db.delete(rateLimits).where(and(eq(rateLimits.scope, "send:budget"), eq(rateLimits.keyHash, await budgetKey(B))));
      const before = await budgetCount(B);
      const results = await Promise.all(
        sessions.map(async (c, i) => {
          const res = await sendOne(c, B, drafts, identityB, addrB, addrA, `par${i}`, small);
          const body = (await res.json()) as Json;
          return { status: res.status, created: sentOk(body, 1) };
        }),
      );
      expect(results.filter((r) => r.created).length).toBe(3);
      expect(results.filter((r) => r.status === 429).length).toBe(9);
      expect((await budgetCount(B)) - before).toBe(3);
    }, 120_000);

    it("refunds cannot be farmed: implicit Email/set outcomes (onSuccessUpdateEmail / onSuccessDestroyEmail with bad targets) never give recipients back after a real send", async () => {
      const big: Env = { ...env, SEND_DAILY_RECIPIENTS: "1000" };
      const variants: Json[] = [
        {},
        { onSuccessUpdateEmail: { "#nope": { "keywords/$seen": true } } },
        { onSuccessUpdateEmail: { zzzzzzz: { "keywords/$seen": true } } },
        { onSuccessDestroyEmail: ["#nope"] },
        { onSuccessDestroyEmail: ["zzzzzzz"] },
        { onSuccessUpdateEmail: { "#s": { "mailboxIds/zzzz": true } } },
        { onSuccessUpdateEmail: { "#s": { mailboxIds: {} } } },
      ];
      for (const [i, v] of variants.entries()) {
        await fresh();
        const drafts = await folder(A, "drafts");
        const identityId = await identityOf(A);
        const before = await budgetCount(A);
        const subject = `re-refund${i}-${RUN}`;
        const r = await jmap(
          [
            ["Email/set", { accountId: A, create: { m: { mailboxIds: { [drafts]: true }, keywords: idem(), from: [{ email: addrA }], to: [{ email: addrB }], subject, bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } }, "e"],
            ["EmailSubmission/set", { accountId: A, create: { s: { identityId, emailId: "#m", envelope: { mailFrom: { email: addrA }, rcptTo: [{ email: addrB }, { email: addrB }, { email: addrB }] } } }, ...v }, "s"],
          ],
          big,
        );
        expect(sentOk(r.body, 1), `variant ${i} sent`).toBe(true);
        expect(await deliveredHeaders(subject), `variant ${i} delivered`).toBeTruthy();
        expect((await budgetCount(A)) - before, `variant ${i}: counter must keep the 3 recipients`).toBe(3);
      }
    }, 240_000);

    // The per-mailbox budget alone is multiplied by creating mailboxes (an admin session can). The per-user cap (scope `send:user`, key = user id) is not.
    it("the daily send budget is per user too, not only per mailbox (two mailboxes of one user must not send 2 x the user cap)", async () => {
      const small: Env = { ...env, SEND_DAILY_RECIPIENTS: "2", SEND_DAILY_RECIPIENTS_PER_USER: "2" };
      await fresh();
      // the user counter may hold earlier sends of this run: start from zero so the cap of 2 is what is measured
      await db.delete(rateLimits).where(and(eq(rateLimits.scope, "send:user"), eq(rateLimits.keyHash, await userBudgetKey(userIds[0] as string))));
      // two NEW mailboxes, so that no earlier test has used their budget
      const mk = async (lp: string) => (await (await x.post("/mailboxes", { localPart: `p3re-${RUN}-${lp}`, domainId })).json()) as Json;
      const c = await mk("c");
      const d = await mk("d");
      let accepted = 0;
      for (const [account, from, to] of [[c["id"] as string, c["address"] as string, d["address"] as string], [d["id"] as string, d["address"] as string, c["address"] as string]] as const) {
        const drafts = await folder(account, "drafts");
        const identityId = await identityOf(account);
        for (let i = 0; i < 2; i++) {
          const res = await sendOne(x, account, drafts, identityId, from, to, `multi${account.slice(0, 4)}${i}`, small);
          if (sentOk((await res.json()) as Json, 1)) accepted++;
        }
      }
      expect(accepted, "recipients one user could send with a user cap of 2").toBe(2);
    }, 120_000);

    it("over the per-user cap the request is refused with 429 + Retry-After and nothing is created", async () => {
      await fresh();
      await db.delete(rateLimits).where(and(eq(rateLimits.scope, "send:user"), eq(rateLimits.keyHash, await userBudgetKey(userIds[0] as string))));
      const tiny: Env = { ...env, SEND_DAILY_RECIPIENTS: "100", SEND_DAILY_RECIPIENTS_PER_USER: "1" };
      const drafts = await folder(A, "drafts");
      const identityId = await identityOf(A);
      const before = await budgetCount(A);
      const first = await sendOne(x, A, drafts, identityId, addrA, addrB, "usr1", tiny);
      expect(sentOk((await first.json()) as Json, 1)).toBe(true);
      const second = await sendOne(x, A, drafts, identityId, addrA, addrB, "usr2", tiny);
      expect(second.status).toBe(429);
      expect(Number(second.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await second.json()).toMatchObject({ code: "send_budget_exceeded" });
      expect((await budgetCount(A)) - before, "the refused request did not keep a mailbox reservation").toBe(1);
      const q = await jmap([["Email/query", { accountId: A, filter: { subject: `re-usr2-${RUN}` }, limit: 5 }, "q"]]);
      expect(responses(q.body)[0]?.[1]["ids"], "nothing created by the refused request").toEqual([]);
    }, 90_000);

    it("admin POST routes are rate limited per session (30 per minute) with 429 + Retry-After", async () => {
      await fresh();
      // Parallel burst so the whole run fits in the fixed 60 s window (sequential runs flaked across a window rollover).
      const started = Date.now();
      const all = await Promise.all(Array.from({ length: 32 }, () => x.post("/mailboxes", {})));
      expect(Date.now() - started, "burst must fit in one window").toBeLessThan(55_000);
      expect(all.filter((r) => r.status !== 429).every((r) => r.status === 400)).toBe(true);
      expect(all.filter((r) => r.status === 400).length).toBe(30);
      const limited = all.find((r) => r.status === 429);
      expect(limited?.status).toBe(429);
      expect(Number(limited?.headers.get("Retry-After"))).toBeGreaterThan(0);
      // another session is not affected
      await fresh();
      expect((await x.post("/mailboxes", {})).status).toBe(400);
    }, 60_000);
  });
});
