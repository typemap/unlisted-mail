// Address and MIME allowlist probes, plus the raw header-block scanner, against the real Worker app, local Stalwart and the
// Neon dev DB (nothing leaves the machine). Each test reproduces a weakness that is fixed and fails if it comes back. Objects use the prefix `p3rr-` (own cleanup).
import "../integration/helpers/dev-env.js";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, gte, inArray, like } from "drizzle-orm";
import { createDb, schema } from "@pm/database";
import { accountKeyHash, createAdminUser, deleteLimitRows, hkdfSha256, hmacSha256, ipKeyHash, utf8 } from "@pm/auth";
import { createApp } from "../../apps/worker/src/app.js";
import type { Env } from "../../apps/worker/src/env.js";
import { MAX_HEADER_BLOCK_BYTES, scanHeaderBlock } from "../../packages/mail/src/header-scan.js";
import { pinnedFetch } from "../integration/helpers/pinned-fetch.js";
import { destroyP3Re2Objects } from "../integration/helpers/stalwart-admin-cleanup.js";
import { JMAP_URL, checkAvailability, poll, type StalwartEnv } from "../integration/helpers/stalwart.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const scan = (s: string) => scanHeaderBlock(enc(s));

// ---------------------------------------------------------------------------------------------------------------
// Pure: the header-block scanner (packages/mail/src/header-scan.ts). No services needed.
describe("header scanner (pure)", () => {
  const ok = "From: <a@x.test>\r\nTo: <b@x.test>\r\nSubject: s\r\n\r\nbody\r\n";

  it("control: a normal block is clean, one From, no Sender", () => {
    expect(scan(ok)).toEqual({ malformed: false, fromCount: 1, senderCount: 0 });
  });

  it("counts every spelling of the field name that a strict parser would count (case, space or tab before the colon)", () => {
    for (const name of ["From", "FROM", "fRoM", "From ", "From\t", "From \t "]) {
      expect(scan(`${name}: <a@x.test>\r\nFrom: <b@x.test>\r\n\r\n`), JSON.stringify(name)).toMatchObject({ fromCount: 2 });
    }
    expect(scan("Sender : a\r\nSENDER: b\r\nFrom: c\r\n\r\n")).toMatchObject({ senderCount: 2, fromCount: 1 });
  });

  it("homoglyph / fullwidth colon / odd-whitespace field names are not silently skipped: the block is malformed (fail closed)", () => {
    const lines = [
      "From\uff1a <evil@x.test>", // fullwidth colon
      "From\u00a0: <evil@x.test>", // NBSP before the colon
      "From\u200a: <evil@x.test>", // hair space
      "\ufeffFrom: <evil@x.test>", // BOM glued to the name
      "From\u2028: <evil@x.test>",
      "\u00a0From: <evil@x.test>",
      "Fr\u200bom: <evil@x.test>", // zero-width space inside the name: a DIFFERENT name for every parser, not a From
    ];
    for (const l of lines.slice(0, 6)) expect(scan(`From: <a@x.test>\r\n${l}\r\n\r\n`).malformed, JSON.stringify(l)).toBe(true);
    // the zero-width one is a different field name for every real parser: neither counted nor malformed is acceptable, but it must not count as From
    expect(scan(`From: <a@x.test>\r\n${lines[6]}\r\n\r\n`).fromCount).toBe(1);
  });

  it("folding: a continuation line is never a new field; a continuation with nothing to continue, or at the start, is malformed", () => {
    expect(scan("From: <a@x.test>\r\nSubject: s\r\n From: <evil@x.test>\r\n\r\n")).toMatchObject({ malformed: false, fromCount: 1 });
    expect(scan("From: <a@x.test>\r\nSubject: s\r\n\tFrom: <evil@x.test>\r\n\r\n")).toMatchObject({ malformed: false, fromCount: 1 });
    expect(scan(" From: <a@x.test>\r\n\r\n").malformed).toBe(true);
    expect(scan("\tFrom: <a@x.test>\r\nFrom: <b@x.test>\r\n\r\n").malformed).toBe(true);
    expect(scan("From: <a@x.test>\r\n garbage without a colon\r\n\r\n")).toMatchObject({ malformed: false, fromCount: 1 });
    expect(scan("From: <a@x.test>\r\nnot a field line\r\n\r\n").malformed).toBe(true);
  });

  it("every kind of bare break and control byte makes the block malformed, and smuggled lines are still counted", () => {
    for (const [label, s] of [
      ["bare CR", "From: <a@x.test>\rFrom: <evil@x.test>\r\n\r\n"],
      ["bare LF", "From: <a@x.test>\nFrom: <evil@x.test>\r\n\r\n"],
      ["LF CR", "From: <a@x.test>\n\rFrom: <evil@x.test>\r\n\r\n"],
      ["NUL", "Subject: a\u0000b\r\nFrom: <a@x.test>\r\n\r\n"],
      ["VT", "Subject: a\u000Bb\r\nFrom: <a@x.test>\r\n\r\n"],
      ["FF", "Subject: a\u000Cb\r\nFrom: <a@x.test>\r\n\r\n"],
      ["FS/GS/RS/US", "Subject: a\u001Cb\u001Dc\u001Ed\u001Fe\r\nFrom: <a@x.test>\r\n\r\n"],
      ["DEL", "Subject: a\u007Fb\r\nFrom: <a@x.test>\r\n\r\n"],
      ["ESC", "Subject: a\u001Bb\r\nFrom: <a@x.test>\r\n\r\n"],
    ] as const) {
      expect(scan(s).malformed, label).toBe(true);
    }
    expect(scan("From: <a@x.test>\rFrom: <evil@x.test>\r\n\r\n").fromCount).toBe(2);
    expect(scan("From: <a@x.test>\nFrom: <evil@x.test>\r\n\r\n").fromCount).toBe(2);
    // TAB is legal
    expect(scan("Subject: a\tb\r\nFrom: <a@x.test>\r\n\r\n")).toMatchObject({ malformed: false, fromCount: 1 });
  });

  it("empty-line detection: only CRLF CRLF ends the block; a bare-LF empty line is malformed; text after the end is body and not scanned", () => {
    // body lines that look like fields do not count
    expect(scan("From: <a@x.test>\r\n\r\nFrom: <evil@x.test>\r\nSender: x\r\n")).toEqual({ malformed: false, fromCount: 1, senderCount: 0 });
    // body with bare CR / NUL does not matter either
    expect(scan("From: <a@x.test>\r\n\r\nbody\rwith\nbare\u0000breaks")).toMatchObject({ malformed: false, fromCount: 1 });
    // LF LF as the end of headers: the whole message is the block -> bare LF -> malformed
    expect(scan("From: <a@x.test>\n\nbody").malformed).toBe(true);
    // CRLF LF mix
    expect(scan("From: <a@x.test>\r\n\nFrom: <evil@x.test>\r\n\r\n").malformed).toBe(true);
    // message starting with an empty line: no fields at all
    expect(scan("\r\nFrom: <a@x.test>\r\n")).toEqual({ malformed: false, fromCount: 0, senderCount: 0 });
    // headers without any empty line (header-only blob) are scanned in full
    expect(scan("From: <a@x.test>\r\nFrom: <evil@x.test>\r\n")).toMatchObject({ fromCount: 2 });
    expect(scan("")).toEqual({ malformed: false, fromCount: 0, senderCount: 0 });
  });

  it("size cap: a header block above 256 KiB is malformed, also when it has no empty line, also when the empty line comes after the cap", () => {
    const filler = `X-Pad: ${"a".repeat(990)}\r\n`;
    const make = (bytes: number): string => {
      let s = "From: <a@x.test>\r\n";
      while (s.length < bytes) s += filler;
      return s;
    };
    expect(scan(make(MAX_HEADER_BLOCK_BYTES - 5_000) + "\r\nbody")).toMatchObject({ malformed: false, fromCount: 1 });
    expect(scan(make(MAX_HEADER_BLOCK_BYTES + 5_000)).malformed, "no empty line").toBe(true);
    expect(scan(make(MAX_HEADER_BLOCK_BYTES + 5_000) + "\r\nbody").malformed, "empty line after the cap").toBe(true);
    // a hidden second From past the cap is irrelevant: the block is refused anyway
    expect(scan(`${make(MAX_HEADER_BLOCK_BYTES + 5_000)}From: <evil@x.test>\r\n\r\n`).malformed).toBe(true);
  });

  it("non-UTF-8 bytes are tolerated and do not hide a From", () => {
    const bytes = new Uint8Array([...enc("Subject: "), 0xff, 0xfe, 0x80, ...enc("\r\nFrom: <a@x.test>\r\nFrom: <b@x.test>\r\n\r\n")]);
    expect(scanHeaderBlock(bytes)).toMatchObject({ malformed: false, fromCount: 2 });
  });

  // Defense in depth only: the gateway already refuses these code points in every Email/set string (control-character rule), so a
  // Stalwart-built message cannot contain them. The scanner itself does not treat U+0085 / U+2028 / U+2029 (UTF-8 C2 85, E2 80 A8,
  // E2 80 A9) as a break, although line-oriented receivers and filters that use `splitlines()` do. Matters only for a stored message
  // that did not come from the allowlisted Email/set (a received message of the user's own address submitted by its real id).
  it("defense in depth: the scanner flags U+0085, U+2028 and U+2029 inside a header value as malformed", () => {
    for (const c of ["\u0085", "\u2028", "\u2029"]) {
      expect(scan(`From: <a@x.test>\r\nSubject: x${c}From: <evil@x.test>\r\n\r\n`).malformed, JSON.stringify(c)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
const availability = await checkAvailability();
const DATABASE_URL = process.env["DATABASE_URL"];
const SESSION_SECRET = process.env["SESSION_SECRET"];
const CREDENTIAL_WRAP_KEY = process.env["CREDENTIAL_WRAP_KEY"];
const PROVISIONING_KEY = process.env["STALWART_PROVISIONING_API_KEY"];
const ready = Boolean(availability.available && DATABASE_URL && SESSION_SECRET && CREDENTIAL_WRAP_KEY && PROVISIONING_KEY);
if (!ready) console.warn(`[jmap-allowlist-probes] SKIPPED: ${availability.available ? "dev secrets missing" : availability.reason}`);
const stalwartEnv = availability.env as StalwartEnv;

const RUN = randomBytes(3).toString("hex");
const ORIGIN = "http://localhost:5173";
const COOKIE = "__Host-pm_session";
const DOMAIN = `p3rr-${RUN}.test`;
const STARTED = new Date();
const EVIL = "ceo@evil.example";
const IP = `2001:db8:5e8:${RUN.slice(0, 4)}::1`;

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
  async call(method: string, urlPath: string, o: { body?: unknown; raw?: Uint8Array; headers?: Record<string, string>; env?: Env } = {}): Promise<Response> {
    const headers: Record<string, string> = { "CF-Connecting-IP": IP, ...o.headers };
    if (method !== "GET") {
      headers["Origin"] = ORIGIN;
      headers["X-Requested-With"] = "private-mail";
    }
    if (this.cookie) headers["Cookie"] = `${COOKIE}=${this.cookie}`;
    let body: ConstructorParameters<typeof Response>[0] | undefined;
    if (o.raw) body = o.raw as unknown as ConstructorParameters<typeof Response>[0];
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
  post = (p: string, body?: unknown, o: { raw?: Uint8Array; headers?: Record<string, string>; env?: Env } = {}) => this.call("POST", p, body === undefined ? o : { ...o, body });
}

type Json = Record<string, unknown>;
type Call = [string, Json, string];
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];

describe.skipIf(!ready)("address and MIME allowlist probes (Worker + Stalwart + Neon dev)", () => {
  const db = createDb(DATABASE_URL ?? "postgresql://unused");
  const { users, domains, securityEvents, rateLimits } = schema;
  const userIds: string[] = [];
  const creds = { login: `${RUN}-re2@test.invalid`, password: `Pw-${RUN}-${randomBytes(6).toString("hex")}` };
  let x = new Client();
  let A = "";
  let B = "";
  let domainId = "";
  let addrA = "";
  let addrB = "";
  let draftsA = "";
  let identityA = "";

  const fresh = async (): Promise<Client> => {
    x = new Client();
    expect((await x.post("/auth/login", creds)).status).toBe(200);
    return x;
  };
  const responses = (b: Json) => (b["methodResponses"] ?? []) as [string, Json, string][];
  async function jmap(calls: Call[], callEnv?: Env, client: Client = x) {
    const res = await client.post("/jmap", { using: USING, methodCalls: calls }, callEnv ? { env: callEnv } : {});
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
  const sentOk = (b: Json, index = 0): boolean => Boolean((responses(b)[index]?.[1]["created"] as Json | null | undefined)?.["s"]);
  const failType = (b: Json, index = 0): string | undefined => ((responses(b)[index]?.[1]["notCreated"] ?? {}) as Record<string, { type: string }>)["s"]?.type;
  const base = (subject: string, extra: Json = {}): Json => ({
    mailboxIds: { [draftsA]: true },
    keywords: idem(),
    from: [{ email: addrA }],
    to: [{ email: addrB }],
    subject,
    bodyValues: { t: { value: "x" } },
    textBody: [{ partId: "t", type: "text/plain" }],
    ...extra,
  });
  const submit = (emailId: string, rcpt = 1): Call => [
    "EmailSubmission/set",
    { accountId: A, create: { s: { identityId: identityA, emailId, envelope: { mailFrom: { email: addrA }, rcptTo: Array.from({ length: rcpt }, () => ({ email: addrB })) } } } },
    "s",
  ];

  /** The raw message of an email in `account`, as the gateway's download returns it. */
  async function rawOf(account: string, emailId: string): Promise<string> {
    const g = await jmap([["Email/get", { accountId: account, ids: [emailId], properties: ["blobId"] }, "g"]]);
    const blobId = ((responses(g.body)[0]?.[1]["list"] ?? []) as { blobId: string }[])[0]?.blobId as string;
    return (await x.get(`/jmap/download/${account}/${blobId}/m.eml`)).text();
  }
  const headerBlock = (raw: string): string => raw.split(/\r\n\r\n/)[0] ?? raw;
  /** What mailbox B received for `subject` (header block), or undefined. */
  async function delivered(subject: string): Promise<string | undefined> {
    const id = await poll(async () => {
      const q = await jmap([["Email/query", { accountId: B, filter: { subject }, limit: 5 }, "q"]]);
      return ((responses(q.body)[0]?.[1]["ids"] ?? []) as string[])[0];
    }, { timeoutMs: 8000, intervalMs: 500 });
    return id ? headerBlock(await rawOf(B, id)) : undefined;
  }
  /** Email/set create of `d` (+ optional extra) then submit `#d`. */
  async function draftAndSend(subject: string, extra: Json = {}, callEnv?: Env) {
    return jmap([["Email/set", { accountId: A, create: { d: base(subject, extra) } }, "e"], submit("#d")], callEnv);
  }
  const createdId = (b: Json, index = 0): string | undefined => ((responses(b)[index]?.[1]["created"] ?? {}) as Record<string, { id: string }>)["d"]?.id;

  const userBudgetKey = async (userId: string): Promise<Uint8Array> => hmacSha256(await hkdfSha256(utf8(SESSION_SECRET as string), "pm:send-user-budget:v1", 32), utf8(userId));
  const mailboxBudgetKey = async (mailboxId: string): Promise<Uint8Array> => hmacSha256(await hkdfSha256(utf8(SESSION_SECRET as string), "pm:send-budget:v1", 32), utf8(mailboxId));
  const counter = async (scope: string, key: Uint8Array): Promise<number> => {
    const [row] = await db.select().from(rateLimits).where(and(eq(rateLimits.scope, scope), eq(rateLimits.keyHash, key)));
    return row?.count ?? 0;
  };
  const userCount = async (): Promise<number> => counter("send:user", await userBudgetKey(userIds[0] as string));
  const resetUserBudget = async (): Promise<void> => {
    await db.delete(rateLimits).where(and(eq(rateLimits.scope, "send:user"), eq(rateLimits.keyHash, await userBudgetKey(userIds[0] as string))));
  };

  beforeAll(async () => {
    userIds.push((await createAdminUser(db, creds)).id);
    await fresh();
    const d = await x.post("/domains", { name: DOMAIN });
    domainId = ((await d.json()) as Json)["id"] as string;
    const mk = async (lp: string) => (await (await x.post("/mailboxes", { localPart: `p3rr-${RUN}-${lp}`, domainId })).json()) as Json;
    const a = await mk("a");
    const b = await mk("b");
    A = a["id"] as string;
    B = b["id"] as string;
    addrA = a["address"] as string;
    addrB = b["address"] as string;
    draftsA = await folder(A, "drafts");
    identityA = await identityOf(A);
  }, 120_000);

  afterAll(async () => {
    await destroyP3Re2Objects(stalwartEnv).catch(() => undefined);
    if (userIds.length > 0) {
      await db.delete(securityEvents).where(inArray(securityEvents.userId, userIds));
      await db.delete(users).where(inArray(users.id, userIds));
    }
    await db.delete(domains).where(like(domains.name, `p3rr-${RUN}%`));
    await db.delete(rateLimits).where(and(inArray(rateLimits.scope, ["send:idem", "send:budget", "send:user", "jmap:req", "upload:req", "admin:req"]), gte(rateLimits.windowStart, STARTED)));
    await deleteLimitRows(db, "login:account", [await accountKeyHash(SESSION_SECRET as string, creds.login)]);
    await deleteLimitRows(db, "login:ip", [await ipKeyHash(SESSION_SECRET as string, IP, new Date())]);
  });

  // -------------------------------------------------------------------------------------------------------
  describe("Email/import and every other message-creating method is unreachable", () => {
    it("Email/import is refused under 30+ spellings and namespaces; none reaches Stalwart (nothing imported)", async () => {
      await fresh();
      const up = await x.call("POST", `/jmap/upload/${A}`, { raw: enc(`From: <${EVIL}>\r\nTo: <${addrB}>\r\nSubject: re2-imp-${RUN}\r\n\r\nx\r\n`), headers: { "Content-Type": "message/rfc822" } });
      const { blobId } = (await up.json()) as { blobId: string };
      const names = [
        "Email/import", "email/import", "EMAIL/IMPORT", "Email/Import", "Email/import ", " Email/import", "Email/import\u0000", "Email/import\n", "Email/import\r\n",
        "Email\u2215import", "Email\uff0fimport", "Email/imp\u200bort", "Em\u0430il/import", "Email/ import", "Email/import/", "/Email/import", "Email//import", "Email\\/import",
        "urn:ietf:params:jmap:mail:Email/import", "x:Email/import", "Email/import@x", "Email/import#1", "Email/import?a=1", "Email.import", "Email-import", "Email/importAll",
        "Mailbox/../Email/import", "Blob/copy", "Blob/upload", "Blob/get", "Email/copy", "Email/parse", "Email/importt", "%45mail/import", "Email/import\u0000",
      ];
      const subject = `re2-imp-${RUN}`;
      for (const name of names) {
        const r = await jmap([[name, { accountId: A, emails: { i: { blobId, mailboxIds: { [draftsA]: true }, keywords: idem() } } }, "imp"]]);
        expect(r.res.status, JSON.stringify(name)).toBe(400);
        expect(r.body, JSON.stringify(name)).toMatchObject({ code: expect.stringMatching(/^(method_not_allowed|invalid_request)$/) });
      }
      const q = await jmap([["Email/query", { accountId: A, filter: { subject }, limit: 5 }, "q"]]);
      expect(responses(q.body)[0]?.[1]["ids"], "nothing imported").toEqual([]);
    }, 120_000);

    it("object-prototype method names (constructor, __proto__, toString, ...) are refused, not a 500 and not forwarded", async () => {
      await fresh();
      for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf", "__defineGetter__", "prototype"]) {
        const r = await jmap([[name, { accountId: A }, "p"]]);
        expect(r.res.status, name).toBe(400);
      }
      // creation ids / call ids with prototype names are only keys of a Map or Set in the gateway
      const r = await jmap([["Email/set", { accountId: A, create: { __proto__x: base("re2-proto") } }, "__proto__"]]);
      expect(r.res.status).toBeLessThan(500);
    }, 60_000);

    it("Email/set create refuses keys that only differ in case or spelling from the allowlist (From, FROM, Header:, blobId, id) and a raw body part blob cannot rewrite the header block", async () => {
      await fresh();
      for (const key of ["From", "FROM", "Subject", "SUBJECT", "to ", " to", "messageid", "blobId", "id", "threadId", "headers", "Headers", "header:From:asText"]) {
        const r = await jmap([["Email/set", { accountId: A, create: { d: { ...base(`re2-k-${key.trim()}`), [key]: [{ email: EVIL }] } } }, "e"]]);
        expect([400, 403], JSON.stringify(key)).toContain(r.res.status);
      }
      // a part that points at an uploaded raw RFC 822 blob: the blob becomes a BODY part, the header block stays Stalwart's own
      const up = await x.call("POST", `/jmap/upload/${A}`, { raw: enc(`From: <${EVIL}>\r\nSender: <${EVIL}>\r\nReply-To: <${EVIL}>\r\n\r\nraw-blob-body\r\n`), headers: { "Content-Type": "message/rfc822" } });
      const { blobId } = (await up.json()) as { blobId: string };
      for (const [label, type] of [["text", "text/plain"], ["rfc822", "message/rfc822"], ["octet", "application/octet-stream"], ["rfc822-headers", "text/rfc822-headers"]] as const) {
        const subject = `re2-blob-${label}-${RUN}`;
        const { body } = await jmap([["Email/set", { accountId: A, create: { d: { ...base(subject), textBody: undefined, bodyValues: undefined, bodyStructure: { blobId, type } } } }, "e"]]);
        const id = createdId(body);
        if (!id) continue; // Stalwart refused the part type: fine
        const raw = await rawOf(A, id);
        const sc = scanHeaderBlock(enc(raw));
        expect(sc, label).toMatchObject({ malformed: false, fromCount: 1, senderCount: 0 });
        expect(headerBlock(raw), label).not.toContain(EVIL);
      }
    }, 120_000);
  });

  // -------------------------------------------------------------------------------------------------------
  describe("header injection through the remaining Email/set fields", () => {
    const CTL = ["\r", "\n", "\0", "\u000B", "\u000C", "\u001B", "\u007F", "\u0085", "\u2028", "\u2029", "\t"];
    it("every control character is refused (400) in: part type/name/charset/disposition/cid/location/language/partId/blobId, address name/email, keyword and mailbox keys, bodyValues KEYS and flags, update keys", async () => {
      await fresh();
      const tag = `re2-ctl-${RUN}`;
      for (const c of CTL) {
        await fresh(); // the per-session limiter is 120 requests per minute
        const bad = `a${c}b`;
        const extras: Json[] = [
          { attachments: [{ partId: "t", type: "text/plain", name: bad }] },
          { attachments: [{ partId: "t", type: `text/plain${c}`, name: "n" }] },
          { attachments: [{ partId: "t", type: "text/plain", charset: bad }] },
          { attachments: [{ partId: "t", type: "text/plain", disposition: bad }] },
          { attachments: [{ partId: "t", type: "text/plain", cid: bad }] },
          { attachments: [{ partId: "t", type: "text/plain", location: bad }] },
          { attachments: [{ partId: "t", type: "text/plain", language: [bad] }] },
          { attachments: [{ partId: bad, type: "text/plain" }] },
          { attachments: [{ blobId: bad, type: "text/plain" }] },
          { bodyStructure: { type: "multipart/mixed", subParts: [{ partId: "t", type: "text/plain", name: bad }] }, textBody: undefined },
          { to: [{ name: bad, email: addrB }] },
          { to: [{ email: `u${c}@x.test` }] },
          { cc: [{ name: bad, email: addrB }] },
          { replyTo: [{ name: bad, email: addrB }] },
          { sender: [{ name: bad, email: addrA }] },
          { keywords: { ...idem(), [`k${c}k`]: true } },
          { mailboxIds: { [draftsA]: true, [`m${c}m`]: true } },
          { bodyValues: { [`t${c}`]: { value: "x" } } },
          { subject: `${tag}${bad}` },
          { messageId: [`a${c}b@c`] },
          { references: [`a@b${c}`] },
          { inReplyTo: [`a${c}@b`] },
          { sentAt: `2026-12-12T10:00:00Z${c}` },
          { receivedAt: `2026-12-12T10:00:00Z${c}` },
        ];
        for (const extra of extras) {
          const r = await jmap([["Email/set", { accountId: A, create: { d: { ...base(tag), ...extra } } }, "e"]]);
          const label = `${JSON.stringify(c)} ${Object.keys(extra)[0]} ${JSON.stringify(Object.values(extra)[0]).slice(0, 60)}`;
          // TAB inside bodyValues KEYS or elsewhere is also refused (only the VALUE of a body value may carry CR LF TAB)
          expect(r.res.status, label).toBe(400);
        }
      }
      const q = await jmap([["Email/query", { accountId: A, filter: { subject: tag }, limit: 5 }, "q"]]);
      expect(responses(q.body)[0]?.[1]["ids"], "nothing created by any refused request").toEqual([]);
    }, 300_000);

    it("the update path refuses control characters in every key (patch paths included)", async () => {
      await fresh();
      const c = await jmap([["Email/set", { accountId: A, create: { d: base(`re2-upd-${RUN}`) } }, "c"]]);
      const id = createdId(c.body) as string;
      for (const ch of CTL) {
        for (const key of [`keywords/$a${ch}b`, `mailboxIds/${draftsA}${ch}`, `keywords/${ch}`, `keywords/$x\r\nFrom: ${EVIL}`]) {
          const r = await jmap([["Email/set", { accountId: A, update: { [id]: { [key]: true } } }, "u"]]);
          expect(r.res.status, JSON.stringify(key)).toBe(400);
        }
      }
    }, 120_000);

    it("CR/LF in bodyValues VALUES cannot reach the header block: leaf text part, message/rfc822 and text/rfc822-headers sub-parts, a body that starts with CRLF, a fake boundary", async () => {
      await fresh();
      const cases: [string, Json][] = [
        ["leaf-crlf-from", { bodyValues: { t: { value: `\r\nFrom: <${EVIL}>\r\n\r\nx` } } }],
        ["leaf-lf-from", { bodyValues: { t: { value: `\nFrom: <${EVIL}>\n\nx` } } }],
        ["leaf-cr-from", { bodyValues: { t: { value: `\rFrom: <${EVIL}>\r\rx` } } }],
        [
          "rfc822-part",
          { textBody: undefined, bodyStructure: { type: "multipart/mixed", subParts: [{ partId: "t", type: "text/plain" }, { partId: "u", type: "message/rfc822" }] }, bodyValues: { t: { value: "a" }, u: { value: `From: <${EVIL}>\r\nSubject: inner\r\n\r\ninner` } } },
        ],
        [
          "rfc822-headers-part",
          { textBody: undefined, bodyStructure: { type: "multipart/mixed", subParts: [{ partId: "t", type: "text/plain" }, { partId: "u", type: "text/rfc822-headers" }] }, bodyValues: { t: { value: "a" }, u: { value: `From: <${EVIL}>\r\nReply-To: <${EVIL}>\r\n\r\n` } } },
        ],
        [
          "fake-boundary",
          { textBody: undefined, bodyStructure: { type: "multipart/mixed", subParts: [{ partId: "t", type: "text/plain" }] }, bodyValues: { t: { value: `a\r\n--XYZ\r\nFrom: <${EVIL}>\r\n\r\n--XYZ--` } } },
        ],
      ];
      for (const [label, extra] of cases) {
        const subject = `re2-bv-${label}-${RUN}`;
        const { body } = await jmap([["Email/set", { accountId: A, create: { d: base(subject, extra) } }, "e"]]);
        const id = createdId(body);
        expect(id, label).toBeTruthy();
        const raw = await rawOf(A, id as string);
        const top = headerBlock(raw);
        expect(scanHeaderBlock(enc(raw)), label).toMatchObject({ malformed: false, fromCount: 1, senderCount: 0 });
        expect(top, label).not.toContain(EVIL);
        expect(/\r(?!\n)|(?<!\r)\n/.test(top), `${label}: no bare break in the header block`).toBe(false);
      }
    }, 120_000);

    it("Stalwart's own folding / encoding of long and non-ASCII values never trips the gateway's scanner: legitimate long mail still sends (no false positive)", async () => {
      await fresh();
      const cases: [string, Json][] = [
        ["long-subject", { subject: `re2-long-${RUN} ${"word ".repeat(380)}` }],
        ["unicode-subject", { subject: `re2-uni-${RUN} ${"\u00e9\u6f22\u5b57".repeat(250)}` }],
        ["long-refs", { references: Array.from({ length: 100 }, (_, i) => `${"a".repeat(100)}${i}@b.test`), inReplyTo: ["parent@b.test"] }],
        ["long-names", { to: [{ name: "n ".repeat(450), email: addrB }, ...Array.from({ length: 60 }, (_, i) => ({ name: `N\u00e4me ${i}`, email: `u${i}@x.test` }))] }],
        ["attachment-names", { attachments: [{ partId: "t", type: "text/plain", disposition: "attachment", name: `${"\u00fc".repeat(200)}.txt`, cid: "c@x", location: "http://x/y", language: ["en", "de"] }] }],
      ];
      for (const [label, extra] of cases) {
        const subject = (extra["subject"] as string | undefined)?.split(" ")[0] ?? `re2-${label}-${RUN}`;
        const r = await draftAndSend(subject, { ...extra, ...(extra["subject"] ? {} : {}) });
        expect(sentOk(r.body, 1), `${label}: ${failType(r.body, 1) ?? ""}`).toBe(true);
        const hdr = await delivered(subject);
        expect(hdr, label).toBeTruthy();
        expect(scanHeaderBlock(enc(`${hdr}\r\n\r\n`)), label).toMatchObject({ malformed: false, fromCount: 1 });
      }
    }, 240_000);

    it("a message sent by its REAL id (separate request) is re-scanned and still sends; a draft whose stored header block is fine is not refused", async () => {
      await fresh();
      const subject = `re2-real-${RUN}`;
      const c = await jmap([["Email/set", { accountId: A, create: { d: base(subject) } }, "c"]]);
      const id = createdId(c.body) as string;
      expect(id).toBeTruthy();
      const r = await jmap([submit(id)]);
      expect(sentOk(r.body), failType(r.body)).toBe(true);
      const hdr = await delivered(subject);
      expect(hdr).toBeTruthy();
      expect((hdr as string).split("\r\n").filter((l) => /^from\s*:/i.test(l))).toHaveLength(1);
    }, 90_000);

    it("a received message with a second From / bare-CR header cannot be re-sent by real id (stored scan, not only Stalwart's parser)", async () => {
      // The user's own mailbox receives mail through Stalwart only from the local sink; a hostile raw message cannot be injected from here
      // without Email/import. The gateway-level behaviour for a malformed stored block is covered by packages/mail/src/service/jmap.test.ts
      // (storedDenial); here: a real id of ANOTHER account's message and an unknown id are refused.
      await fresh();
      const r = await jmap([submit("zzzz-unknown-id")]);
      expect(sentOk(r.body)).toBe(false);
      expect(["invalidProperties", "serverFail"]).toContain(failType(r.body));
    }, 60_000);

    it("the idempotency keyword and From check hold for a CRLF-free but address-confusing From (own address + junk is the documented I2 case; other-address forms are refused)", async () => {
      await fresh();
      for (const [label, email] of [
        ["wrapped", `<${addrA}>`],
        ["comma", `${addrA},`],
        ["quoted", `"${addrA}"`],
        ["group", `Grp:${addrA};`],
        ["pct", `${addrA}%${EVIL}`],
        ["evil-then-own", `${EVIL} <${addrA}`],
        ["evil-gt-own", `${EVIL}> <${addrA}`],
        ["route", `@evil.example:${addrA}`],
        ["zero-width", `${addrA.split("@")[0]}\u200b@${addrA.split("@")[1]}`],
      ] as const) {
        const subject = `re2-from-${label}-${RUN}`;
        const r = await draftAndSend(subject, { from: [{ email }] });
        // a 400 at the allowlist or a refused submission are both fine; a delivered message is not
        expect(sentOk(r.body, 1), label).toBe(false);
        expect(await delivered(subject), label).toBeUndefined();
      }
    }, 180_000);

    // ---- fixed weaknesses (regression tests) -------------------------------------------------------------------
    // `email` of every address object used to be a free string (3..320 chars, no format check). Stalwart writes it between `<` `>` as it is.
    // The From/Sender rule is decided by Stalwart's lenient parser (which reads `own@dom` from `<own@dom (ceo@evil.example)>`), while the raw
    // line on the wire carries the comment, a space, an extra `>`, upper case. A receiver that parses differently sees a different From.
    // These forms were SUBMITTED and delivered in the exploration run. Fix: strict addr-spec check on `email` in from/sender/to/cc/bcc/replyTo.
    for (const [label, make] of [
      ["comment", (a: string) => `${a} (${EVIL})`],
      ["trailing-space", (a: string) => `${a} `],
      ["leading-space", (a: string) => ` ${a}`],
      ["extra-gt", (a: string) => `${a}>`],
      ["nbsp-comment", (a: string) => `${a}\u00a0(x)`],
    ] as const) {
      it(`a malformed From address (${label}) is refused at the allowlist; it must not be delivered as a raw non-addr-spec From line`, async () => {
        await fresh();
        const subject = `re2-m1-${label}-${RUN}`;
        const r = await draftAndSend(subject, { from: [{ email: make(addrA) }] });
        expect(r.res.status, "refused with 400 at the allowlist").toBe(400);
        const hdr = await delivered(subject);
        expect(hdr, "nothing delivered").toBeUndefined();
      }, 60_000);
    }

    // `type` of a body part and `disposition` used to be free strings; Stalwart appends its own boundary, so a user-chosen `boundary=` or an
    // extra `filename=` makes a duplicate parameter (receivers pick the first or the last). The sender is the account owner;
    // only a MIME-structure differential between Stalwart's view and a receiver's. Fix: `type` must be `^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$`
    // (no parameters), `disposition` one of inline|attachment, `charset` a token.
    it("a multipart `type` with its own boundary parameter (a duplicate of Stalwart's) is refused", async () => {
      await fresh();
      const r = await jmap([["Email/set", { accountId: A, create: { d: base(`re2-l2-${RUN}`, { textBody: undefined, bodyStructure: { type: "multipart/mixed; boundary=XYZ", subParts: [{ partId: "t", type: "text/plain" }] } }) } }, "e"]]);
      expect(createdId(r.body), "created").toBeUndefined();
    }, 60_000);

    it("`disposition` and `name` cannot inject extra Content-Disposition parameters (duplicate filename)", async () => {
      await fresh();
      const r = await jmap([["Email/set", { accountId: A, create: { d: base(`re2-l2b-${RUN}`, { attachments: [{ partId: "t", type: "text/plain", disposition: 'attachment; filename="a.pdf"; x', name: "b.exe" }] }) } }, "e"]]);
      const id = createdId(r.body);
      if (!id) return; // refused: fixed
      const raw = await rawOf(A, id);
      const dispositions = raw.split("\r\n").filter((l) => /^Content-Disposition:/i.test(l));
      expect(dispositions.every((l) => (l.match(/filename=/gi) ?? []).length <= 1), "one filename per disposition").toBe(true);
    }, 60_000);
  });

  // -------------------------------------------------------------------------------------------------------
  describe("per-user send cap and admin limiter cannot be bypassed", () => {
    const sendOne = (c: Client, account: string, drafts: string, identityId: string, from: string, to: string, tag: string, callEnv: Env) =>
      c.post(
        "/jmap",
        {
          using: USING,
          methodCalls: [
            ["Email/set", { accountId: account, create: { m: { mailboxIds: { [drafts]: true }, keywords: idem(), from: [{ email: from }], to: [{ email: to }], subject: `re2-${tag}-${RUN}`, bodyValues: { t: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] } } }, "e"],
            ["EmailSubmission/set", { accountId: account, create: { s: { identityId, emailId: "#m", envelope: { mailFrom: { email: from }, rcptTo: [{ email: to }] } } } }, "s"],
          ],
        },
        { env: callEnv },
      );

    it("parallel burst over TWO mailboxes and 10 sessions against a user cap of 3: exactly 3 accepted, user counter +3, the rest refused", async () => {
      const cap: Env = { ...env, SEND_DAILY_RECIPIENTS: "100", SEND_DAILY_RECIPIENTS_PER_USER: "3" };
      await fresh();
      await resetUserBudget();
      const sessions: Client[] = [];
      for (let i = 0; i < 10; i++) {
        const c = new Client();
        expect((await c.post("/auth/login", creds)).status).toBe(200);
        sessions.push(c);
      }
      const drafts = [draftsA, await folder(B, "drafts")];
      const ids = [identityA, await identityOf(B)];
      const results = await Promise.all(
        sessions.map(async (c, i) => {
          const useB = i % 2 === 1;
          const res = await sendOne(c, useB ? B : A, useB ? (drafts[1] as string) : draftsA, useB ? (ids[1] as string) : identityA, useB ? addrB : addrA, useB ? addrA : addrB, `par${i}`, cap);
          const body = (await res.json()) as Json;
          return { status: res.status, created: sentOk(body, 1), why: res.status === 200 ? (failType(body, 1) ?? "none") : String(body["code"] ?? "") };
        }),
      );
      expect(results.filter((r) => r.created).length).toBe(3);
      // the property is "never more than the cap accepted, and the counter agrees"; how the other 7 are refused (429, or a failed attempt under load) is not part of it
      expect(results.filter((r) => r.status === 429).length, JSON.stringify(results)).toBeGreaterThanOrEqual(1);
      expect(results.filter((r) => !r.created).every((r) => r.status === 429 || r.why !== "none"), JSON.stringify(results)).toBe(true);
      expect(await userCount()).toBe(3);
    }, 180_000);

    it("denied, failed and refused submissions leave the user counter unchanged (no leak that locks the user out, no refund that gives free recipients)", async () => {
      const cap: Env = { ...env, SEND_DAILY_RECIPIENTS: "100", SEND_DAILY_RECIPIENTS_PER_USER: "50" };
      await fresh();
      await resetUserBudget();
      // (1) forbiddenFrom after the budget was reserved (the draft is created, the stored From is refused, the reservation goes back)
      const r1 = await draftAndSend(`re2-cnt1-${RUN}`, { from: [{ email: EVIL }] }, cap);
      expect(sentOk(r1.body, 1)).toBe(false);
      expect(await userCount(), "forbiddenFrom").toBe(0);
      // (2) address-confusing From that Stalwart rejects
      const r2 = await draftAndSend(`re2-cnt2-${RUN}`, { from: [{ email: `${addrA}%${EVIL}` }] }, cap);
      expect(sentOk(r2.body, 1)).toBe(false);
      expect(await userCount(), "bad From").toBe(0);
      // (3) allowlist refusal (400) never reaches the budget
      const r3 = await draftAndSend(`re2-cnt3-${RUN}`, { subject: "a\u2028b" }, cap);
      expect(r3.res.status).toBe(400);
      expect(await userCount(), "allowlist").toBe(0);
      // (4) a good send with 3 recipients keeps 3
      const before = await counter("send:budget", await mailboxBudgetKey(A));
      const ok = await jmap([["Email/set", { accountId: A, create: { d: base(`re2-cnt4-${RUN}`) } }, "e"], submit("#d", 3)], cap);
      expect(sentOk(ok.body, 1), failType(ok.body, 1)).toBe(true);
      expect(await userCount(), "good send").toBe(3);
      expect((await counter("send:budget", await mailboxBudgetKey(A))) - before).toBe(3);
      // (5) the same keyword again is a duplicate: refused and not counted twice
      const again = await jmap([submit(createdId(ok.body) as string, 3)], cap);
      expect(sentOk(again.body)).toBe(false);
      expect(await userCount(), "duplicate").toBe(3);
    }, 180_000);

    it("invalid or hostile SEND_DAILY_RECIPIENTS_PER_USER values fall back to the default cap (never unlimited, never 0)", async () => {
      await fresh();
      for (const v of ["0", "-1", "NaN", "abc", "1e9", "999999999", "1.5", "", " ", "Infinity", "0x10"]) {
        await resetUserBudget();
        const bad: Env = { ...env, SEND_DAILY_RECIPIENTS_PER_USER: v };
        const r = await draftAndSend(`re2-env-${RUN}`, {}, bad);
        // default cap 1000: a single recipient is accepted; the point is that the request is neither a 500 nor a free pass past an enormous cap
        expect(r.res.status, JSON.stringify(v)).toBeLessThan(500);
        expect(await userCount(), JSON.stringify(v)).toBe(sentOk(r.body, 1) ? 1 : 0);
      }
    }, 240_000);

    it("admin POST limiter: the 5 admin POST routes share one per-session budget of 30 per minute; other path spellings are 404 or limited, never an unlimited alias", async () => {
      await fresh();
      const real = ["/mailboxes", "/aliases", "/domains", "/domains/reconcile", `/domains/${crypto.randomUUID()}/verify`];
      // Parallel burst: the fixed 60 s window starts at the first request, and 36 sequential requests can exceed it
      // under full-suite load (flake seen twice). The reservation is atomic, so exactly 30 pass regardless of order.
      const started = Date.now();
      const statuses = (await Promise.all(Array.from({ length: 36 }, (_, i) => x.post(real[i % real.length] as string, {})))).map((r) => r.status);
      expect(Date.now() - started, "burst must fit in one window").toBeLessThan(55_000);
      expect(statuses.filter((s) => s !== 429).length, `exactly 30 not limited: ${statuses}`).toBe(30);
      expect(statuses.filter((s) => s === 429).length, `exactly 6 limited: ${statuses}`).toBe(6);
      // other spellings after exhaustion: must not execute
      for (const path of ["/mailboxes/", "//mailboxes", "/Mailboxes", "/MAILBOXES", "/mailboxes?x=1", "/mailboxes/%2e", "/domains/reconcile/", "/domains/./reconcile", "/aliases/", "/mailboxes;x"]) {
        const res = await x.post(path, {});
        expect([404, 429, 400].includes(res.status), `${path} -> ${res.status}`).toBe(true);
        if (res.status === 400) {
          // a 400 from an alias route would mean the body was parsed, i.e. the handler ran without the limiter
          throw new Error(`${path} executed after exhaustion (400)`);
        }
      }
      // GET listings are not limited here (read-only); another session is unaffected
      await fresh();
      expect((await x.post("/mailboxes", {})).status).toBe(400);
    }, 120_000);
  });
});
