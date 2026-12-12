import { describe, expect, it } from "vitest";
import { isValidEmail, parseAddress, splitAddresses } from "../lib/address";
import { buildReply, htmlToText } from "../lib/reply";
import { createMockBackend } from "../ipc/mock";
import { toAppError } from "../ipc/client";
import { frameCsp } from "../components/MessageFrame";
import type { Account, MessageDetail } from "../ipc/types";

describe("addresses", () => {
  it("validates", () => {
    expect(isValidEmail("a@b.co")).toBe(true);
    expect(isValidEmail("a@b")).toBe(false);
    expect(isValidEmail("a b@c.de")).toBe(false);
  });
  it("parses names and bare addresses", () => {
    expect(parseAddress('"Doe, Jane" <jane@x.org>')).toEqual({ name: "Doe, Jane", email: "jane@x.org" });
    expect(parseAddress("jane@x.org")).toEqual({ name: null, email: "jane@x.org" });
  });
  it("splits lists without breaking quoted commas", () => {
    expect(splitAddresses('"Doe, Jane" <j@x.org>, b@y.org; c@z.org')).toEqual(['"Doe, Jane" <j@x.org>', "b@y.org", "c@z.org"]);
  });
});

describe("reply building", () => {
  const me: Account = { id: "a", email: "me@x.org", displayName: "Me", provider: "custom", color: "red", status: "ok", lastSyncAt: null, auth: "password" };
  const msg = (over: Partial<MessageDetail> = {}): MessageDetail => ({
    id: "m1", accountId: "a", folderId: "f", threadId: "t", from: [{ name: "Ann", email: "ann@y.org" }], to: [{ name: null, email: "me@x.org" }, { name: null, email: "bo@y.org" }],
    subject: "Plan", snippet: "", date: "2026-12-12T10:00:00Z", unread: false, starred: false, hasAttachments: false, cc: [{ name: null, email: "cy@y.org" }], bcc: [], replyTo: [],
    messageIdHeader: null, html: null, text: "hello", remoteContentBlocked: 0, remoteContentAllowed: false, attachments: [], ...over,
  });
  it("reply goes to the sender", () => {
    const r = buildReply(msg(), "reply", [me]);
    expect(r.to.map((a) => a.email)).toEqual(["ann@y.org"]);
    expect(r.subject).toBe("Re: Plan");
  });
  it("reply-all excludes me and de-duplicates", () => {
    const r = buildReply(msg(), "replyAll", [me]);
    expect(r.to.map((a) => a.email)).toEqual(["ann@y.org", "bo@y.org"]);
    expect(r.cc.map((a) => a.email)).toEqual(["cy@y.org"]);
  });
  it("forward has no recipients and an Fwd subject", () => {
    const r = buildReply(msg({ subject: "Re: Plan" }), "forward", [me]);
    expect(r.to).toEqual([]);
    expect(r.subject).toBe("Fwd: Re: Plan");
    expect(r.forwardOf).toBe("m1");
  });
  it("turns HTML into text without executing anything", () => {
    expect(htmlToText("<p>Hi <b>there</b></p><script>alert(1)</script>")).toBe("Hi there");
  });
});

describe("frame CSP", () => {
  it("blocks https images until allowed", () => {
    expect(frameCsp(false)).not.toContain("https:");
    expect(frameCsp(true)).toContain("img-src data: blob: https:");
    expect(frameCsp(false)).toContain("default-src 'none'");
  });
});

describe("errors", () => {
  it("normalises rejections", () => {
    expect(toAppError({ code: "network", message: "x" })).toEqual({ code: "network", message: "x" });
    expect(toAppError("boom")).toEqual({ code: "internal", message: "boom" });
    expect(toAppError({ code: "weird", message: "m" }).code).toBe("internal");
  });
});

describe("mock backend", () => {
  it("has three accounts and around sixty-plus messages, paged by cursor", async () => {
    const b = createMockBackend({ latency: 0, ambient: false });
    expect((await b.listAccounts()).map((a) => a.provider)).toEqual(["custom", "gmail", "unlisted"]);
    const folders = await b.listFolders({});
    const total = folders.reduce((n, f) => n + f.total, 0);
    expect(total).toBeGreaterThanOrEqual(60);
    const p1 = await b.listMessages({ mailbox: { kind: "unified", role: "inbox" }, limit: 10 });
    expect(p1.items).toHaveLength(10);
    expect(p1.nextCursor).toBe("10");
    const p2 = await b.listMessages({ mailbox: { kind: "unified", role: "inbox" }, cursor: p1.nextCursor ?? "", limit: 10 });
    expect(p2.items[0]?.id).not.toBe(p1.items[0]?.id);
    expect((p1.items[0]?.date ?? "") >= (p1.items[9]?.date ?? "")).toBe(true);
    b.dispose();
  });
  it("blocks remote content until load_remote_content", async () => {
    const b = createMockBackend({ latency: 0, ambient: false });
    const hit = await b.search({ query: "December issue", limit: 5 });
    const id = hit.items[0]?.id ?? "";
    const before = await b.getMessage({ id });
    expect(before.remoteContentBlocked).toBe(3);
    const after = await b.loadRemoteContent({ id });
    expect(after.remoteContentBlocked).toBe(0);
    b.dispose();
  });
});
