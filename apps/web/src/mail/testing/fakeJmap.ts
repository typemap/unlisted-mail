/**
 * In-memory JMAP gateway: the test double for docs/API_MAIL.md. It enforces the same rules the Worker gateway does
 * (limit <= 200 on queries, <= 16 calls, literal envelope with an allowed mailFrom, same-account back-references)
 * so tests fail when the client breaks the contract. Used by Vitest (fetch stub) and Playwright (page.route).
 * Never imported by application code.
 */

import { isValidMsgId } from "../jmap/msgId";

type Json = Record<string, unknown>;

export interface FakeAddress {
  name: string | null;
  email: string;
}

export interface FakeAttachment {
  blobId: string;
  name: string;
  type: string;
  size: number;
  cid?: string;
  disposition?: string;
}

export interface FakeEmail {
  id: string;
  threadId: string;
  mailboxIds: Record<string, boolean>;
  keywords: Record<string, boolean>;
  from: FakeAddress[];
  to: FakeAddress[];
  cc: FakeAddress[];
  bcc: FakeAddress[];
  replyTo: FakeAddress[];
  subject: string;
  receivedAt: string;
  sentAt: string;
  text: string;
  html: string | null;
  attachments: FakeAttachment[];
  messageId: string[];
  inReplyTo: string[];
  references: string[];
  headers: { contentType?: string; authResults?: string[]; received?: string[] };
}

interface FakeFolder {
  id: string;
  name: string;
  role: string | null;
  parentId: string | null;
  sortOrder: number;
}

interface ChangeEntry {
  state: number;
  created: string[];
  updated: string[];
  destroyed: string[];
}

export interface FakeAccount {
  id: string;
  address: string;
  name: string;
  folders: FakeFolder[];
  emails: Map<string, FakeEmail>;
  state: number;
  log: ChangeEntry[];
  identities: { id: string; name: string; email: string }[];
  aliases: string[];
}

export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body: string | Uint8Array;
}

export interface SentRecord {
  accountId: string;
  mailFrom: string;
  rcptTo: string[];
  emailId: string;
}

const MAX_CALLS = 16;
const MAX_LIMIT = 200;
/** Recipients per request, per mailbox, all submissions together (400 too_many_recipients). */
export const MAX_RECIPIENTS_PER_REQUEST = 50;
/** Default daily recipient budget per mailbox (429 send_budget_exceeded once spent). */
export const DEFAULT_DAILY_RECIPIENTS = 500;
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const problem = (status: number, type: string, detail: string): HttpResult => ({
  status,
  headers: { "content-type": "application/problem+json" },
  body: JSON.stringify({ type: `urn:ietf:params:jmap:error:${type}`, status, detail }),
});

/** Request-level refusal in the Worker's shape: application/problem+json with a `code` (docs/API_MAIL.md). */
const coded = (status: number, code: string, detail: string, extra: Record<string, string> = {}): HttpResult => ({
  status,
  headers: { "content-type": "application/problem+json", ...extra },
  body: JSON.stringify({ type: "urn:ietf:params:jmap:error:notRequest", status, code, detail }),
});

const json = (value: unknown, status = 200): HttpResult => ({
  status,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(value),
});

let uid = 0;
const nextId = (prefix: string): string => `${prefix}${(++uid).toString(36).padStart(4, "0")}`;

export class FakeJmapServer {
  accounts = new Map<string, FakeAccount>();
  blobs = new Map<string, { type: string; bytes: Uint8Array }>();
  sent: SentRecord[] = [];
  /** Every JMAP request body, in order (for request-shape assertions). */
  requests: { using: string[]; methodCalls: [string, Json, string][] }[] = [];
  idempotencyKeys = new Set<string>();
  /** When set, the next EmailSubmission/set fails with this JMAP error type (to test "sent" honesty). */
  failNextSubmission: string | null = null;
  /** Makes every JMAP request fail at the network level while true. */
  offline = false;
  /** Make Email/set updates for these email ids fail with notUpdated (to test rollback). */
  rejectUpdatesFor = new Set<string>();
  /** Artificial latency per JMAP request in ms. */
  latencyMs = 0;
  /** Disables the authentication of the fake (session endpoint returns 401). */
  unauthenticated = false;
  /** The next N POST /jmap requests answer 429 rate_limited with Retry-After `rateLimitRetryAfter`. */
  rateLimitNext = 0;
  rateLimitRetryAfter = 30;
  /** Recipients each mailbox may still submit in this 24 h window (docs/API_MAIL.md: SEND_DAILY_RECIPIENTS). */
  sendBudget = new Map<string, number>();
  dailyRecipients = DEFAULT_DAILY_RECIPIENTS;
  /** Retry-After sent with 429 send_budget_exceeded. */
  budgetRetryAfter = 3600;

