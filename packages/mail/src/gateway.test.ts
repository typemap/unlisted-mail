import { describe, expect, it } from "vitest";
import { GATEWAY_LIMITS, validateJmapRequest, type GatewayResult } from "./gateway.js";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUB = "urn:ietf:params:jmap:submission";

const opts = {
  accountMap: { "mbx-a": "sa", "mbx-b": "sb" },
  allowedFromAddresses: ["Alice@alpha.test", "alias@alpha.test"],
};

const req = (methodCalls: unknown[], using: string[] = [CORE, MAIL]) => ({ using, methodCalls });
const run = (r: unknown): GatewayResult => validateJmapRequest(r, opts);

function expectRejected(r: GatewayResult, code: string, callIndex?: number): void {
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r.rejection.code).toBe(code);
  if (callIndex !== undefined) expect(r.rejection.callIndex).toBe(callIndex);
}

const envelope = (from: string) => ({
  identityId: "i1",
  emailId: "e1",
  envelope: { mailFrom: { email: from }, rcptTo: [{ email: "bob@beta.test" }] },
});

describe("gateway: accepted requests", () => {
  it("rewrites the opaque accountId to the Stalwart account id and keeps everything else", () => {
    const r = run(
      req([
        ["Email/query", { accountId: "mbx-a", filter: { inMailbox: "m1" }, limit: 50 }, "q"],
        ["Email/get", { accountId: "mbx-a", "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["id", "subject"] }, "g"],
      ]),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.accountIds).toEqual(["sa"]);
    expect(r.request.methodCalls[0]?.[1]["accountId"]).toBe("sa");
    expect(r.request.methodCalls[1]?.[1]["accountId"]).toBe("sa");
    expect(r.request.methodCalls[1]?.[1]["#ids"]).toEqual({ resultOf: "q", name: "Email/query", path: "/ids" });
  });

  it("accepts every allowed method", () => {
    const calls: [string, Record<string, unknown>][] = [
      ["Mailbox/get", { ids: null }],
      ["Mailbox/query", { limit: 10 }],
      ["Mailbox/changes", { sinceState: "s" }],
      ["Mailbox/set", { create: { n: { name: "Folder", parentId: null } }, update: { m1: { name: "x", isSubscribed: true } } }],
      ["Email/get", { ids: ["e1"] }],
      ["Email/query", { limit: 200 }],
      ["Email/changes", { sinceState: "s", maxChanges: 100 }],
      ["Email/queryChanges", { sinceQueryState: "s" }],
      ["Email/set", { update: { e1: { "keywords/$seen": true } } }],
      ["Thread/get", { ids: ["t1"] }],
      ["Thread/changes", { sinceState: "s" }],
      ["Identity/get", { ids: null }],
      ["EmailSubmission/get", { ids: ["s1"] }],
      ["EmailSubmission/set", { create: { s: envelope("alias@alpha.test") } }],
    ];
    for (const [method, args] of calls) {
      const r = run(req([[method, { accountId: "mbx-b", ...args }, "c"]], [CORE, MAIL, SUB]));
      expect(r.ok, method).toBe(true);
    }
  });

  it("allows the mailFrom case-insensitively but never with whitespace or other text", () => {
    const r = run(req([["EmailSubmission/set", { accountId: "mbx-a", create: { s: envelope("ALICE@alpha.test") } }, "c"]], [CORE, SUB]));
    expect(r.ok).toBe(true);
    for (const bad of [" ALICE@alpha.test ", "alice@alpha.test (x@y.test)", "<alice@alpha.test>", "alice@alpha.test>"]) {
      const b = run(req([["EmailSubmission/set", { accountId: "mbx-a", create: { s: envelope(bad) } }, "c"]], [CORE, SUB]));
      expect(b.ok, bad).toBe(false);
    }
  });

  it("allows exactly 16 calls and a back-reference to an earlier call", () => {
    const calls = Array.from({ length: 16 }, (_, i) => ["Mailbox/get", { accountId: "mbx-a", ids: null }, `c${i}`]);
    expect(run(req(calls)).ok).toBe(true);
  });

  it("tracks the accounts of a multi-account request", () => {
    const r = run(
      req([
        ["Mailbox/get", { accountId: "mbx-a", ids: null }, "a"],
        ["Mailbox/get", { accountId: "mbx-b", ids: null }, "b"],
      ]),
    );
    expect(r.ok && r.accountIds).toEqual(["sa", "sb"]);
  });

  it("accepts a Map as accountMap", () => {
    const r = validateJmapRequest(req([["Mailbox/get", { accountId: "k", ids: null }, "a"]]), {
      accountMap: new Map([["k", "sk"]]),
      allowedFromAddresses: [],
    });
    expect(r.ok && r.request.methodCalls[0]?.[1]["accountId"]).toBe("sk");
  });
});

describe("gateway: rejections", () => {
  it("rejects non-object and malformed requests", () => {
    for (const bad of [null, "x", 42, [], {}, { using: [CORE] }, { using: [], methodCalls: [] }, { using: [CORE], methodCalls: [] }, { using: [CORE], methodCalls: [["Mailbox/get", {}]] }, { using: [CORE], methodCalls: [], extra: 1 }]) {
      expectRejected(run(bad), "invalid_request");
    }
  });

  it("rejects an unknown capability in using", () => {
    expectRejected(run(req([["Mailbox/get", { accountId: "mbx-a", ids: null }, "c"]], [CORE, MAIL, "urn:stalwart:jmap"])), "capability_not_allowed");
    expectRejected(run(req([["Mailbox/get", { accountId: "mbx-a", ids: null }, "c"]], [CORE, MAIL, "urn:ietf:params:jmap:sieve"])), "capability_not_allowed");
  });

  it("rejects duplicate capabilities and a method whose capability is not in using", () => {
    expectRejected(run(req([["Mailbox/get", { accountId: "mbx-a", ids: null }, "c"]], [CORE, CORE])), "invalid_request");
    expectRejected(run(req([["EmailSubmission/get", { accountId: "mbx-a", ids: ["s"] }, "c"]], [CORE, MAIL])), "capability_missing", 0);
    expectRejected(run(req([["Email/get", { accountId: "mbx-a", ids: ["e"] }, "c"]], [CORE])), "capability_missing", 0);
  });

  it("rejects management methods and SearchSnippet/get", () => {
    for (const method of ["x:Account/set", "x:ApiKey/set", "x:Domain/get", "x:QueuedMessage/query", "SearchSnippet/get", "Email/parse", "Blob/get", "Core/echo", "Email/copy", "Identity/set", "Mailbox/queryChanges", "Thread/set", "../Email/get", ""]) {
      expectRejected(run(req([[method, { accountId: "mbx-a" }, "c"]], [CORE, MAIL, SUB])), "method_not_allowed", 0);
    }
  });

  it("rejects more than 16 method calls", () => {
    const calls = Array.from({ length: GATEWAY_LIMITS.maxMethodCalls + 1 }, (_, i) => ["Mailbox/get", { accountId: "mbx-a", ids: null }, `c${i}`]);
    expectRejected(run(req(calls)), "too_many_calls");
  });

  it("rejects duplicate call ids", () => {
    expectRejected(
      run(req([["Mailbox/get", { accountId: "mbx-a", ids: null }, "c"], ["Mailbox/get", { accountId: "mbx-a", ids: null }, "c"]])),
      "duplicate_call_id",
      1,
    );
  });

  it("rejects unknown, missing or non-string accountIds", () => {
    expectRejected(run(req([["Mailbox/get", { accountId: "stalwart-id-d", ids: null }, "c"]])), "unknown_account", 0);
    expectRejected(run(req([["Mailbox/get", { accountId: "sa", ids: null }, "c"]])), "unknown_account", 0); // raw Stalwart id is not an opaque id
    expectRejected(run(req([["Mailbox/get", { ids: null }, "c"]])), "invalid_arguments", 0);
    expectRejected(run(req([["Mailbox/get", { accountId: 1, ids: null }, "c"]])), "invalid_arguments", 0);
    expectRejected(run(req([["Mailbox/get", { accountId: "__proto__", ids: null }, "c"]])), "unknown_account", 0);
  });

  it("rejects oversized limits and id lists", () => {
    expectRejected(run(req([["Email/query", { accountId: "mbx-a", limit: 201 }, "c"]])), "limit_exceeded", 0);
    expectRejected(run(req([["Email/query", { accountId: "mbx-a", limit: 1e9 }, "c"]])), "limit_exceeded", 0);
    expectRejected(run(req([["Mailbox/query", { accountId: "mbx-a", limit: 5000 }, "c"]])), "limit_exceeded", 0);
    expectRejected(run(req([["Email/query", { accountId: "mbx-a" }, "c"]])), "limit_exceeded", 0); // limit is mandatory
    expectRejected(run(req([["Email/query", { accountId: "mbx-a", limit: -1 }, "c"]])), "limit_exceeded", 0);
    expectRejected(run(req([["Email/changes", { accountId: "mbx-a", sinceState: "s", maxChanges: 10_000 }, "c"]])), "limit_exceeded", 0);
    expectRejected(run(req([["Email/get", { accountId: "mbx-a", ids: Array.from({ length: 201 }, (_, i) => `e${i}`) }, "c"]])), "limit_exceeded", 0);
    expectRejected(run(req([["Email/get", { accountId: "mbx-a", ids: ["e"], fetchAllBodyValues: true, maxBodyValueBytes: 1e9 }, "c"]])), "limit_exceeded", 0);
  });

  it("rejects ids: null for unbounded collections", () => {
    expectRejected(run(req([["Email/get", { accountId: "mbx-a", ids: null }, "c"]])), "invalid_arguments", 0);
    expectRejected(run(req([["EmailSubmission/get", { accountId: "mbx-a", ids: null }, "c"]], [CORE, SUB])), "invalid_arguments", 0);
  });

  it("rejects unknown arguments (including x: properties)", () => {
    expectRejected(run(req([["Email/query", { accountId: "mbx-a", limit: 1, "x:override": true }, "c"]])), "invalid_arguments", 0);
    expectRejected(run(req([["Email/get", { accountId: "mbx-a", ids: ["e"], sneaky: 1 }, "c"]])), "invalid_arguments", 0);
    expectRejected(run(req([["Mailbox/set", { accountId: "mbx-a", create: {}, "x:admin": 1 }, "c"]])), "invalid_arguments", 0);
  });

  it("rejects back-references to unknown or later calls, wrong method names and non-referenceable arguments", () => {
    const ref = (resultOf: string, name: string) => ({ resultOf, name, path: "/ids" });
    expectRejected(run(req([["Email/get", { accountId: "mbx-a", "#ids": ref("nope", "Email/query") }, "g"]])), "invalid_back_reference", 0);
    expectRejected(
      run(req([["Email/get", { accountId: "mbx-a", "#ids": ref("q", "Email/query") }, "g"], ["Email/query", { accountId: "mbx-a", limit: 1 }, "q"]])),
      "invalid_back_reference",
      0,
    );
    expectRejected(
      run(req([["Email/query", { accountId: "mbx-a", limit: 1 }, "q"], ["Email/get", { accountId: "mbx-a", "#ids": ref("q", "Mailbox/query") }, "g"]])),
      "invalid_back_reference",
      1,
    );
    expectRejected(
      run(req([["Email/query", { accountId: "mbx-a", limit: 1 }, "q"], ["Email/query", { accountId: "mbx-a", "#limit": ref("q", "Email/query") }, "q2"]])),
      "invalid_back_reference",
      1,
    );
    expectRejected(run(req([["Email/get", { accountId: "mbx-a", "#ids": "not-an-object" }, "g"]])), "invalid_back_reference", 0);
    expectRejected(run(req([["Email/get", { accountId: "mbx-a", "#accountId": ref("q", "Email/query"), ids: [] }, "g"]])), "invalid_back_reference", 0);
    expectRejected(
      run(req([["Email/query", { accountId: "mbx-a", limit: 1 }, "q"], ["Email/get", { accountId: "mbx-a", ids: ["e"], "#ids": ref("q", "Email/query") }, "g"]])),
      "invalid_arguments",
      1,
    );
  });

  it("rejects a back-reference that crosses accounts", () => {
    expectRejected(
      run(
        req([
          ["Email/query", { accountId: "mbx-a", limit: 5 }, "q"],
          ["Email/get", { accountId: "mbx-b", "#ids": { resultOf: "q", name: "Email/query", path: "/ids" } }, "g"],
        ]),
      ),
      "cross_account_reference",
      1,
    );
  });

  it("rejects ACL / sharing properties in Mailbox/set (create, update, patch paths)", () => {
    for (const set of [
      { create: { n: { name: "x", shareWith: { u: { mayRead: true } } } } },
      { create: { n: { name: "x", acl: {} } } },
      { update: { m1: { shareWith: null } } },
      { update: { m1: { "shareWith/someone": { mayRead: true } } } },
      { update: { m1: { "shareWith/someone/mayWrite": true } } },
      { create: { n: { name: "x", myRights: { mayRead: true } } } },
    ]) {
      expectRejected(run(req([["Mailbox/set", { accountId: "mbx-a", ...set }, "c"]])), "acl_property_forbidden", 0);
    }
  });

  it("rejects a spoofed EmailSubmission mailFrom", () => {
    expectRejected(run(req([["EmailSubmission/set", { accountId: "mbx-a", create: { s: envelope("ceo@alpha.test") } }, "c"]], [CORE, SUB])), "sender_not_allowed", 0);
    expectRejected(run(req([["EmailSubmission/set", { accountId: "mbx-a", create: { s: envelope("alice@alpha.test.evil.test") } }, "c"]], [CORE, SUB])), "sender_not_allowed", 0);
    // one good, one spoofed in the same request
    expectRejected(
      run(req([["EmailSubmission/set", { accountId: "mbx-a", create: { a: envelope("alice@alpha.test"), b: envelope("admin@alpha.test") } }, "c"]], [CORE, SUB])),
      "sender_not_allowed",
      0,
    );
  });

  it("rejects EmailSubmission creates without a literal envelope or with SMTP parameters", () => {
    const noEnvelope = { identityId: "i", emailId: "e" };
    expectRejected(run(req([["EmailSubmission/set", { accountId: "mbx-a", create: { s: noEnvelope } }, "c"]], [CORE, SUB])), "invalid_arguments", 0);
    const withParams = envelope("alice@alpha.test");
    (withParams.envelope.mailFrom as Record<string, unknown>)["parameters"] = { AUTH: "<ceo@alpha.test>" };
    expectRejected(run(req([["EmailSubmission/set", { accountId: "mbx-a", create: { s: withParams } }, "c"]], [CORE, SUB])), "invalid_arguments", 0);
    const tooMany = envelope("alice@alpha.test");
    tooMany.envelope.rcptTo = Array.from({ length: 101 }, (_, i) => ({ email: `r${i}@x.test` }));
    expectRejected(run(req([["EmailSubmission/set", { accountId: "mbx-a", create: { s: tooMany } }, "c"]], [CORE, SUB])), "invalid_arguments", 0);
  });

  it("rejects over-complex filters", () => {
    let filter: Record<string, unknown> = { text: "x" };
    for (let i = 0; i < 10; i++) filter = { operator: "AND", conditions: [filter] };
    expectRejected(run(req([["Email/query", { accountId: "mbx-a", limit: 1, filter }, "c"]])), "invalid_arguments", 0);
  });

  it("never echoes request values in a rejection", () => {
    const r = run(req([["Mailbox/get", { accountId: "SECRET-VALUE-123", ids: null }, "c"]]));
    expect(JSON.stringify(r)).not.toContain("SECRET-VALUE-123");
  });

  it("does not mutate its input", () => {
    const input = req([["Mailbox/get", { accountId: "mbx-a", ids: null }, "c"]]);
    const copy = JSON.parse(JSON.stringify(input)) as unknown;
    run(input);
    expect(input).toEqual(copy);
  });
});

describe("gateway: per-mailbox sender allowlist", () => {
  const perMailbox = {
    accountMap: { "mbx-a": "sa", "mbx-b": "sb" },
    allowedFromByMailbox: { "mbx-a": ["a@alpha.test", "alias@alpha.test"], "mbx-b": ["b@alpha.test"] },
  };
  const submit = (account: string, from: string) =>
    validateJmapRequest(req([["EmailSubmission/set", { accountId: account, create: { s: envelope(from) } }, "s"]], [CORE, SUB]), perMailbox);

  it("allows a mailbox its own addresses and aliases only", () => {
    expect(submit("mbx-a", "alias@alpha.test").ok).toBe(true);
    expect(submit("mbx-b", "B@alpha.test").ok).toBe(true);
  });

  it("rejects the other owned mailbox's address and unknown senders", () => {
    expectRejected(submit("mbx-a", "b@alpha.test"), "sender_not_allowed", 0);
    expectRejected(submit("mbx-b", "alias@alpha.test"), "sender_not_allowed", 0);
    expectRejected(submit("mbx-a", "x@evil.test"), "sender_not_allowed", 0);
  });

  it("a mailbox without an entry may send nothing", () => {
    const r = validateJmapRequest(req([["EmailSubmission/set", { accountId: "mbx-a", create: { s: envelope("a@alpha.test") } }, "s"]], [CORE, SUB]), {
      accountMap: { "mbx-a": "sa" },
      allowedFromByMailbox: {},
    });
    expectRejected(r, "sender_not_allowed", 0);
  });
});

describe("gateway: email object allowlist and creation ids", () => {
  const draft = (extra: Record<string, unknown> = {}) => ({
    mailboxIds: { d1: true },
    keywords: { $draft: true },
    from: [{ email: "alice@alpha.test" }],
    to: [{ email: "bob@beta.test" }],
    subject: "hi",
    bodyValues: { t: { value: "x" } },
    textBody: [{ partId: "t", type: "text/plain" }],
    ...extra,
  });
  const create = (obj: Record<string, unknown>, id = "d") => run(req([["Email/set", { accountId: "mbx-a", create: { [id]: obj } }, "c"]]));

  it("accepts the objects the client builds (text, html, attachments, threading, bcc)", () => {
    const ok = create(
      draft({
        cc: [{ name: "C", email: "c@x.test" }],
        bcc: [{ email: "b@x.test" }],
        htmlBody: [{ partId: "h", type: "text/html" }],
        attachments: [{ blobId: "b1", type: "application/pdf", name: "a.pdf", disposition: "attachment" }],
        inReplyTo: ["a@b"],
        references: ["a@b"],
      }),
    );
    expect(ok.ok).toBe(true);
  });

  it("rejects control characters in every string (values and keys), allowing CR/LF/TAB only in a body value's text", () => {
    const bad = ["\r", "\n", "\0", "\t", "\u0001", "\u007f", "\u0085", "\u2028", "\u2029"].map((c) => `a${c}b`);
    for (const s of bad) {
      for (const extra of [
        { subject: s },
        { from: [{ name: s, email: "a@alpha.test" }] },
        { to: [{ email: s }] },
        { keywords: { [s]: true } },
        { bodyStructure: { partId: "t", type: s } },
        { attachments: [{ blobId: "b1", type: "text/plain", name: s }] },
        { attachments: [{ blobId: "b1", type: "text/plain", cid: s }] },
        { bodyValues: { [s]: { value: "x" } }, textBody: [{ partId: "t", type: "text/plain" }] },
        { mailboxIds: { [s]: true } },
      ]) {
        expectRejected(create(draft(extra)), "invalid_arguments", 0);
      }
      expectRejected(run(req([["Email/set", { accountId: "mbx-a", update: { e1: { keywords: { [s]: true } } } }, "c"]])), "invalid_arguments", 0);
      expectRejected(run(req([["Email/set", { accountId: "mbx-a", update: { e1: { [`keywords/${s}`]: true } } }, "c"]])), "invalid_arguments", 0);
    }
    // Body text may be multi-line.
    expect(create(draft({ bodyValues: { t: { value: "line1\r\nline2\tx\n" } }, textBody: [{ partId: "t", type: "text/plain" }] })).ok).toBe(true);
    // ... but not carry other controls or separators.
    for (const c of ["\0", "\u0001", "\u007f", "\u0085", "\u2028", "\u2029"]) {
      expectRejected(create(draft({ bodyValues: { t: { value: `a${c}b` } }, textBody: [{ partId: "t", type: "text/plain" }] })), "invalid_arguments", 0);
    }
  });

  it("messageId / references / inReplyTo accept only msg-id shaped items", () => {
    for (const field of ["messageId", "references", "inReplyTo"]) {
      expect(create(draft({ [field]: ["abc.def@host.example", "x@y"] })).ok, field).toBe(true);
      for (const v of ["x@y>\rFrom: <ceo@evil.test", "x@y>\r\nReply-To: <e@evil.test>", "<a@b>", "a b@c", "no-at-sign", "a@", "@b", "a@b@c", "a@b\tc", `${"x".repeat(250)}@y`, "é@y"]) {
        expectRejected(create(draft({ [field]: [v] })), "invalid_arguments", 0);
      }
    }
    expect(create(draft({ messageId: [`${"x".repeat(124)}@${"y".repeat(125)}`] })).ok).toBe(true);
    expectRejected(create(draft({ messageId: [`${"x".repeat(125)}@${"y".repeat(125)}`] })), "invalid_arguments", 0);
  });

  it("rejects header properties everywhere: top level, headers, bodyStructure, nested subParts, attachments", () => {
    for (const bad of [
      { "header:From": "<x@evil.test>" },
      { "header:From:asAddresses": [{ email: "x@evil.test" }] },
      { "HEADER:Sender:asText": "x" },
      { headers: [{ name: "From", value: "x@evil.test" }] },
      { bodyStructure: { partId: "t", type: "text/plain", "header:From": "<x@evil.test>" } },
      { bodyStructure: { type: "multipart/mixed", subParts: [{ partId: "t", type: "text/plain" }, { partId: "t2", type: "text/plain", "header:Sender": "x" }] } },
      { attachments: [{ blobId: "b1", type: "text/plain", "header:From": "x" }] },
      { htmlBody: [{ partId: "h", headers: [] }] },
    ]) {
      expectRejected(create(draft(bad)), "header_property_forbidden", 0);
    }
    expectRejected(run(req([["Email/set", { accountId: "mbx-a", update: { e1: { "header:From": "x" } } }, "c"]])), "header_property_forbidden", 0);
    // Email/import is not a gateway method any more (it could store raw headers): nothing can be imported, whatever the entry says.
    expectRejected(
      run(req([["Email/import", { accountId: "mbx-a", emails: { i: { blobId: "b", mailboxIds: { m: true }, "header:From": "x" } } }, "c"]])),
      "method_not_allowed",
      0,
    );
    expectRejected(run(req([["Email/import", { accountId: "mbx-a", emails: { i: { blobId: "b", mailboxIds: { m: true } } } }, "c"]])), "method_not_allowed", 0);
    expectRejected(
      run(req([["EmailSubmission/set", { accountId: "mbx-a", create: { s: envelope("alice@alpha.test") }, onSuccessUpdateEmail: { "#s": { "header:From": "x" } } }, "c"]], [CORE, MAIL, SUB])),
      "header_property_forbidden",
      0,
    );
  });

  it("rejects unknown properties and badly typed values", () => {
    for (const bad of [{ size: 1 }, { blobId: "b" }, { id: "x" }, { from: "alice@alpha.test" }, { bodyValues: { t: { value: "x", extra: 1 } } }, { textBody: [{ partId: "t", size: 5 }] }, { mailboxIds: { d1: "yes" } }]) {
      expectRejected(create(draft(bad)), "invalid_arguments", 0);
    }
    expectRejected(run(req([["Email/set", { accountId: "mbx-a", update: { e1: { subject: "x" } } }, "c"]])), "invalid_arguments", 0);
    expect(run(req([["Email/set", { accountId: "mbx-a", update: { e1: { "keywords/$seen": true, "mailboxIds/m2": null, mailboxIds: { m1: true } } } }, "c"]])).ok).toBe(true);
  });

  it("limits body part depth", () => {
    let part: Record<string, unknown> = { partId: "t", type: "text/plain" };
    for (let i = 0; i < 12; i++) part = { type: "multipart/mixed", subParts: [part] };
    expectRejected(create(draft({ textBody: undefined, bodyStructure: part })), "invalid_arguments", 0);
  });

  it("rejects a creation id used twice: in two calls, across methods, and across accounts", () => {
    expectRejected(
      run(req([["Email/set", { accountId: "mbx-a", create: { d: draft() } }, "e1"], ["Email/set", { accountId: "mbx-a", create: { d: draft({ from: [{ email: "x@evil.test" }] }) } }, "e2"]])),
      "duplicate_creation_id",
      1,
    );
    expectRejected(
      run(req([["Mailbox/set", { accountId: "mbx-a", create: { d: { name: "x" } } }, "m"], ["Email/set", { accountId: "mbx-a", create: { d: draft() } }, "e"]])),
      "duplicate_creation_id",
      1,
    );
    expectRejected(
      run(req([["Email/set", { accountId: "mbx-a", create: { d: draft() } }, "e1"], ["Email/set", { accountId: "mbx-b", create: { d: draft() } }, "e2"]])),
      "duplicate_creation_id",
      1,
    );
    expect(run(req([["Email/set", { accountId: "mbx-a", create: { d: draft() } }, "e1"], ["Email/set", { accountId: "mbx-a", create: { e: draft() } }, "e2"]])).ok).toBe(true);
  });
});

describe("gateway: recipients per request", () => {
  const many = (n: number) => ({
    identityId: "i1",
    emailId: "e1",
    envelope: { mailFrom: { email: "alice@alpha.test" }, rcptTo: Array.from({ length: n }, (_, i) => ({ email: `r${i}@x.test` })) },
  });
  const submit = (creates: Record<string, unknown>, account = "mbx-a") => run(req([["EmailSubmission/set", { accountId: account, create: creates }, "s"]], [CORE, SUB]));

  it("allows up to 50 recipients per mailbox and request, over all submissions", () => {
    expect(submit({ a: many(50) }).ok).toBe(true);
    expect(submit({ a: many(25), b: many(25) }).ok).toBe(true);
    expectRejected(submit({ a: many(51) }), "too_many_recipients", 0);
    expectRejected(submit({ a: many(30), b: many(21) }), "too_many_recipients", 0);
  });

  it("counts per mailbox, not per request, across two calls on one mailbox", () => {
    expectRejected(
      run(req([["EmailSubmission/set", { accountId: "mbx-a", create: { a: many(30) } }, "s1"], ["EmailSubmission/set", { accountId: "mbx-a", create: { b: many(30) } }, "s2"]], [CORE, SUB])),
      "too_many_recipients",
      1,
    );
  });
});
