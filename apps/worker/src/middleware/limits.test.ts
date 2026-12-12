import { describe, expect, it } from "vitest";
import { acquireSlot } from "./limits.js";

describe("per-session concurrency slots", () => {
  it("hands out at most `max` slots per kind and session, and frees them (once) on release", () => {
    const a = [acquireSlot("stream", "s1", 2), acquireSlot("stream", "s1", 2)];
    expect(a.every((r) => r !== null)).toBe(true);
    expect(acquireSlot("stream", "s1", 2)).toBeNull();
    expect(acquireSlot("stream", "s2", 2)).not.toBeNull(); // another session is unaffected
    expect(acquireSlot("upload", "s1", 2)).not.toBeNull(); // another kind is unaffected
    a[0]?.();
    a[0]?.(); // double release must not free a second slot
    expect(acquireSlot("stream", "s1", 2)).not.toBeNull();
    expect(acquireSlot("stream", "s1", 2)).toBeNull();
  });
});
