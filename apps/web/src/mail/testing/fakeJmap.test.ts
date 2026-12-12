import { beforeEach, describe, expect, it } from "vitest";
import { FakeJmapServer, MAX_UPLOAD_BYTES } from "./fakeJmap";
import type { FakeAccount } from "./fakeJmap";

/** The double must model the gateway rules the client relies on (docs/API_MAIL.md, "Gateway rules"). */

let server: FakeJmapServer;
let acc: FakeAccount;
let drafts: string;

const emailCreate = (over: Record<string, unknown> = {}) => ({
  mailboxIds: { [drafts]: true },
  keywords: { $draft: true, "$pm-idem-k1": true },
  from: [{ name: null, email: "alex@alpha.test" }],
  to: [{ name: null, email: "marta@northwind.example" }],
  subject: "s",
  bodyValues: { text: { value: "t" } },
  textBody: [{ partId: "text", type: "text/plain" }],
  ...over,
});

const submission = (rcpt = 1, mailFrom = "alex@alpha.test") => ({
  identityId: "i",
  emailId: "#m",
  envelope: {
    mailFrom: { email: mailFrom, parameters: null },
    rcptTo: Array.from({ length: rcpt }, (_, i) => ({ email: `r${i}@x.example`, parameters: null })),
  },
});

async function post(methodCalls: [string, Record<string, unknown>, string][]) {
  const r = await server.handleHttp("POST", "/jmap", { "x-requested-with": "private-mail" }, JSON.stringify({ using: [], methodCalls }));
  return { status: r.status, headers: r.headers, body: JSON.parse(r.body as string) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- test helper over untyped JSON
}

const send = (email = emailCreate(), sub: unknown = submission()) =>
  post([
    ["Email/set", { accountId: acc.id, create: { m: email } }, "e"],
    ["EmailSubmission/set", { accountId: acc.id, create: { s: sub } }, "s"],
  ]);

beforeEach(() => {
  server = new FakeJmapServer();
  acc = server.addAccount("alex@alpha.test", "Alex");
  drafts = server.folder(acc, "drafts").id;
});

describe("fake gateway: submission rules", () => {
  it("a disallowed visible From answers 200 forbiddenFrom, sends nothing and consumes neither key nor budget", async () => {
    const r = await send(emailCreate({ from: [{ name: null, email: "ceo@elsewhere.test" }] }), submission(1, "ceo@elsewhere.test"));
    expect(r.status).toBe(200);
    expect(r.body["methodResponses"][1][0]).toBe("EmailSubmission/set");
    expect(r.body["methodResponses"][1][1].notCreated.s.type).toBe("forbiddenFrom");
    expect(server.sent).toHaveLength(0);
    expect(server.sendBudgetLeft(acc.id)).toBe(server.dailyRecipients);
    const again = await send(emailCreate({ keywords: { $draft: true, "$pm-idem-k1": true } }));
    expect(again.status).toBe(200); // same key is still usable
    expect(again.body["methodResponses"][1][1].created.s).toBeTruthy();
  });

  it("an envelope mailFrom that is not the mailbox is 403 sender_not_allowed (the From being fine)", async () => {
    const r = await send(emailCreate(), submission(1, "ceo@elsewhere.test"));
    expect(r.status).toBe(403);
    expect(r.body["code"]).toBe("sender_not_allowed");
    expect(server.sent).toHaveLength(0);
  });

  it("refuses header and headers properties on Email/set create with 403 header_property_forbidden", async () => {
    for (const bad of [{ "header:x-evil:asText": "1" }, { headers: [] }]) {
      const r = await post([["Email/set", { accountId: acc.id, create: { d: emailCreate(bad) } }, "c"]]);
      expect(r.status).toBe(403);
      expect(r.body["code"]).toBe("header_property_forbidden");
    }
  });

  it("refuses a creation id used twice in one request (400 duplicate_creation_id), but not across requests", async () => {
    const dup = await post([
      ["Email/set", { accountId: acc.id, create: { d: emailCreate() } }, "a"],
      ["Email/set", { accountId: acc.id, create: { d: emailCreate() } }, "b"],
    ]);
    expect(dup.status).toBe(400);
    expect(dup.body["code"]).toBe("duplicate_creation_id");
    const one = await post([["Email/set", { accountId: acc.id, create: { d: emailCreate() } }, "a"]]);
    const two = await post([["Email/set", { accountId: acc.id, create: { d: emailCreate() } }, "a"]]);
    expect([one.status, two.status]).toEqual([200, 200]);
  });

  it("allows 50 recipients per request and refuses 51 with 400 too_many_recipients", async () => {
    const ok = await send(emailCreate(), submission(50));
    expect(ok.status).toBe(200);
    const tooMany = await send(emailCreate({ keywords: { $draft: true, "$pm-idem-k2": true } }), submission(51));
    expect(tooMany.status).toBe(400);
    expect(tooMany.body["code"]).toBe("too_many_recipients");
  });

  it("spends a daily recipient budget and then answers 429 send_budget_exceeded with Retry-After, forwarding nothing", async () => {
    server.dailyRecipients = 3;
    server.budgetRetryAfter = 120;
    expect((await send(emailCreate(), submission(3))).status).toBe(200);
    const r = await send(emailCreate({ keywords: { $draft: true, "$pm-idem-k2": true } }), submission(1));
    expect(r.status).toBe(429);
    expect(r.body["code"]).toBe("send_budget_exceeded");
    expect(r.headers["retry-after"]).toBe("120");
    expect(server.sent).toHaveLength(1);
  });

  it("a submission the mail server refuses gives its recipients back", async () => {
    server.dailyRecipients = 5;
    server.failNextSubmission = "serverFail";
    await send(emailCreate(), submission(2));
    expect(server.sendBudgetLeft(acc.id)).toBe(5);
  });
});

describe("fake gateway: limits", () => {
  it("answers 429 rate_limited with Retry-After for the configured number of /jmap requests", async () => {
    server.rateLimitNext = 1;
    server.rateLimitRetryAfter = 12;
    const r = await post([["Mailbox/get", { accountId: acc.id, ids: null }, "m"]]);
    expect(r.status).toBe(429);
    expect(r.body["code"]).toBe("rate_limited");
    expect(r.headers["retry-after"]).toBe("12");
    expect((await post([["Mailbox/get", { accountId: acc.id, ids: null }, "m"]])).status).toBe(200);
  });

  it("answers 413 for an upload above 25 MiB and accepts exactly 25 MiB", async () => {
    const headers = { "x-requested-with": "private-mail", "content-type": "application/octet-stream" };
    const big = await server.handleHttp("POST", `/jmap/upload/${acc.id}`, headers, new Uint8Array(MAX_UPLOAD_BYTES + 1));
    expect(big.status).toBe(413);
    const max = await server.handleHttp("POST", `/jmap/upload/${acc.id}`, headers, new Uint8Array(MAX_UPLOAD_BYTES));
    expect(max.status).toBe(200);
  });
});
