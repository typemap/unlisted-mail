import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerSession, sendErrorText } from "./session";
import type { ComposerDeps } from "./session";
import { buildReply, parseRecipients } from "./model";
import type { ComposeInit } from "./model";
import { CSRF_HEADER, CSRF_HEADER_VALUE } from "../../api/client";
import { JmapClient, JmapError } from "../jmap/client";
import { MailStore } from "../store";
import { fakeFetch } from "../testing/fakeFetch";
import { seedFake } from "../testing/seed";
import type { Seeded } from "../testing/seed";
import type { Identity } from "../model";

let seeded: Seeded;
let identities: Identity[];
let markers: ({ accountId: string; draftId: string } | null)[];

function deps(over: Partial<ComposerDeps> = {}): ComposerDeps {
  return {
    jmap: new JmapClient(),
    identities: () => identities,
    folderId: (acc, role) => {
      const a = seeded.server.accounts.get(acc);
      return a ? seeded.server.folder(a, role).id : null;
    },
    debounceMs: 1500,
    uuid: (() => {
      let n = 0;
      return () => `key-${++n}`;
    })(),
    marker: { set: (v) => markers.push(v) },
    ...over,
  };
}

function init(over: Partial<ComposeInit> = {}): ComposeInit {
  const i = identities[0]!;
  return {
    accountId: i.accountId,
    identityId: i.id,
    to: parseRecipients("marta@northwind.example"),
    cc: [],
    bcc: [],
    subject: "Hello",
    mode: "plain",
    body: "Body text",
    inReplyTo: null,
    references: null,
    forwardedAttachments: [],
    ...over,
  };
}