  sendBudgetLeft(accountId: string): number {
    return this.sendBudget.get(accountId) ?? this.dailyRecipients;
  }

  addAccount(address: string, name = address): FakeAccount {
    const id = nextId("mbx-");
    const folders: FakeFolder[] = [
      { id: nextId("f"), name: "Inbox", role: "inbox", parentId: null, sortOrder: 1 },
      { id: nextId("f"), name: "Drafts", role: "drafts", parentId: null, sortOrder: 2 },
      { id: nextId("f"), name: "Sent", role: "sent", parentId: null, sortOrder: 3 },
      { id: nextId("f"), name: "Archive", role: "archive", parentId: null, sortOrder: 4 },
      { id: nextId("f"), name: "Spam", role: "junk", parentId: null, sortOrder: 5 },
      { id: nextId("f"), name: "Trash", role: "trash", parentId: null, sortOrder: 6 },
    ];
    const acc: FakeAccount = {
      id,
      address,
      name,
      folders,
      emails: new Map(),
      state: 1,
      log: [],
      identities: [{ id: nextId("ident"), name, email: address }],
      aliases: [],
    };
    this.accounts.set(id, acc);
    return acc;
  }

  folder(acc: FakeAccount, role: string): FakeFolder {
    const f = acc.folders.find((x) => x.role === role);
    if (!f) throw new Error(`no ${role} folder`);
    return f;
  }

  /** Inserts a message directly (as if it had been delivered). */
  deliver(acc: FakeAccount, partial: Omit<Partial<FakeEmail>, "from"> & { subject: string; from: FakeAddress }, folderRole = "inbox"): FakeEmail {
    const { from, ...rest } = partial;
    const id = nextId("e");
    const msgId = `${id}@fake.test`; // JMAP form: no angle brackets
    const e: FakeEmail = {
      id,
      threadId: partial.threadId ?? nextId("t"),
      mailboxIds: { [this.folder(acc, folderRole).id]: true },
      keywords: {},
      to: [{ name: acc.name, email: acc.address }],
      cc: [],
      bcc: [],
      replyTo: [],
      receivedAt: new Date().toISOString(),
      sentAt: new Date().toISOString(),
      text: "",
      html: null,
      attachments: [],
      messageId: [msgId],
      inReplyTo: [],
      references: [],
      headers: {
        authResults: [`mx.fake.test; spf=pass smtp.mailfrom=${from.email}; dkim=pass header.d=${from.email.split("@")[1] ?? "x"}; dmarc=pass header.from=${from.email.split("@")[1] ?? "x"}`],
        received: ["from mail.sender.test by mx.fake.test with ESMTPS (TLS1.3) id abc; Mon, 1 Jan 2026 10:00:00 +0000"],
      },
      ...rest,
      from: [from],
    };
    acc.emails.set(id, e);
    this.record(acc, { created: [id] });
    return e;
  }

  private record(acc: FakeAccount, change: Partial<Pick<ChangeEntry, "created" | "updated" | "destroyed">>): void {
    acc.state += 1;
    acc.log.push({ state: acc.state, created: change.created ?? [], updated: change.updated ?? [], destroyed: change.destroyed ?? [] });
  }

