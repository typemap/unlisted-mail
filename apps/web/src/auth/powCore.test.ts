import { describe, expect, it } from "vitest";
import { webcrypto } from "node:crypto";
import { BATCH, leadingZeroBits, solve } from "./powCore";
import { passwordStrength } from "./passwordStrength";
import { parsePhrase } from "./RecoverScreen";

const digest = (d: Uint8Array) => webcrypto.subtle.digest("SHA-256", d as BufferSource);

describe("proof of work", () => {
  it("counts leading zero bits", () => {
    expect(leadingZeroBits(new Uint8Array([0xff]))).toBe(0);
    expect(leadingZeroBits(new Uint8Array([0x0f]))).toBe(4);
    expect(leadingZeroBits(new Uint8Array([0x00, 0x01]))).toBe(15);
    expect(leadingZeroBits(new Uint8Array([0x00, 0x00]))).toBe(16);
  });

  it("finds the smallest counter, across batch boundaries", async () => {
    const challenge = "test-challenge";
    const difficulty = 12; // ~4096 hashes expected: spans several batches
    const counter = await solve(challenge, difficulty, { digest });
    expect(counter).not.toBeNull();
    const enc = new TextEncoder();
    const bits = async (n: number) =>
      leadingZeroBits(new Uint8Array(await digest(enc.encode(`${challenge}:${n}`))));
    expect(await bits(counter!)).toBeGreaterThanOrEqual(difficulty);
    for (let n = 0; n < counter!; n++) expect(await bits(n)).toBeLessThan(difficulty);
    expect(BATCH).toBe(1024);
  });

  it("stops when cancelled", async () => {
    let calls = 0;
    const r = await solve("x", 40, { digest, isCancelled: () => ++calls > 2 });
    expect(r).toBeNull();
  });
});

describe("password strength", () => {
  it("is too short below the minimum and never trusts length alone", () => {
    expect(passwordStrength("", 12).score).toBe(0);
    expect(passwordStrength("short", 12)).toMatchObject({ score: 1, label: "Too short" });
    expect(passwordStrength("aaaaaaaaaaaaaaaa", 12).score).toBe(2);
    expect(passwordStrength("correct-Horse-battery-9", 12).score).toBe(4);
  });
});

describe("recovery phrase parsing", () => {
  it("accepts spaces, newlines and numbering", () => {
    const text = "1. amber  2) bridge\n3 candle,\n  delta ember\tforest";
    expect(parsePhrase(text)).toEqual(["amber", "bridge", "candle", "delta", "ember", "forest"]);
    expect(parsePhrase("")).toEqual([]);
  });
});
