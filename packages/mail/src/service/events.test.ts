import { describe, expect, it } from "vitest";
import { createEventRelay, parseSse } from "./events.js";
import { findIdempotencyKeyword } from "./send-guard.js";

const stream = (chunks: string[]): ReadableStream<Uint8Array> => {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
};

async function collect<T>(it: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("parseSse", () => {
  it("parses events split across chunks, ignores comments and joins multi-line data", async () => {
    const events = await collect(parseSse(stream([": hi\n\nevent: state\ndata: {\"a\"", ":1}\n\nevent: x\ndata: l1\ndata: l2\r\n\r\n", "data: no-blank-line-yet"])));
    expect(events).toEqual([
      { event: "state", data: '{"a":1}' },
      { event: "x", data: "l1\nl2" },
    ]);
  });
});

describe("createEventRelay", () => {
  async function drain(s: ReadableStream<Uint8Array>, ms: number): Promise<string> {
    const reader = s.getReader();
    const dec = new TextDecoder();
    let text = "";
    const deadline = Date.now() + ms;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const r = await Promise.race([reader.read(), new Promise<null>((res) => setTimeout(() => res(null), left))]);
      if (r === null) break;
      if (r.done) {
        text += "[END]";
        break;
      }
      text += dec.decode(r.value);
    }
    await reader.cancel().catch(() => undefined);
    return text;
  }

  it("re-keys state changes to mailbox ids, drops other accounts' data and pings", async () => {
    const upstream = `event: state\ndata: ${JSON.stringify({ "@type": "StateChange", changed: { sa: { Email: "s2" }, other: { Email: "leak" } } })}\n\n`;
    const relay = createEventRelay({
      heartbeatMs: 50,
      stillValid: () => Promise.resolve(true),
      sources: [{ mailboxId: "mbx-1", stalwartAccountId: "sa", open: () => Promise.resolve(new Response(stream([upstream]), { status: 200 })) }],
      reconnectMs: 5_000,
    });
    const text = await drain(relay, 300);
    expect(text).toContain('event: state\ndata: {"@type":"StateChange","changed":{"mbx-1":{"Email":"s2"}}}');
    expect(text).not.toContain("leak");
    expect(text).not.toContain('"sa"');
    expect(text).toContain(": ping");
  });

  it("closes when the session is no longer valid, and fails closed when the check throws", async () => {
    for (const stillValid of [() => Promise.resolve(false), () => Promise.reject(new Error("db down"))]) {
      const relay = createEventRelay({ heartbeatMs: 30, stillValid, sources: [] });
      const text = await drain(relay, 500);
      expect(text).toContain("event: closed");
      expect(text.endsWith("[END]")).toBe(true);
    }
  });

  it("stops retrying a source whose key was revoked (401)", async () => {
    let opens = 0;
    const relay = createEventRelay({
      heartbeatMs: 1000,
      stillValid: () => Promise.resolve(true),
      reconnectMs: 10,
      sources: [{ mailboxId: "m", stalwartAccountId: "s", open: () => (opens++, Promise.resolve(new Response(null, { status: 401 }))) }],
    });
    const text = await drain(relay, 200);
    expect(opens).toBe(1);
    expect(text).toContain("event: unavailable");
  });
});

describe("findIdempotencyKeyword", () => {
  it("accepts exactly one well-formed $pm-idem keyword", () => {
    const k = "$pm-idem-123e4567-e89b-12d3-a456-426614174000";
    expect(findIdempotencyKeyword({ $draft: true, [k]: true })).toBe(k);
    expect(findIdempotencyKeyword({ $draft: true })).toBeNull();
    expect(findIdempotencyKeyword({ [k]: false })).toBeNull();
    expect(findIdempotencyKeyword({ [k]: true, "$pm-idem-aaaaaaaa-e89b-12d3-a456-426614174000": true })).toBeNull();
    expect(findIdempotencyKeyword({ "$pm-idem-nope": true })).toBeNull();
    expect(findIdempotencyKeyword(null)).toBeNull();
  });
});