  private view(e: FakeEmail, props: string[] | null): Json {
    const text = e.text;
    const all: Json = {
      id: e.id,
      threadId: e.threadId,
      mailboxIds: e.mailboxIds,
      keywords: e.keywords,
      from: e.from,
      to: e.to,
      cc: e.cc,
      bcc: e.bcc,
      replyTo: e.replyTo,
      subject: e.subject,
      receivedAt: e.receivedAt,
      sentAt: e.sentAt,
      preview: (text || (e.html ?? "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 140),
      hasAttachment: e.attachments.some((a) => a.disposition !== "inline"),
      size: text.length + (e.html?.length ?? 0) + e.attachments.reduce((n, a) => n + a.size, 0),
      messageId: e.messageId,
      inReplyTo: e.inReplyTo.length ? e.inReplyTo : null,
      references: e.references.length ? e.references : null,
      attachments: e.attachments.map((a, i) => ({
        partId: `a${i}`,
        blobId: a.blobId,
        size: a.size,
        type: a.type,
        name: a.name,
        disposition: a.disposition ?? "attachment",
        cid: a.cid ?? null,
      })),
      textBody: [{ partId: "text", type: "text/plain", size: text.length, blobId: null, name: null, disposition: null, cid: null }],
      htmlBody: e.html !== null ? [{ partId: "html", type: "text/html", size: e.html.length, blobId: null, name: null, disposition: null, cid: null }] : [],
      bodyValues: { text: { value: text, isTruncated: false, isEncodingProblem: false }, ...(e.html !== null ? { html: { value: e.html, isTruncated: false, isEncodingProblem: false } } : {}) },
      "header:content-type:asText": e.headers.contentType ?? (e.html !== null ? "multipart/alternative; boundary=x" : "text/plain; charset=utf-8"),
      "header:authentication-results:asText:all": e.headers.authResults ?? null,
      "header:received:asText:all": e.headers.received ?? null,
    };
    if (!props) return all;
    const out: Json = {};
    for (const p of props) if (p in all) out[p] = all[p];
    if (!("id" in out)) out["id"] = e.id;
    return out;
  }

  // ------------------------------------------------------------------------------------------------ HTTP layer

  async handleHttp(method: string, path: string, headers: Record<string, string>, body?: string | Uint8Array): Promise<HttpResult> {
    if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));
    if (this.offline) throw new TypeError("Failed to fetch");
    if (this.unauthenticated) return json({ error: { code: "unauthenticated", message: "no session" } }, 401);
    const unsafe = method !== "GET";
    const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    if (unsafe && h["x-requested-with"] !== "private-mail") return json({ error: { code: "csrf", message: "missing header" } }, 403);

    if (method === "GET" && path === "/jmap/session") {
      return json({
        accounts: Object.fromEntries([...this.accounts.values()].map((a) => [a.id, { name: a.address, isPersonal: true }])),
        primaryAccounts: {},
        capabilities: {},
      });
    }
    if (method === "GET" && path === "/mailboxes") {
      return json(
        [...this.accounts.values()].map((a) => ({
          id: a.id,
          address: a.address,
          displayName: a.name,
          domainId: "d1",
          quotaBytes: 1_073_741_824,
          usedBytes: [...a.emails.values()].reduce((n, e) => n + e.text.length + (e.html?.length ?? 0), 0),
          disabled: false,
          receiveEnabled: true,
          provisionStatus: "ready",
        })),
      );
    }
    if (method === "POST" && path === "/jmap") {
      if (this.rateLimitNext > 0) {
        this.rateLimitNext -= 1;
        return coded(429, "rate_limited", "Too many requests", { "retry-after": String(this.rateLimitRetryAfter) });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body));
      } catch {
        return problem(400, "notJSON", "Malformed JSON");
      }
      return this.handleJmap(parsed);
    }
    const up = /^\/jmap\/upload\/([^/]+)$/.exec(path);
    if (method === "POST" && up) {
      if (!this.accounts.has(decodeURIComponent(up[1] as string))) return problem(404, "accountNotFound", "Unknown mailbox");
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : (body ?? new Uint8Array());
      if (bytes.length > MAX_UPLOAD_BYTES) return problem(413, "limit", "Too large");
      const blobId = nextId("blob-");
      const type = h["content-type"] ?? "application/octet-stream";
      this.blobs.set(blobId, { type, bytes });
      return json({ blobId, type, size: bytes.length });
    }
    const dl = /^\/jmap\/download\/([^/]+)\/([^/]+)\/(.+)$/.exec(path);
    if (method === "GET" && dl) {
      const blob = this.blobs.get(decodeURIComponent(dl[2] as string));
      if (!blob) return problem(404, "notFound", "No such blob");
      return {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${decodeURIComponent(dl[3] as string)}"`,
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
        },
        body: blob.bytes,
      };
    }
    return json({ error: { code: "not_found", message: "not found" } }, 404);
  }

  // ------------------------------------------------------------------------------------------------ JMAP

  private isAllowedFrom(acc: FakeAccount, from: FakeAddress[]): boolean {
    const allowed = new Set([acc.address, ...acc.aliases].map((x) => x.toLowerCase()));
    return from.length > 0 && from.every((x) => allowed.has(x.email.toLowerCase()));
  }

  /**
   * The Worker's pre-forward checks (docs/API_MAIL.md, "Gateway rules"):
   * - creation ids are unique across the whole request (400 duplicate_creation_id);
   * - Email/set create never carries `headers` or `header:*` properties (403 header_property_forbidden);
   * - at most 50 recipients per mailbox per request (400 too_many_recipients) and a daily budget (429 send_budget_exceeded + Retry-After);
   * - the envelope mailFrom must be the mailbox or an alias (403 sender_not_allowed);
   * - the email must carry exactly one `$pm-idem-<uuid>` keyword (400 idempotency_key_required); a key seen before is 409 duplicate_submission.
   * A visible From that is not allowed is NOT refused here: it answers 200 with notCreated.<key>.type = forbiddenFrom
   * (see submissionSet); nothing is sent and neither the key nor the budget is consumed.
   */
  private submissionGuard(calls: [string, Json, string][]): HttpResult | null {
    const seenCreationIds = new Set<string>();
    for (const [method, args] of calls) {
      if (method !== "Email/set" && method !== "EmailSubmission/set") continue;
      for (const [cid, raw] of Object.entries((args["create"] as Record<string, Json>) ?? {})) {
        if (seenCreationIds.has(cid)) return coded(400, "duplicate_creation_id", "A creation id was used more than once in this request");
        seenCreationIds.add(cid);
        if (method === "Email/set" && Object.keys(raw).some((k) => k === "headers" || k.startsWith("header:"))) {
          return coded(403, "header_property_forbidden", "Header properties cannot be set");
        }
      }
    }

    const recipients = new Map<string, number>();
    const spend = new Map<string, number>();
    const pendingKeys: string[] = [];
    for (const [method, args] of calls) {
      if (method !== "EmailSubmission/set") continue;
      const acc = this.accounts.get(String(args["accountId"]));
      if (!acc) continue;
      for (const raw of Object.values((args["create"] as Record<string, Json>) ?? {})) {
        const env = raw["envelope"] as { mailFrom?: { email?: string }; rcptTo?: { email: string }[] } | undefined;
        const rcpt = Array.isArray(env?.rcptTo) ? env.rcptTo.length : 0;
        const total = (recipients.get(acc.id) ?? 0) + rcpt;
        recipients.set(acc.id, total);
        if (total > MAX_RECIPIENTS_PER_REQUEST) return coded(400, "too_many_recipients", `At most ${MAX_RECIPIENTS_PER_REQUEST} recipients per request`);
        const mailFrom = env?.mailFrom?.email;
        const ref = String(raw["emailId"]);
        let keywords: Record<string, boolean> = {};
        let from: FakeAddress[] = [];
        if (ref.startsWith("#")) {
          for (const [m, a] of calls) {
            const made = m === "Email/set" && a["accountId"] === acc.id ? (a["create"] as Record<string, Json> | undefined)?.[ref.slice(1)] : undefined;
            if (made) {
              keywords = (made["keywords"] as Record<string, boolean>) ?? {};
              from = (made["from"] as FakeAddress[]) ?? [];
            }
          }
        } else {
          const e = acc.emails.get(ref);
          keywords = e?.keywords ?? {};
          from = e?.from ?? [];
        }
        // The stored message is checked first (two-phase submission): a bad visible From is answered per object as
        // forbiddenFrom and consumes nothing. Only with an allowed From does the envelope mailFrom get its 403.
        if (!this.isAllowedFrom(acc, from)) continue;
        if (typeof mailFrom === "string" && !this.isAllowedFrom(acc, [{ name: null, email: mailFrom }])) {
          return coded(403, "sender_not_allowed", "The envelope sender is not one of your addresses");
        }
        const keys = Object.keys(keywords).filter((k) => keywords[k] && k.startsWith("$pm-idem-"));
        if (keys.length !== 1) return coded(400, "idempotency_key_required", "A submission needs a $pm-idem-<uuid> keyword");
        const key = `${acc.id}|${keys[0]}`;
        if (this.idempotencyKeys.has(key)) return coded(409, "duplicate_submission", "This message was already submitted");
        pendingKeys.push(key);
        spend.set(acc.id, (spend.get(acc.id) ?? 0) + rcpt);
      }
    }
    for (const [accId, n] of spend) {
      if (n > (this.sendBudget.get(accId) ?? this.dailyRecipients)) {
        return coded(429, "send_budget_exceeded", "Daily recipient budget exhausted", { "retry-after": String(this.budgetRetryAfter) });
      }
    }
    for (const [accId, n] of spend) this.sendBudget.set(accId, (this.sendBudget.get(accId) ?? this.dailyRecipients) - n);
    for (const k of pendingKeys) this.idempotencyKeys.add(k);
    return null;
  }

  handleJmap(input: unknown): HttpResult {
    if (typeof input !== "object" || input === null) return problem(400, "notRequest", "Malformed request");
    const req = input as { using?: unknown; methodCalls?: unknown };
    if (!Array.isArray(req.using) || !Array.isArray(req.methodCalls)) return problem(400, "notRequest", "Malformed request");
    if (req.methodCalls.length > MAX_CALLS) return problem(400, "limit", "Too many method calls");
    this.requests.push(req as { using: string[]; methodCalls: [string, Json, string][] });
    const refused = this.submissionGuard(req.methodCalls as [string, Json, string][]);
    if (refused) return refused;

    const results = new Map<string, { method: string; args: Json; accountId: string }>();
    const creationIds = new Map<string, string>();
    const responses: [string, Json, string][] = [];

    for (const call of req.methodCalls as [string, Json, string][]) {
      const [method, rawArgs, callId] = call;
      const args: Json = {};
      const accountId = rawArgs["accountId"];
      if (typeof accountId !== "string" || !this.accounts.has(accountId)) return problem(400, "unknownAccount", "Unknown mailbox");
      for (const [k, v] of Object.entries(rawArgs)) {
        if (k.startsWith("#")) {
          const r = v as { resultOf: string; name: string; path: string };
          const target = results.get(r.resultOf);
          if (!target || target.accountId !== accountId || target.method !== r.name) return problem(400, "invalidResultReference", "Bad back-reference");
          args[k.slice(1)] = resolvePath(target.args, r.path);
        } else args[k] = v;
      }
      const acc = this.accounts.get(accountId) as FakeAccount;
      let out: Json;
      try {
        const r = this.dispatch(method, acc, args, creationIds, rawArgs);
        if ("problem" in r) return r.problem;
        out = r.result;
      } catch (e) {
        out = { type: "serverFail", description: e instanceof Error ? e.message : "error" };
        responses.push(["error", out, callId]);
        continue;
      }
      responses.push([out["__error"] ? "error" : method, out["__error"] ? (out["__error"] as Json) : { accountId, ...out }, callId]);
      results.set(callId, { method, args: out, accountId });
    }
    return json({ methodResponses: responses, sessionState: "s1" });
  }

  private dispatch(
    method: string,
    acc: FakeAccount,
    args: Json,
    creationIds: Map<string, string>,
    rawArgs: Json,
  ): { result: Json } | { problem: HttpResult } {
    switch (method) {
      case "Mailbox/get": {
        const counts = (fid: string) => {
          let total = 0;
          let unread = 0;
          for (const e of acc.emails.values()) {
            if (!e.mailboxIds[fid]) continue;
            total++;
            if (!e.keywords["$seen"]) unread++;
          }
          return { total, unread };
        };
        return {
          result: {
            state: `m${acc.state}`,
            notFound: [],
            list: acc.folders.map((f) => ({
              id: f.id,
              name: f.name,
              parentId: f.parentId,
              role: f.role,
              sortOrder: f.sortOrder,
              totalEmails: counts(f.id).total,
              unreadEmails: counts(f.id).unread,
            })),
          },
        };
      }
      case "Identity/get":
        return { result: { state: "i1", notFound: [], list: acc.identities } };
      case "Email/query": {
        if (typeof args["limit"] !== "number" || args["limit"] > MAX_LIMIT || args["limit"] < 0) {
          return { problem: problem(400, "limit", "limit is required and at most 200") };
        }
        const filter = args["filter"] as Json | undefined;
        const ids = [...acc.emails.values()]
          .filter((e) => matches(e, filter))
          .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt) || (a.id < b.id ? 1 : -1))
          .map((e) => e.id);
        const position = typeof args["position"] === "number" ? Math.max(0, args["position"]) : 0;
        return {
          result: {
            queryState: `q${acc.state}`,
            canCalculateChanges: false,
            position,
            ids: ids.slice(position, position + (args["limit"] as number)),
            ...(args["calculateTotal"] ? { total: ids.length } : {}),
          },
        };
      }
      case "Email/get": {
        const ids = args["ids"];
        if (!Array.isArray(ids) || ids.length > MAX_LIMIT) return { problem: problem(400, "limit", "too many ids") };
        const props = Array.isArray(args["properties"]) ? (args["properties"] as string[]) : null;
        const list: Json[] = [];
        const notFound: string[] = [];
        for (const id of ids as string[]) {
          const e = acc.emails.get(id);
          if (e) list.push(this.view(e, props));
          else notFound.push(id);
        }
        return { result: { state: String(acc.state), list, notFound } };
      }
      case "Email/changes": {
        const since = Number(args["sinceState"]);
        if (!Number.isFinite(since) || since > acc.state) return { result: { __error: { type: "cannotCalculateChanges" } } };
        const created = new Set<string>();
        const updated = new Set<string>();
        const destroyed = new Set<string>();
        for (const c of acc.log) {
          if (c.state <= since) continue;
          c.created.forEach((i) => created.add(i));
          c.updated.forEach((i) => updated.add(i));
          c.destroyed.forEach((i) => destroyed.add(i));
        }
        return {
          result: {
            oldState: String(since),
            newState: String(acc.state),
            hasMoreChanges: false,
            created: [...created].filter((i) => !destroyed.has(i)),
            updated: [...updated].filter((i) => !created.has(i) && !destroyed.has(i)),
            destroyed: [...destroyed],
          },
        };
      }
      case "Email/queryChanges":
        return { result: { __error: { type: "cannotCalculateChanges" } } };
      case "Thread/get": {
        const ids = (args["ids"] as string[]) ?? [];
        return {
          result: {
            state: String(acc.state),
            notFound: [],
            list: ids.map((tid) => ({
              id: tid,
              emailIds: [...acc.emails.values()].filter((e) => e.threadId === tid).sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt)).map((e) => e.id),
            })),
          },
        };
      }
      case "Email/set":
        return this.emailSet(acc, args, creationIds);
      case "EmailSubmission/set":
        return this.submissionSet(acc, args, creationIds, rawArgs);
      default:
        return { problem: problem(400, "unknownMethod", `Unsupported method ${method}`) };
    }
  }

  private emailSet(acc: FakeAccount, args: Json, creationIds: Map<string, string>): { result: Json } | { problem: HttpResult } {
    const oldState = String(acc.state);
    const created: Json = {};
    const updated: Json = {};
    const destroyed: string[] = [];
    const notCreated: Json = {};
    const notUpdated: Json = {};
    const notDestroyed: Json = {};

    for (const [cid, raw] of Object.entries((args["create"] as Record<string, Json>) ?? {})) {
      const keywords = (raw["keywords"] as Record<string, boolean>) ?? {};
      const bodyValues = (raw["bodyValues"] as Record<string, { value: string }>) ?? {};
      const textPart = (raw["textBody"] as { partId: string }[] | undefined)?.[0]?.partId;
      const htmlPart = (raw["htmlBody"] as { partId: string }[] | undefined)?.[0]?.partId;
      const inReplyTo = (raw["inReplyTo"] as string[] | undefined) ?? [];
      const badMsgId = [raw["messageId"], raw["references"], raw["inReplyTo"]].some(
        (v) => v !== undefined && v !== null && (!Array.isArray(v) || !v.every(isValidMsgId)),
      );
      if (badMsgId) return { problem: problem(400, "invalid_arguments", "messageId, references and inReplyTo items must be msg-ids (docs/API_MAIL.md)") };
      const parent = [...acc.emails.values()].find((e) => e.messageId.some((m) => inReplyTo.includes(m)));
      const id = nextId("e");
      const e: FakeEmail = {
        id,
        threadId: parent?.threadId ?? nextId("t"),
        mailboxIds: raw["mailboxIds"] as Record<string, boolean>,
        keywords,
        from: (raw["from"] as FakeAddress[]) ?? [],
        to: (raw["to"] as FakeAddress[]) ?? [],
        cc: (raw["cc"] as FakeAddress[]) ?? [],
        bcc: (raw["bcc"] as FakeAddress[]) ?? [],
        replyTo: [],
        subject: (raw["subject"] as string) ?? "",
        receivedAt: new Date().toISOString(),
        sentAt: new Date().toISOString(),
        text: textPart ? (bodyValues[textPart]?.value ?? "") : "",
        html: htmlPart ? (bodyValues[htmlPart]?.value ?? null) : null,
        attachments: ((raw["attachments"] as { blobId: string; name: string; type: string }[]) ?? []).map((a) => ({
          blobId: a.blobId,
          name: a.name,
          type: a.type,
          size: this.blobs.get(a.blobId)?.bytes.length ?? 0,
        })),
        messageId: [`${id}@fake.test`],
        inReplyTo,
        references: (raw["references"] as string[] | undefined) ?? [],
        headers: {},
      };
      acc.emails.set(id, e);
      creationIds.set(cid, id);
      created[cid] = { id, threadId: e.threadId, blobId: `b-${id}`, size: e.text.length };
      this.record(acc, { created: [id] });
    }

    for (const [id, patch] of Object.entries((args["update"] as Record<string, Json>) ?? {})) {
      const e = acc.emails.get(id);
      if (!e || this.rejectUpdatesFor.has(id)) {
        notUpdated[id] = { type: e ? "forbidden" : "notFound" };
        continue;
      }
      applyPatch(e, patch);
      updated[id] = null;
      this.record(acc, { updated: [id] });
    }
    for (const id of (args["destroy"] as string[]) ?? []) {
      if (!acc.emails.delete(id)) {
        notDestroyed[id] = { type: "notFound" };
        continue;
      }
      destroyed.push(id);
      this.record(acc, { destroyed: [id] });
    }
    const nz = (o: Json) => (Object.keys(o).length ? o : null);
    return {
      result: {
        oldState,
        newState: String(acc.state),
        created: nz(created),
        updated: nz(updated),
        destroyed: destroyed.length ? destroyed : null,
        notCreated: nz(notCreated),
        notUpdated: nz(notUpdated),
        notDestroyed: nz(notDestroyed),
      },
    };
  }

  private submissionSet(
    acc: FakeAccount,
    args: Json,
    creationIds: Map<string, string>,
    rawArgs: Json,
  ): { result: Json } | { problem: HttpResult } {
    const created: Json = {};
    const notCreated: Json = {};
    const subIds = new Map<string, string>();
    for (const [cid, raw] of Object.entries((args["create"] as Record<string, Json>) ?? {})) {
      const env = raw["envelope"] as { mailFrom?: { email?: string }; rcptTo?: { email: string }[] } | undefined;
      if (!env || typeof env !== "object" || !env.mailFrom?.email || !Array.isArray(env.rcptTo) || env.rcptTo.length === 0) {
        return { problem: problem(400, "invalidArguments", "A literal envelope is required") };
      }
      const emailRef = String(raw["emailId"]);
      const emailId = emailRef.startsWith("#") ? creationIds.get(emailRef.slice(1)) : emailRef;
      const email = emailId ? acc.emails.get(emailId) : undefined;
      if (!email) {
        notCreated[cid] = { type: "invalidProperties", properties: ["emailId"] };
        continue;
      }
      if (!this.isAllowedFrom(acc, email.from)) {
        // The gateway answers 200 with a per-object SetError; the draft stays and nothing is forwarded.
        notCreated[cid] = { type: "forbiddenFrom", description: "The From address is not one of your addresses" };
        continue;
      }
      if (!this.isAllowedFrom(acc, [{ name: null, email: env.mailFrom.email }])) {
        return { problem: coded(403, "sender_not_allowed", "The envelope sender is not one of your addresses") };
      }
      if (this.failNextSubmission) {
        const type = this.failNextSubmission;
        this.failNextSubmission = null;
        notCreated[cid] = { type, description: "Submission refused" };
        // A submission Stalwart refuses gives its recipients back.
        this.sendBudget.set(acc.id, (this.sendBudget.get(acc.id) ?? this.dailyRecipients) + env.rcptTo.length);
        continue;
      }
      for (const r of env.rcptTo) {
        for (const other of this.accounts.values()) {
          if (other.address.toLowerCase() === r.email.toLowerCase()) {
            this.deliver(other, {
              subject: email.subject,
              from: email.from[0] as FakeAddress,
              to: email.to,
              cc: email.cc,
              text: email.text,
              html: email.html,
              ...(other.id === acc.id ? { threadId: email.threadId } : {}),
              inReplyTo: email.inReplyTo,
              attachments: email.attachments,
            });
          }
        }
      }
      this.sent.push({ accountId: acc.id, mailFrom: env.mailFrom.email, rcptTo: env.rcptTo.map((r) => r.email), emailId: email.id });
      const subId = nextId("sub");
      subIds.set(cid, subId);
      created[cid] = { id: subId, undoStatus: "final" };
    }
    const upd = rawArgs["onSuccessUpdateEmail"] as Record<string, Json> | undefined;
    if (upd) {
      for (const [ref, patch] of Object.entries(upd)) {
        const cid = ref.slice(1);
        if (!(cid in created)) continue;
        const emailId = creationIds.get(String((args["create"] as Record<string, Json>)[cid]?.["emailId"]).slice(1));
        const e = emailId ? acc.emails.get(emailId) : undefined;
        if (e) {
          applyPatch(e, patch);
          this.record(acc, { updated: [e.id] });
        }
      }
    }
    return { result: { oldState: "s0", newState: "s1", created: Object.keys(created).length ? created : null, notCreated: Object.keys(notCreated).length ? notCreated : null } };
  }
}