beforeEach(() => {
  seeded = seedFake({ inboxCount: 5 });
  vi.stubGlobal("fetch", fakeFetch(seeded.server));
  identities = [...seeded.server.accounts.values()].map((a) => ({ accountId: a.id, id: a.identities[0]!.id, name: a.name, email: a.address }));
  markers = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const draftsOf = (acc = seeded.a) =>
  [...acc.emails.values()].filter((e) => e.mailboxIds[seeded.server.folder(acc, "drafts").id]);
const sentOf = (acc = seeded.a) => [...acc.emails.values()].filter((e) => e.mailboxIds[seeded.server.folder(acc, "sent").id]);

describe("recipient parsing and validation", () => {
  it("accepts names, angle addresses, commas and semicolons and flags invalid entries instead of dropping them", () => {
    const r = parseRecipients('Marta K <marta@northwind.example>, "Doe, Jane" <jane@x.example>; bad@, plain@host.example');
    expect(r.map((x) => [x.email, x.valid])).toEqual([
      ["marta@northwind.example", true],
      ["jane@x.example", true],
      ["bad@", false],
      ["plain@host.example", true],
    ]);
    expect(r[1]!.name).toBe("Doe, Jane");
  });

  it("rejects obviously invalid addresses", () => {
    for (const bad of ["a", "a@b", "@b.co", "a b@c.co", "a@b..co", "a@-b.co", "a@b.co."]) {
      expect(parseRecipients(bad)[0]!.valid, bad).toBe(false);
    }
  });
});

describe("draft autosave", () => {
  it("saves once after the debounce, coalescing quick edits, into Drafts", async () => {
    vi.useFakeTimers();
    const s = new ComposerSession(init({ body: "" }), deps());
    s.update({ body: "a" });
    s.update({ body: "ab" });
    s.update({ body: "abc" });
    expect(draftsOf().length).toBe(1); // only the seeded one
    await vi.advanceTimersByTimeAsync(1499);
    expect(seeded.server.requests.filter((r) => r.methodCalls[0]?.[0] === "Email/set")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10);
    const saved = draftsOf().find((d) => d.subject === "Hello");
    expect(saved?.text).toBe("abc");
    expect(saved?.keywords["$draft"]).toBe(true);
    expect(s.getState().save).toBe("saved");
    expect(s.getState().draftId).toBe(saved?.id);
  });

  it("replaces the previous revision instead of piling up drafts", async () => {
    vi.useFakeTimers();
    const s = new ComposerSession(init(), deps());
    s.update({ body: "one" });
    await vi.advanceTimersByTimeAsync(1600);
    s.update({ body: "two" });
    await vi.advanceTimersByTimeAsync(1600);
    const mine = draftsOf().filter((d) => d.subject === "Hello");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.text).toBe("two");
  });

  it("an edit made while a save is in flight is saved afterwards, not lost", async () => {
    vi.useFakeTimers();
    seeded.server.latencyMs = 200;
    const s = new ComposerSession(init(), deps());
    s.update({ body: "first" });
    await vi.advanceTimersByTimeAsync(1500); // save starts
    s.update({ body: "second" }); // arrives during the save
    await vi.advanceTimersByTimeAsync(5000);
    const mine = draftsOf().filter((d) => d.subject === "Hello");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.text).toBe("second");
    expect(s.getState().save).toBe("saved");
  });

  it("keeps the draft pointer so a reload can reopen it, and reopens with the same content", async () => {
    vi.useFakeTimers();
    const s = new ComposerSession(init({ cc: parseRecipients("lena@vogt.example"), bcc: parseRecipients("hidden@x.example") }), deps());
    s.update({ body: "Persist me" });
    await vi.advanceTimersByTimeAsync(1600);
    const marker = markers.at(-1);
    expect(marker).toMatchObject({ accountId: seeded.a.id, draftId: s.getState().draftId });

    // "reload": a new store and session read the draft back from the server
    vi.useRealTimers();
    const store = new MailStore({ jmap: new JmapClient(), fetchMailboxes: async () => [] });
    await store.boot();
    const detail = await store.loadDetail(`${marker!.accountId}:${marker!.draftId}`);
    const again = ComposerSession.fromDraft(detail, deps(), identities);
    const st = again.getState();
    expect(st.subject).toBe("Hello");
    expect(st.to.map((r) => r.email)).toEqual(["marta@northwind.example"]);
    expect(st.cc.map((r) => r.email)).toEqual(["lena@vogt.example"]);
    expect(st.bcc.map((r) => r.email)).toEqual(["hidden@x.example"]);
    expect(st.draftId).toBe(marker!.draftId);
    expect(again.getState().body).toContain("Persist me");
  });

  it("reports a failed save instead of pretending, and saves again on the next edit", async () => {
    vi.useFakeTimers();
    const s = new ComposerSession(init(), deps());
    seeded.server.offline = true;
    s.update({ body: "x" });
    await vi.advanceTimersByTimeAsync(1600);
    expect(s.getState().save).toBe("error");
    expect(s.getState().saveError).toBeTruthy();
    seeded.server.offline = false;
    s.update({ body: "xy" });
    await vi.advanceTimersByTimeAsync(1600);
    expect(s.getState().save).toBe("saved");
  });

  it("does not save an empty composer", async () => {
    vi.useFakeTimers();
    const s = new ComposerSession(init({ to: [], subject: "", body: "" }), deps());
    s.update({ body: "" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(seeded.server.requests.filter((r) => r.methodCalls[0]?.[0] === "Email/set")).toHaveLength(0);
  });

  it("discard deletes the saved draft", async () => {
    vi.useFakeTimers();
    const s = new ComposerSession(init(), deps());
    s.update({ body: "to be discarded" });
    await vi.advanceTimersByTimeAsync(1600);
    expect(draftsOf().some((d) => d.subject === "Hello")).toBe(true);
    vi.useRealTimers();
    await s.discard();
    expect(draftsOf().some((d) => d.subject === "Hello")).toBe(false);
    expect(markers.at(-1)).toBeNull();
  });
});

describe("sending", () => {
  it("is blocked until recipients are valid and attachments are done", async () => {
    const s = new ComposerSession(init({ to: parseRecipients("nobody@, ok@x.example") }), deps());
    expect(await s.send()).toBe(false);
    expect(s.getState().sendError).toMatch(/not valid/);
    const t = new ComposerSession(init({ to: [] }), deps());
    expect(await t.send()).toBe(false);
    expect(t.getState().sendError).toMatch(/recipient/i);
    expect(seeded.server.sent).toHaveLength(0);
  });

  it("marks the message sent only after EmailSubmission/set succeeded, then it is in Sent", async () => {
    const s = new ComposerSession(init(), deps());
    const ok = await s.send();
    expect(ok).toBe(true);
    expect(s.getState().send).toBe("sent");
    expect(seeded.server.sent).toHaveLength(1);
    expect(seeded.server.sent[0]).toMatchObject({ mailFrom: "alex@alpha.test", rcptTo: ["marta@northwind.example"] });
    expect(sentOf().some((e) => e.subject === "Hello")).toBe(true);
    expect(draftsOf().some((e) => e.subject === "Hello")).toBe(false);
  });

  it("never says sent when the server refuses the submission, and leaves no stray draft", async () => {
    seeded.server.failNextSubmission = "forbidden";
    const s = new ComposerSession(init(), deps());
    expect(await s.send()).toBe(false);
    expect(s.getState().send).toBe("error");
    expect(s.getState().sendError).toBeTruthy();
    expect(seeded.server.sent).toHaveLength(0);
    expect(sentOf().some((e) => e.subject === "Hello")).toBe(false);
    await vi.waitFor(() => expect(draftsOf().some((e) => e.subject === "Hello")).toBe(false));
    // the user can fix and retry: a definite refusal gets a fresh idempotency key, so this goes through
    expect(await s.send()).toBe(true);
    expect(seeded.server.sent).toHaveLength(1);
  });

  it("duplicate-send guard: a double click sends exactly one message", async () => {
    seeded.server.latencyMs = 50;
    const s = new ComposerSession(init(), deps());
    const [a, b, c] = await Promise.all([s.send(), s.send(), s.send()]);
    expect([a, b, c].filter(Boolean)).toHaveLength(1);
    expect(seeded.server.sent).toHaveLength(1);
    // and after success, a late click does nothing either
    expect(await s.send()).toBe(false);
    expect(seeded.server.sent).toHaveLength(1);
  });

  it("carries the idempotency keyword and keeps the same key across an unanswered request", async () => {
    const s = new ComposerSession(init(), deps());
    seeded.server.offline = true;
    expect(await s.send()).toBe(false);
    expect(s.getState().sendError).toMatch(/not sent/i);
    seeded.server.offline = false;
    expect(await s.send()).toBe(true);
    const creates = seeded.server.requests
      .flatMap((r) => r.methodCalls)
      .filter((c) => c[0] === "Email/set" && (c[1]["create"] as Record<string, unknown> | undefined)?.["m"]);
    expect(creates).toHaveLength(1); // the offline attempt never reached the server
    const kw = ((creates[0]![1]["create"] as Record<string, { keywords: Record<string, boolean> }>)["m"]!).keywords;
    expect(Object.keys(kw).filter((k) => k.startsWith("$pm-idem-"))).toEqual(["$pm-idem-key-1"]);
  });

  it("409 duplicate_submission means \"already sent\": no error, no second message", async () => {
    const s1 = new ComposerSession(init(), deps({ uuid: () => "same" }));
    expect(await s1.send()).toBe(true);
    const s2 = new ComposerSession(init(), deps({ uuid: () => "same" }));
    expect(await s2.send()).toBe(true);
    expect(s2.getState().send).toBe("sent");
    expect(s2.getState().sendError).toBeNull();
    expect(seeded.server.sent).toHaveLength(1);
  });

  it("a visible From that is not allowed answers 200 forbiddenFrom: clear error, nothing sent, the text survives as a draft", async () => {
    vi.useFakeTimers();
    identities = identities.map((i, n) => (n === 0 ? { ...i, email: "ceo@elsewhere.test" } : i));
    const s = new ComposerSession(init({ subject: "Keep me" }), deps());
    expect(await s.send()).toBe(false);
    expect(s.getState().send).toBe("error");
    expect(s.getState().sendError).toMatch(/not authorized as a sender/i);
    expect(s.getState().sendError).toMatch(/draft is kept/i);
    expect(seeded.server.sent).toHaveLength(0);
    // the submission was refused per object, not with an HTTP error
    const attempt = seeded.server.requests.find((r) => r.methodCalls.some((c) => c[0] === "EmailSubmission/set"))!;
    expect(attempt.methodCalls.map((c) => c[0])).toEqual(["Email/set", "EmailSubmission/set"]);
    // the copy made for sending is removed and the composer content is saved as the (single) draft
    await vi.advanceTimersByTimeAsync(2000);
    const mine = draftsOf().filter((d) => d.subject === "Keep me");
    expect(mine).toHaveLength(1);
    expect(s.getState().save).toBe("saved");
    // the user fixes the sender and the same session can send
    identities = identities.map((i, n) => (n === 0 ? { ...i, email: "alex@alpha.test" } : i));
    s.update({ identityId: identities[0]!.id });
    expect(await s.send()).toBe(true);
    expect(seeded.server.sent).toHaveLength(1);
  });

  it("an envelope sender mismatch is the request-level 403 sender_not_allowed", () => {
    const e = new JmapError("request", "sender_not_allowed", "x", 403);
    expect(sendErrorText(e)).toMatch(/not authorized as a sender/i);
  });

  it("refuses more than 50 distinct recipients before touching the network", async () => {
    const many = (n: number) => parseRecipients(Array.from({ length: n }, (_, i) => `r${i}@bulk.example`).join(", "));
    const s = new ComposerSession(init({ to: many(30), cc: many(30).map((r) => ({ ...r, email: r.email.replace("r", "c"), raw: r.raw })) }), deps());
    const before = seeded.server.requests.length;
    expect(await s.send()).toBe(false);
    expect(s.getState().sendError).toMatch(/at most 50 recipients/i);
    expect(s.getState().sendError).toMatch(/Remove 10/);
    expect(seeded.server.requests.length).toBe(before);
    // exactly 50 is fine, and the same address in To and Cc counts once
    const ok = new ComposerSession(init({ to: many(50), cc: many(5) }), deps());
    expect(ok.problems()).toEqual([]);
    expect(await ok.send()).toBe(true);
    expect(seeded.server.sent[0]!.rcptTo).toHaveLength(50);
  });

  it("429 send_budget_exceeded explains the daily limit with the wait from Retry-After and keeps the message", async () => {
    seeded.server.sendBudget.set(seeded.a.id, 0);
    seeded.server.budgetRetryAfter = 7200;
    const s = new ComposerSession(init(), deps());
    expect(await s.send()).toBe(false);
    expect(s.getState().sendError).toMatch(/Daily sending limit/);
    expect(s.getState().sendError).toMatch(/in about 2 hours/);
    expect(seeded.server.sent).toHaveLength(0);
    seeded.server.sendBudget.set(seeded.a.id, 10);
    expect(await s.send()).toBe(true);
    expect(seeded.server.sendBudgetLeft(seeded.a.id)).toBe(9);
  });

  it("429 rate limit on /jmap is reported with its Retry-After and the next attempt works", async () => {
    seeded.server.rateLimitNext = 1;
    seeded.server.rateLimitRetryAfter = 30;
    const s = new ComposerSession(init(), deps());
    expect(await s.send()).toBe(false);
    expect(s.getState().sendError).toMatch(/Too many requests/);
    expect(s.getState().sendError).toMatch(/in 30 seconds/);
    expect(await s.send()).toBe(true);
  });

  it("never sends header properties and never reuses a creation id inside one request", async () => {
    vi.useFakeTimers();
    const s = new ComposerSession(init({ bcc: parseRecipients("b@x.example"), inReplyTo: ["a@x"], references: ["a@x"] }), deps());
    s.update({ body: "draft first" });
    await vi.advanceTimersByTimeAsync(1600);
    s.update({ body: "again" });
    await vi.advanceTimersByTimeAsync(1600);
    vi.useRealTimers();
    expect(await s.send()).toBe(true);
    for (const r of seeded.server.requests) {
      const ids: string[] = [];
      for (const [name, args] of r.methodCalls) {
        if (name !== "Email/set" && name !== "EmailSubmission/set") continue;
        for (const [cid, obj] of Object.entries((args["create"] as Record<string, Record<string, unknown>>) ?? {})) {
          ids.push(cid);
          expect(Object.keys(obj).filter((k) => k === "headers" || k.startsWith("header:"))).toEqual([]);
        }
      }
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("Bcc recipients get the message but are not in its headers", async () => {
    const s = new ComposerSession(init({ bcc: parseRecipients("secret@beta.test") }), deps());
    expect(await s.send()).toBe(true);
    expect(seeded.server.sent[0]!.rcptTo).toContain("secret@beta.test");
    const msg = sentOf().find((e) => e.subject === "Hello")!;
    expect(msg.bcc).toEqual([]);
  });

  it("uploads attachments through the upload route and refuses to send while one is running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const upload: ComposerDeps["upload"] = async (_acc, file, onProgress) => {
      onProgress(0.5);
      await gate;
      onProgress(1);
      return { blobId: "blob-up-1", type: file.type, size: file.size };
    };
    const s = new ComposerSession(init(), deps({ upload }));
    s.addFiles([new File(["hello"], "notes.txt", { type: "text/plain" })]);
    expect(s.getState().attachments[0]).toMatchObject({ name: "notes.txt", status: "uploading" });
    expect(await s.send()).toBe(false);
    expect(s.getState().sendError).toMatch(/attachments/i);
    release();
    await vi.waitFor(() => expect(s.getState().attachments[0]!.status).toBe("ready"));
    seeded.server.blobs.set("blob-up-1", { type: "text/plain", bytes: new TextEncoder().encode("hello") });
    expect(await s.send()).toBe(true);
    const sent = sentOf().find((e) => e.subject === "Hello")!;
    expect(sent.attachments.map((a) => a.name)).toEqual(["notes.txt"]);
  });

  it("refuses a file above 25 MiB without uploading it", () => {
    const upload = vi.fn();
    const s = new ComposerSession(init(), deps({ upload }));
    const big = new File([new Uint8Array(1)], "big.bin");
    Object.defineProperty(big, "size", { value: 26 * 1024 * 1024 });
    s.addFiles([big]);
    expect(upload).not.toHaveBeenCalled();
    expect(s.getState().attachments[0]).toMatchObject({ status: "error", error: expect.stringMatching(/25 MiB/) });
  });

  it("switching to a mailbox in another account moves the draft and re-uploads attachments there", async () => {
    vi.useFakeTimers();
    const uploads: string[] = [];
    const upload: ComposerDeps["upload"] = async (acc, file) => {
      uploads.push(acc);
      return { blobId: `b-${acc}`, type: file.type, size: file.size };
    };
    const s = new ComposerSession(init(), deps({ upload }));
    s.addFiles([new File(["x"], "a.txt")]);
    await vi.advanceTimersByTimeAsync(10);
    s.update({ body: "saved in A" });
    await vi.advanceTimersByTimeAsync(1600);
    expect(draftsOf(seeded.a).some((d) => d.subject === "Hello")).toBe(true);
    s.update({ identityId: identities[1]!.id });
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.getState().accountId).toBe(seeded.b.id);
    expect(uploads).toEqual([seeded.a.id, seeded.b.id]);
    expect(draftsOf(seeded.a).some((d) => d.subject === "Hello")).toBe(false);
    expect(draftsOf(seeded.b).some((d) => d.subject === "Hello")).toBe(true);
  });
});

describe("replies", () => {
  async function detailOf(subject: string) {
    const store = new MailStore({ jmap: new JmapClient(), fetchMailboxes: async () => [] });
    await store.boot();
    const key = store.getState().list.keys.find((k) => store.getState().emails[k]!.subject === subject)!;
    return store.loadDetail(key);
  }

  it("reply goes to the sender (or Reply-To), threads with In-Reply-To/References and prefixes the subject once", async () => {
    const d = await detailOf("Action required: confirm your account"); // has a Reply-To
    const r = buildReply("reply", d, identities)!;
    expect(r.to.map((x) => x.email)).toEqual(["help@collector.example"]);
    expect(r.subject).toBe("Re: Action required: confirm your account");
    expect(r.inReplyTo).toEqual(d.messageId);
    expect(r.references).toEqual(d.messageId);
    expect(r.accountId).toBe(seeded.a.id);
    const again = buildReply("reply", { ...d, summary: { ...d.summary, subject: "Re: x" } }, identities)!;
    expect(again.subject).toBe("Re: x");
  });

  it("reply all adds the other recipients but never me", async () => {
    const d = await detailOf("Re: venue for the offsite");
    const withMore = { ...d, summary: { ...d.summary, to: [{ name: null, email: "alex@alpha.test" }, { name: null, email: "third@x.example" }] }, cc: [{ name: null, email: "cc@x.example" }, { name: null, email: "alex@alpha.test" }] };
    const r = buildReply("replyAll", withMore, identities)!;
    expect(r.to.map((x) => x.email)).toContain("third@x.example");
    expect([...r.to, ...r.cc].map((x) => x.email)).not.toContain("alex@alpha.test");
    expect(r.cc.map((x) => x.email)).toEqual(["cc@x.example"]);
  });

  it("replying to a message with a non-standard Message-ID still sends (invalid threading ids are dropped)", async () => {
    seeded.server.deliver(seeded.a, {
      subject: "Odd id",
      from: { name: "Odd", email: "odd@sender.example" },
      messageId: ["<weird id@@x>", "good-1@sender.example", "no-at-sign"],
      references: ["<old@x>", "old-2@sender.example"],
    });
    const d = await detailOf("Odd id");
    const r = buildReply("reply", d, identities)!;
    const s = new ComposerSession(r, deps());
    expect(await s.send()).toBe(true);
    expect(s.getState().sendError).toBeNull();
    const sent = sentOf().find((e) => e.subject === "Re: Odd id")!;
    expect(sent.inReplyTo).toEqual(["good-1@sender.example"]);
    expect(sent.references).toEqual(["old-2@sender.example", "good-1@sender.example"]);
  });

  it("the contract double answers 400 for a non-conforming msg-id sent raw", async () => {
    const res = await fetch("/api/v1/jmap", {
      method: "POST",
      headers: { "content-type": "application/json", [CSRF_HEADER]: CSRF_HEADER_VALUE },
      body: JSON.stringify({
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
        methodCalls: [["Email/set", { accountId: seeded.a.id, create: { c1: { mailboxIds: {}, inReplyTo: ["<a@b>"] } } }, "x"]],
      }),
    });
    expect(res.status).toBe(400);
  });

  it("forward quotes the original, carries its attachments and has no recipients", async () => {
    const d = await detailOf("Contract amendment v3 and the architecture diagram");
    const r = buildReply("forward", d, identities)!;
    expect(r.subject).toBe("Fwd: Contract amendment v3 and the architecture diagram");
    expect(r.to).toEqual([]);
    expect(r.body).toContain("Forwarded message");
    expect(r.forwardedAttachments.map((a) => a.name)).toEqual(["amendment-v3.pdf", "architecture.svg"]);
  });

  it("quoted original is escaped: markup in the source is text in the reply", async () => {
    const d = await detailOf("Contract amendment v3 and the architecture diagram");
    const evil = { ...d, text: "<img src=x onerror=alert(1)><script>alert(2)</script>" };
    const r = buildReply("reply", evil, identities)!;
    expect(r.body).not.toMatch(/<img|<script/i);
    expect(r.body).toContain("&lt;img");
  });
});
