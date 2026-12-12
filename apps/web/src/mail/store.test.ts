import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MailStore, PAGE_SIZE, diffPatch } from "./store";
import { JmapClient } from "./jmap/client";
import { DEFAULT_VIEW, isUnread } from "./model";
import type { ViewSpec } from "./model";
import { fakeFetch } from "./testing/fakeFetch";
import { seedFake } from "./testing/seed";
import type { Seeded } from "./testing/seed";

let seeded: Seeded;
let store: MailStore;

async function makeStore(opts: { inboxCount?: number } = {}) {
  seeded = seedFake({ inboxCount: opts.inboxCount ?? 20 });
  vi.stubGlobal("fetch", fakeFetch(seeded.server));
  store = new MailStore({
    jmap: new JmapClient(),
    fetchMailboxes: async () =>
      [...seeded.server.accounts.values()].map((a) => ({ id: a.id, address: a.address, displayName: a.name, usedBytes: 1, quotaBytes: 100 })),
  });
  await store.boot();
}

beforeEach(() => vi.useRealTimers());
afterEach(() => vi.unstubAllGlobals());

const keysOf = () => store.getState().list.keys;
const mail = (key: string) => store.getState().emails[key];

describe("boot and unified list", () => {
  it("loads accounts, folders and identities and shows the unified inbox newest first", async () => {
    await makeStore();
    const s = store.getState();
    expect(s.boot).toBe("ready");
    expect(s.accounts.map((a) => a.address)).toEqual(["alex@alpha.test", "alex@beta.test"]);
    expect(s.folders.filter((f) => f.role === "inbox")).toHaveLength(2);
    expect(s.identities).toHaveLength(2);
    const rows = keysOf().map((k) => mail(k)!);
    expect(rows.length).toBeGreaterThan(20);
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1]!.ts).toBeGreaterThanOrEqual(rows[i]!.ts);
    expect(new Set(rows.map((r) => r.accountId)).size).toBe(2); // merged from both mailboxes
    expect(s.list.hasMore).toBe(false);
  });

  it("sends one Email/query per account with limit and a back-referenced Email/get", async () => {
    await makeStore();
    const req = seeded.server.requests.find((r) => r.methodCalls.some((c) => c[0] === "Email/query"))!;
    const queries = req.methodCalls.filter((c) => c[0] === "Email/query");
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q[1]["limit"]).toBe(PAGE_SIZE);
      expect(q[1]["filter"]).toMatchObject({ inMailbox: expect.any(String) });
    }
  });

  it("pages incrementally without duplicates or gaps, keeping the merge order", async () => {
    await makeStore({ inboxCount: 130 });
    const first = keysOf();
    expect(store.getState().list.hasMore).toBe(true);
    expect(first.length).toBeLessThanOrEqual(PAGE_SIZE * 2);
    let guard = 0;
    while (store.getState().list.hasMore && guard++ < 10) await store.loadMore();
    const all = keysOf();
    expect(new Set(all).size).toBe(all.length);
    const total = [...seeded.server.accounts.values()].reduce(
      (n, a) => n + [...a.emails.values()].filter((e) => e.mailboxIds[seeded.server.folder(a, "inbox").id]).length,
      0,
    );
    expect(all.length).toBe(total);
    const rows = all.map((k) => mail(k)!);
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1]!.ts).toBeGreaterThanOrEqual(rows[i]!.ts);
  });

  it("never shows an older message from one mailbox before the unloaded newer ones of another", async () => {
    await makeStore({ inboxCount: 130 });
    // Everything displayed must be at least as new as the oldest loaded row of any mailbox that has more pages.
    const rows = keysOf().map((k) => mail(k)!);
    // The first mailbox has more pages; the second is exhausted and must not hide anything.
    const loadedA = Object.values(store.getState().emails).filter((m) => m.accountId === seeded.a.id);
    const boundary = Math.min(...loadedA.map((m) => m.ts));
    expect(rows.every((r) => r.ts >= boundary)).toBe(true);
  });

  it("builds the starred view as a keyword filter and All Mail excluding Trash and Spam", async () => {
    await makeStore();
    const starred: ViewSpec = { ...DEFAULT_VIEW, target: { type: "starred" } };
    await store.setView(starred);
    expect(keysOf().length).toBeGreaterThan(0);
    expect(keysOf().every((k) => mail(k)!.keywords["$flagged"])).toBe(true);
    await store.setView({ ...DEFAULT_VIEW, target: { type: "all" } });
    const trash = seeded.server.folder(seeded.a, "trash").id;
    expect(keysOf().some((k) => mail(k)!.mailboxIds[trash])).toBe(false);
  });

  it("passes the search text as a JMAP text filter", async () => {
    await makeStore();
    await store.setView({ ...DEFAULT_VIEW, search: "invoice" });
    const last = seeded.server.requests.at(-1)!;
    const q = last.methodCalls.find((c) => c[0] === "Email/query")!;
    expect(JSON.stringify(q[1]["filter"])).toContain('"text":"invoice"');
    expect(keysOf().every((k) => /invoice/i.test(mail(k)!.subject + mail(k)!.preview))).toBe(true);
  });

  it("ignores the answer of a view the user already left", async () => {
    await makeStore();
    seeded.server.latencyMs = 30;
    const slow = store.setView({ ...DEFAULT_VIEW, target: { type: "role", role: "trash" } });
    const fast = store.setView({ ...DEFAULT_VIEW, target: { type: "role", role: "sent" } });
    await Promise.all([slow, fast]);
    expect(store.getState().view.target).toEqual({ type: "role", role: "sent" });
    expect(keysOf().every((k) => Object.keys(mail(k)!.mailboxIds).includes(seeded.server.folder(seeded.a, "sent").id))).toBe(true);
  });
});