function resolvePath(value: Json, path: string): unknown {
  // The client only references /ids and /list/*/emailIds.
  if (path === '/ids') return value['ids'];
  if (path === '/list/*/emailIds') return ((value['list'] as { emailIds: string[] }[]) ?? []).flatMap((x) => x.emailIds);
  throw new Error('unsupported back-reference path ' + path);
}

function applyPatch(e: FakeEmail, patch: Json): void {
  for (const [k, v] of Object.entries(patch)) {
    if (k === "mailboxIds") e.mailboxIds = v as Record<string, boolean>;
    else if (k === "keywords") e.keywords = v as Record<string, boolean>;
    else if (k.startsWith("keywords/")) {
      const kw = k.slice("keywords/".length);
      if (v === null || v === false) delete e.keywords[kw];
      else e.keywords[kw] = true;
    } else if (k.startsWith("mailboxIds/")) {
      const id = k.slice("mailboxIds/".length);
      if (v === null || v === false) delete e.mailboxIds[id];
      else e.mailboxIds[id] = true;
    }
  }
}

function matches(e: FakeEmail, f: Json | undefined): boolean {
  if (!f) return true;
  if (f["operator"]) {
    const conds = (f["conditions"] as Json[]) ?? [];
    if (f["operator"] === "AND") return conds.every((c) => matches(e, c));
    if (f["operator"] === "OR") return conds.some((c) => matches(e, c));
    return !conds.some((c) => matches(e, c));
  }
  if (typeof f["inMailbox"] === "string" && !e.mailboxIds[f["inMailbox"]]) return false;
  if (Array.isArray(f["inMailboxOtherThan"])) {
    const other = Object.keys(e.mailboxIds).some((id) => e.mailboxIds[id] && !(f["inMailboxOtherThan"] as string[]).includes(id));
    if (!other) return false;
  }
  if (typeof f["hasKeyword"] === "string" && !e.keywords[f["hasKeyword"]]) return false;
  if (typeof f["notKeyword"] === "string" && e.keywords[f["notKeyword"]]) return false;
  if (typeof f["hasAttachment"] === "boolean" && e.attachments.length > 0 !== f["hasAttachment"]) return false;
  if (typeof f["text"] === "string") {
    const q = f["text"].toLowerCase();
    const hay = [e.subject, ...e.from.map((a) => `${a.name ?? ""} ${a.email}`), ...e.to.map((a) => `${a.name ?? ""} ${a.email}`), e.text].join("\n").toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}
