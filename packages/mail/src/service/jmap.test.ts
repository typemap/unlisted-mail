import { describe, expect, it } from "vitest";
import { createTransport } from "../http.js";
import type { MailContext } from "./context.js";
import type { GatewayMailbox } from "./mailboxes.js";
import { filterIdentities, readStored, resolvePointer, sanitizeJmapResponse, storedDenial } from "./jmap.js";

describe("Stalwart error texts are never passed on", () => {
  it("replaces the description of a method error with a fixed text per type", () => {
    const [name, args] = sanitizeJmapResponse(["error", { type: "invalidArguments", description: "Blob 1234abcd-SECRET not found in account 7", arguments: ["x"] }, "c1"]);
    expect(name).toBe("error");
    expect(args).toEqual({ type: "invalidArguments", description: "The arguments of this call are not valid." });
  });

  it("maps an unknown error type to serverFail", () => {
    const [, args] = sanitizeJmapResponse(["error", { type: "x:internal/StackTrace", description: "at db.rs:44 password=hunter2" }, "c1"]);
    expect(args["type"]).toBe("serverFail");
    expect(JSON.stringify(args)).not.toContain("hunter2");
  });

  it("rewrites SetError descriptions in notCreated / notUpdated / notDestroyed and keeps type and properties", () => {
    const [, args] = sanitizeJmapResponse([
      "Email/set",
      {
        accountId: "a",
        created: { ok: { id: "e1" } },
        notCreated: { d: { type: "invalidProperties", properties: ["from", 5, "to"], description: "internal path /var/lib/stalwart/x" } },
        notUpdated: { e2: { type: "weird", description: "leak" } },
        notDestroyed: { e3: { type: "notFound" } },
      },
      "c1",
    ]);
    expect(args["created"]).toEqual({ ok: { id: "e1" } });
    expect(args["notCreated"]).toEqual({ d: { type: "invalidProperties", properties: ["from", "to"], description: "Some properties are not valid." } });
    expect(args["notUpdated"]).toEqual({ e2: { type: "serverFail", description: "The mail server could not complete this call." } });
    expect(args["notDestroyed"]).toEqual({ e3: { type: "notFound", description: "The item was not found." } });
    expect(JSON.stringify(args)).not.toMatch(/stalwart|leak/);
  });

  it("leaves successful responses alone", () => {
    const input: [string, Record<string, unknown>, string] = ["Email/get", { list: [{ id: "e1", subject: "x" }], notFound: [] }, "c1"];
    expect(sanitizeJmapResponse(input)).toEqual(input);
  });
});

describe("Identity/get only lists allowed senders", () => {
  it("drops identities that are not in the allowed set (a pending alias)", () => {
    const allowed = new Set(["a@x.test", "alias@x.test"]);
    const [, args] = filterIdentities(["Identity/get", { list: [{ id: "1", email: "A@x.test" }, { id: "2", email: "pending@x.test" }, { id: "3" }], notFound: [] }, "i"], allowed);
    expect(args["list"]).toEqual([{ id: "1", email: "A@x.test" }]);
  });
  it("does not touch other methods", () => {
    const r: [string, Record<string, unknown>, string] = ["Mailbox/get", { list: [{ email: "z@x.test" }] }, "m"];
    expect(filterIdentities(r, new Set())).toBe(r);
  });
});

describe("result reference paths (RFC 8620 section 3.7)", () => {
  const created = { created: { m: { id: "e9" } }, list: [{ id: "a", mailboxIds: { m1: true } }, { id: "b" }], ids: ["x", "y"] };
  it("resolves plain, escaped and wildcard paths", () => {
    expect(resolvePointer(created, "/created/m/id")).toBe("e9");
    expect(resolvePointer(created, "/ids")).toEqual(["x", "y"]);
    expect(resolvePointer(created, "/list/*/id")).toEqual(["a", "b"]);
    expect(resolvePointer({ "a/b": { "c~d": 1 } }, "/a~1b/c~0d")).toBe(1);
  });
  it("is undefined for missing paths and prototype keys", () => {
    expect(resolvePointer(created, "/nope")).toBeUndefined();
    expect(resolvePointer(created, "/list/*/mailboxIds")).toBeUndefined(); // one element lacks it
    expect(resolvePointer(created, "/__proto__")).toBeUndefined();
    expect(resolvePointer(created, "/ids/9")).toBeUndefined();
    expect(resolvePointer(created, "ids")).toBeUndefined();
  });
});