describe("optimistic updates and rollback", () => {
  it("marks read locally at once and persists with one Email/set", async () => {
    await makeStore();
    const key = keysOf().find((k) => isUnread(mail(k)!))!;
    const before = seeded.server.requests.length;
    const p = store.setSeen([key], true);
    expect(isUnread(mail(key)!)).toBe(false); // synchronous, before the server answered
    await p;
    const sets = seeded.server.requests.slice(before).flatMap((r) => r.methodCalls).filter((c) => c[0] === "Email/set");
    expect(sets).toHaveLength(1);
    expect(sets[0]![1]["update"]).toEqual({ [mail(key)!.id]: { "keywords/$seen": true } });
    const acc = seeded.server.accounts.get(mail(key)!.accountId)!;
    expect(acc.emails.get(mail(key)!.id)!.keywords["$seen"]).toBe(true);
  });

  it("rolls back when the server refuses the update and says so", async () => {
    await makeStore();
    const key = keysOf().find((k) => isUnread(mail(k)!))!;
    seeded.server.rejectUpdatesFor.add(mail(key)!.id);
    await store.setSeen([key], true);
    expect(isUnread(mail(key)!)).toBe(true);
    expect(store.getState().notice).toMatchObject({ kind: "error" });
  });

  it("rolls back every change when the network is down", async () => {
    await makeStore();
    const keys = keysOf().slice(0, 3);
    const before = keys.map((k) => mail(k)!.keywords["$flagged"]);
    seeded.server.offline = true;
    await store.setStarred(keys, true);
    expect(keys.map((k) => mail(k)!.keywords["$flagged"])).toEqual(before);
    expect(store.getState().online).toBe(false);
    expect(store.getState().notice?.text).toMatch(/offline/i);
  });

  it("archive removes the rows from the inbox immediately; a failure brings them back in place", async () => {
    await makeStore();
    const key = keysOf()[2]!;
    const order = [...keysOf()];
    seeded.server.rejectUpdatesFor.add(mail(key)!.id);
    const p = store.move([key], { role: "archive" }, "Archived");
    expect(keysOf()).not.toContain(key);
    await p;
    expect(keysOf()).toEqual(order);
  });

  it("archive succeeds, moves the message on the server, and offers undo", async () => {
    await makeStore();
    const key = keysOf()[0]!;
    const { accountId, id } = mail(key)!;
    await store.move([key], { role: "archive" }, "Archived");
    const acc = seeded.server.accounts.get(accountId)!;
    expect(Object.keys(acc.emails.get(id)!.mailboxIds)).toEqual([seeded.server.folder(acc, "archive").id]);
    expect(keysOf()).not.toContain(key);
    const undo = store.getState().notice?.undo;
    expect(undo).toBeTypeOf("function");
    undo!();
    await vi.waitFor(() => expect(keysOf()).toContain(key));
    await vi.waitFor(() => expect(Object.keys(acc.emails.get(id)!.mailboxIds)).toEqual([seeded.server.folder(acc, "inbox").id]));
  });

  it("reports mailboxes that have no Archive folder instead of pretending", async () => {
    await makeStore();
    seeded.a.folders = seeded.a.folders.filter((f) => f.role !== "archive");
    await store.boot();
    const key = keysOf().find((k) => mail(k)!.accountId === seeded.a.id)!;
    const skipped = await store.move([key], { role: "archive" }, "Archived");
    expect(skipped).toBe(1);
    expect(keysOf()).toContain(key);
    expect(store.getState().notice?.kind).toBe("error");
  });

  it("permanent delete removes the row and the server copy", async () => {
    await makeStore();
    const key = keysOf()[0]!;
    const { accountId, id } = mail(key)!;
    await store.destroy([key]);
    expect(keysOf()).not.toContain(key);
    expect(seeded.server.accounts.get(accountId)!.emails.has(id)).toBe(false);
  });

  it("diffPatch only mentions what changed", () => {
    const base = { keywords: { $seen: true }, mailboxIds: { a: true } } as never;
    const next = { keywords: { $flagged: true }, mailboxIds: { b: true } } as never;
    expect(diffPatch(base, next)).toEqual({ "keywords/$seen": null, "keywords/$flagged": true, mailboxIds: { b: true } });
  });
});

