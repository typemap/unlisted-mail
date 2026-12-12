import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JmapClient, JmapError, MAX_CALLS_PER_REQUEST, downloadUrl, uploadBlob } from "./client";
import {
  buildEnvelope,
  emailDetailGet,
  emailState,
  queryAndGet,
  saveDraftCall,
  sendCalls,
  threadWithEmails,
  type DraftContent,
} from "./builders";
import type { MethodCall } from "./types";
import { fakeFetch } from "../testing/fakeFetch";
import { seedFake } from "../testing/seed";

const content: DraftContent = {
  from: { name: "Alex", email: "alex@alpha.test" },
  to: [{ name: null, email: "marta@northwind.example" }],
  cc: [{ name: null, email: "lena@vogt.example" }],
  bcc: [{ name: null, email: "secret@hidden.example" }],
  subject: "Hello",
  text: "Body",
  html: "<p>Body</p>",
  attachments: [{ blobId: "b1", type: "application/pdf", name: "a.pdf", size: 10 }],
  inReplyTo: ["x@y"],
  references: ["x@y"],
};

describe("request builders", () => {
  it("queries always carry an explicit limit and link Email/get by back-reference", () => {
    const calls = queryAndGet("acc1", "l", { position: 0, limit: 5000 });
    const [q, g] = calls as [MethodCall, MethodCall];
    expect(q[0]).toBe("Email/query");
    expect(q[1]["limit"]).toBe(200); // clamped to the gateway cap
    expect(q[1]["position"]).toBe(0);
    expect(g[1]["#ids"]).toEqual({ resultOf: "l-q", name: "Email/query", path: "/ids" });
    expect(g[1]).not.toHaveProperty("ids");
  });

  it("clamps a zero or negative limit up to 1 and keeps filters out when absent", () => {
    const [q] = queryAndGet("a", "x", { position: -3, limit: 0 }) as [MethodCall, MethodCall];
    expect(q[1]["limit"]).toBe(1);
    expect(q[1]["position"]).toBe(0);
    expect(q[1]).not.toHaveProperty("filter");
  });

  it("uses a literal submission envelope and keeps Bcc out of the message headers", () => {
    const calls = sendCalls({
      accountId: "acc1",
      content,
      identityId: "id1",
      draftsMailboxId: "dr",
      sentMailboxId: "se",
      idempotencyKey: "k-123",
    });
    const [set, sub] = calls as [MethodCall, MethodCall];
    const created = (set[1]["create"] as Record<string, Record<string, unknown>>)["m"] as Record<string, unknown>;
    expect(created).not.toHaveProperty("bcc");
    expect(created["keywords"]).toMatchObject({ $draft: true, "$pm-idem-k-123": true });
    const s = (sub[1]["create"] as Record<string, Record<string, unknown>>)["s"] as Record<string, unknown>;
    const env = s["envelope"] as { mailFrom: { email: string }; rcptTo: { email: string }[] };
    expect(env.mailFrom.email).toBe("alex@alpha.test");
    expect(env.rcptTo.map((r) => r.email)).toEqual(["marta@northwind.example", "lena@vogt.example", "secret@hidden.example"]);
    expect(typeof s["envelope"]).toBe("object");
    expect(JSON.stringify(s["envelope"])).not.toContain("#");
    expect(s["emailId"]).toBe("#m");
    expect(sub[1]["onSuccessUpdateEmail"]).toEqual({
      "#s": { "keywords/$draft": null, "mailboxIds/dr": null, "mailboxIds/se": true },
    });
  });

  it("deduplicates envelope recipients case-insensitively", () => {
    const env = buildEnvelope("a@b.test", {
      to: [{ name: null, email: "X@y.test" }],
      cc: [{ name: null, email: "x@Y.test" }],
      bcc: [],
    });
    expect(env.rcptTo).toHaveLength(1);
  });

  it("autosave creates the new revision and destroys the previous one, without an idempotency keyword", () => {
    const [m, args] = saveDraftCall("acc1", "s", content, "dr", "old1");
    expect(m).toBe("Email/set");
    expect(args["destroy"]).toEqual(["old1"]);
    const created = (args["create"] as Record<string, Record<string, unknown>>)["d"] as Record<string, unknown>;
    expect(JSON.stringify(created["keywords"])).not.toContain("pm-idem");
    expect(created["bcc"]).toBeTruthy(); // drafts keep Bcc so the field survives a reload
  });

  it("requests topmost-header data and bounded bodies for the detail view", () => {
    const [, a] = emailDetailGet("acc", "d", ["e1"]);
    expect(a["properties"]).toContain("header:authentication-results:asText:all");
    expect(a["maxBodyValueBytes"]).toBeLessThanOrEqual(1_048_576);
  });

  it("builds a thread read with a back-reference", () => {
    const [, g] = threadWithEmails("acc", "t", "th1") as [MethodCall, MethodCall];
    expect(g[1]["#ids"]).toEqual({ resultOf: "t-t", name: "Thread/get", path: "/list/*/emailIds" });
  });

  it("never emits header:* / headers on create and uses each creation id once per request", () => {
    const calls = [
      ...sendCalls({ accountId: "acc", content, identityId: "i", draftsMailboxId: "d", sentMailboxId: "s", idempotencyKey: "k" }),
    ];
    const save = saveDraftCall("acc", "save", content, "d", "old");
    for (const [, args] of [...calls, save]) {
      for (const obj of Object.values((args["create"] as Record<string, Record<string, unknown>>) ?? {})) {
        expect(Object.keys(obj).filter((k) => k === "headers" || k.startsWith("header:"))).toEqual([]);
      }
    }
    const ids = calls.flatMap(([, args]) => Object.keys((args["create"] as object) ?? {}));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("builds download urls that cannot escape the route", () => {
    expect(downloadUrl("acc", "blob", "../../etc/passwd")).toBe("/api/v1/jmap/download/acc/blob/.._.._etc_passwd");
  });
});

describe("JmapClient against the fake gateway", () => {
  beforeEach(() => {
    const { server } = seedFake({ inboxCount: 5 });
    vi.stubGlobal("fetch", fakeFetch(server));
    (globalThis as { __server?: unknown }).__server = server;
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sends the CSRF header on POST and returns responses by call id", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const client = new JmapClient();
    const session = await client.session();
    const id = Object.keys(session.accounts)[0] as string;
    const res = await client.request([emailState(id, "s1")]);
    expect(res.get<{ state: string }>("s1").state).toBeTruthy();
    const post = spy.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect((post?.[1]?.headers as Record<string, string>)["X-Requested-With"]).toBe("private-mail");
  });

  it("splits groups into requests of at most 16 calls and keeps groups together", async () => {
    const server = (globalThis as { __server?: { requests: unknown[] } }).__server as { requests: { methodCalls: unknown[] }[] };
    const client = new JmapClient();
    const session = await client.session();
    const id = Object.keys(session.accounts)[0] as string;
    const groups: MethodCall[][] = [];
    for (let i = 0; i < 12; i++) groups.push(queryAndGet(id, `g${i}`, { position: 0, limit: 3 }));
    const before = server.requests.length;
    const res = await client.batch(groups);
    const sent = server.requests.slice(before);
    expect(sent.length).toBe(2);
    for (const r of sent) expect(r.methodCalls.length).toBeLessThanOrEqual(MAX_CALLS_PER_REQUEST);
    expect(sent[0]?.methodCalls.length).toBe(16); // 8 groups of 2
    expect(res.has("g11-g")).toBe(true);
  });

  it("refuses a single request above the gateway cap", async () => {
    const client = new JmapClient();
    const calls = Array.from({ length: 17 }, (_, i): MethodCall => ["Email/get", { accountId: "x", ids: [] }, `c${i}`]);
    await expect(client.request(calls)).rejects.toMatchObject({ code: "too_many_calls" });
  });

  it("turns a JMAP error response into a typed error", async () => {
    const client = new JmapClient();
    const session = await client.session();
    const id = Object.keys(session.accounts)[0] as string;
    const res = await client.request([["Email/changes", { accountId: id, sinceState: "999999" }, "c"]]);
    expect(() => res.get("c")).toThrowError(JmapError);
    expect(res.tryGet("c")).toBeNull();
  });

  it("maps a gateway rejection to a request error and a dropped connection to a network error", async () => {
    const client = new JmapClient();
    const bad = await client
      .request([["Email/query", { accountId: "does-not-exist", limit: 1 }, "c"]])
      .catch((e: unknown) => e);
    expect(bad).toMatchObject({ kind: "request", code: "unknownAccount" });
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    await expect(client.request([["Email/get", { accountId: "x", ids: [] }, "c"]])).rejects.toMatchObject({ kind: "network" });
  });

  it("keeps the code and Retry-After of a 429 and of a 403 header_property_forbidden", async () => {
    const server = (globalThis as { __server?: { rateLimitNext: number; rateLimitRetryAfter: number } }).__server!;
    server.rateLimitNext = 1;
    server.rateLimitRetryAfter = 42;
    const client = new JmapClient();
    const limited = await client.request([["Email/get", { accountId: "x", ids: [] }, "c"]]).catch((e: unknown) => e);
    expect(limited).toMatchObject({ kind: "request", code: "rate_limited", status: 429, retryAfter: 42 });
    const session = await client.session();
    const id = Object.keys(session.accounts)[0] as string;
    const forbidden = await client
      .request([["Email/set", { accountId: id, create: { d: { "header:x:asText": "1" } } }, "c"]])
      .catch((e: unknown) => e);
    expect(forbidden).toMatchObject({ kind: "request", code: "header_property_forbidden", status: 403, retryAfter: null });
  });
});

describe("uploadBlob error mapping", () => {
  class FakeXhr {
    static reply = { status: 200, body: "", retryAfter: null as string | null };
    status = 0;
    responseText = "";
    withCredentials = false;
    upload: { onprogress: ((e: unknown) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    open() {}
    setRequestHeader() {}
    abort() {}
    getResponseHeader(name: string) {
      return name.toLowerCase() === "retry-after" ? FakeXhr.reply.retryAfter : null;
    }
    send() {
      this.status = FakeXhr.reply.status;
      this.responseText = FakeXhr.reply.body;
      queueMicrotask(() => this.onload?.());
    }
  }
  beforeEach(() => vi.stubGlobal("XMLHttpRequest", FakeXhr));
  afterEach(() => vi.unstubAllGlobals());

  it("413 means too large, 429 keeps its code and Retry-After", async () => {
    FakeXhr.reply = { status: 413, body: "", retryAfter: null };
    await expect(uploadBlob("a", new Blob(["x"]))).rejects.toMatchObject({ code: "too_large", status: 413, message: expect.stringMatching(/25 MiB/) });
    FakeXhr.reply = { status: 429, body: JSON.stringify({ code: "too_many_uploads" }), retryAfter: "9" };
    await expect(uploadBlob("a", new Blob(["x"]))).rejects.toMatchObject({ code: "too_many_uploads", status: 429, retryAfter: 9 });
    FakeXhr.reply = { status: 429, body: "not json", retryAfter: null };
    await expect(uploadBlob("a", new Blob(["x"]))).rejects.toMatchObject({ code: "rate_limited", retryAfter: null });
  });
});