describe("readStored scans the raw header block of the stored message", () => {
  const box = { id: "mbx", stalwartAccountId: "acc1", fromAddresses: ["me@alpha.test"] } as unknown as GatewayMailbox;
  const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  /** A fake Stalwart: Email/get answers with the parsed view, the download answers with `raw` (or an HTTP status). */
  function fixture(raw: string | number, parsed: { from?: unknown; sender?: unknown } = {}) {
    const fetched: string[] = [];
    const doFetch = async (input: string): Promise<Response> => {
      fetched.push(input);
      if (input.includes("/jmap/download/")) return typeof raw === "number" ? new Response("nope", { status: raw }) : new Response(new TextEncoder().encode(raw), { status: 200 });
      return json({
        methodResponses: [
          [
            "Email/get",
            {
              list: [
                {
                  id: "e1",
                  blobId: "blob-1",
                  keywords: { "$pm-idem-11111111-1111-1111-1111-111111111111": true },
                  "header:From:asAddresses:all": parsed.from ?? [[{ email: "me@alpha.test" }]],
                  "header:Sender:asAddresses:all": parsed.sender ?? null,
                },
              ],
            },
            "v",
          ],
        ],
      });
    };
    const ctx = { stalwartUrl: "https://stalwart.invalid", fetch: doFetch } as unknown as MailContext;
    return { ctx, transport: createTransport({ baseUrl: "https://stalwart.invalid", fetch: doFetch }), fetched };
  }
  const run = async (raw: string | number, parsed?: { from?: unknown; sender?: unknown }) => {
    const f = fixture(raw, parsed);
    return storedDenial(await readStored(f.ctx, f.transport, "key", box, "e1"));
  };

  it("lets a clean message through and downloads the blob of the owner account", async () => {
    const f = fixture("From: <me@alpha.test>\r\nTo: <b@x.test>\r\nSubject: hi\r\n there\r\n\r\nbody\r\n");
    const stored = await readStored(f.ctx, f.transport, "key", box, "e1");
    expect(storedDenial(stored)).toBeNull();
    expect(f.fetched.some((u) => u.includes("/jmap/download/acc1/blob-1/"))).toBe(true);
  });

  it("refuses a second From that the server parser does not see (bare CR) with forbiddenFrom", async () => {
    expect(await run("From: <me@alpha.test>\r\nMessage-ID: <x@y>\rFrom: <ceo@evil.example>\r\n\r\nbody")).toBe("forbiddenFrom");
  });

  it("refuses duplicate From lines in any spelling, no From, and two Sender lines", async () => {
    for (const raw of ["From: <me@alpha.test>\r\nFROM : <me@alpha.test>\r\n\r\n", "Subject: x\r\n\r\n", "From: <me@alpha.test>\r\nSender: <me@alpha.test>\r\nSender: <me@alpha.test>\r\n\r\n"]) {
      expect(await run(raw), JSON.stringify(raw)).toBe("forbiddenFrom");
    }
  });

  it("refuses a malformed header block (bare CR, bare LF, NUL) with invalidProperties", async () => {
    for (const raw of ["From: <me@alpha.test>\r\nSubject: a\rb\r\n\r\nx", "From: <me@alpha.test>\nTo: <b@x.test>\r\n\r\nx", "From: <me@alpha.test>\r\nSubject: a\0b\r\n\r\nx"]) {
      expect(await run(raw), JSON.stringify(raw)).toBe("invalidProperties");
    }
  });

  it("still applies the parsed-address check", async () => {
    expect(await run("From: <ceo@evil.example>\r\n\r\n", { from: [[{ email: "ceo@evil.example" }]] })).toBe("forbiddenFrom");
    expect(await run("From: <me@alpha.test>\r\nSender: <ceo@evil.example>\r\n\r\n", { sender: [[{ email: "ceo@evil.example" }]] })).toBe("forbiddenFrom");
  });

  it("fails closed when the blob cannot be downloaded", async () => {
    expect(await run(404)).toBe("serverFail");
    expect(await run(500)).toBe("serverFail");
  });
});