describe("incremental sync", () => {
  it("shows a newly delivered message without a reload and drops a destroyed one", async () => {
    await makeStore();
    const acc = seeded.a;
    const fresh = seeded.server.deliver(acc, { from: { name: "New Sender", email: "new@sender.example" }, subject: "Just arrived", text: "hi" });
    await store.sync();
    const top = mail(keysOf()[0]!)!;
    expect(top.subject).toBe("Just arrived");
    expect(top.id).toBe(fresh.id);
    // another client deletes it
    acc.emails.delete(fresh.id);
    (acc as unknown as { log: unknown[] }).log.push({ state: ++acc.state, created: [], updated: [], destroyed: [fresh.id] });
    await store.sync();
    expect(keysOf().some((k) => mail(k)?.id === fresh.id)).toBe(false);
  });

  it("applies flag changes made elsewhere to rows already loaded", async () => {
    await makeStore();
    const key = keysOf().find((k) => isUnread(mail(k)!))!;
    const { accountId, id } = mail(key)!;
    const acc = seeded.server.accounts.get(accountId)!;
    acc.emails.get(id)!.keywords["$seen"] = true;
    (acc.log as unknown[]).push({ state: ++acc.state, created: [], updated: [id], destroyed: [] });
    await store.sync();
    expect(isUnread(mail(key)!)).toBe(false);
  });

  it("goes offline on a network failure and recovers on the next success", async () => {
    await makeStore();
    seeded.server.offline = true;
    await store.sync();
    expect(store.getState().online).toBe(false);
    seeded.server.offline = false;
    seeded.server.deliver(seeded.a, { from: { name: "x", email: "x@y.example" }, subject: "back", text: "" });
    await store.sync();
    expect(store.getState().online).toBe(true);
    expect(mail(keysOf()[0]!)!.subject).toBe("back");
  });

  it("updates folder unread counts from the server", async () => {
    await makeStore();
    const inbox = store.getState().folders.find((f) => f.accountId === seeded.a.id && f.role === "inbox")!;
    seeded.server.deliver(seeded.a, { from: { name: "x", email: "x@y.example" }, subject: "unread one", text: "" });
    await store.sync();
    const after = store.getState().folders.find((f) => f.id === inbox.id)!;
    expect(after.unread).toBe(inbox.unread + 1);
  });
});

describe("detail and thread", () => {
  it("fetches bodies, attachments and authentication headers on demand, once", async () => {
    await makeStore();
    const key = keysOf().find((k) => mail(k)!.subject.startsWith("The December issue"))!;
    const d = await store.loadDetail(key);
    expect(d.html).toContain("December issue");
    expect(d.authenticationResults[0]).toMatch(/^mx\.fake\.test/);
    const calls = seeded.server.requests.length;
    await store.loadDetail(key);
    expect(seeded.server.requests.length).toBe(calls);
  });

  it("returns the whole conversation of a thread in chronological order", async () => {
    await makeStore();
    const key = keysOf().find((k) => mail(k)!.subject === "Re: venue for the offsite" && mail(k)!.from?.name === "Lena Vogt")!;
    const m = mail(key)!;
    const thread = await store.loadThread(m.accountId, m.threadId);
    expect(thread.map((t) => t.from?.name)).toEqual(["Tomas Berg", "Lena Vogt"]);
  });
});
