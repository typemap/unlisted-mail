import { describe, expect, it, vi } from "vitest";
import {
  POW_MAX_BITS,
  POW_MIN_BITS,
  POW_TTL_MS,
  USERNAME_PATTERN_SOURCE,
  checkUsername,
  clampPowBits,
  generatePhrase,
  hashPhrase,
  issueChallenge,
  leadingZeroBits,
  newAccountUntil,
  normalizePhrase,
  solveChallenge,
  verifyChallenge,
  verifyPhrase,
} from "../index.js";
import { WORDLIST } from "./wordlist.js";

vi.setConfig({ testTimeout: 60_000 });
const SECRET = "unit-test-session-secret-0123456789abcdef";
const NOW = new Date("2026-12-12T10:00:00Z");

describe("proof of work", () => {
  it("counts leading zero bits", () => {
    expect(leadingZeroBits(new Uint8Array([0xff]))).toBe(0);
    expect(leadingZeroBits(new Uint8Array([0x0f]))).toBe(4);
    expect(leadingZeroBits(new Uint8Array([0, 0x01]))).toBe(15);
    expect(leadingZeroBits(new Uint8Array([0, 0, 0]))).toBe(24);
  });

  it("clamps REGISTER_POW_BITS to 16..26 and defaults to 20", () => {
    expect(clampPowBits(undefined)).toBe(20);
    expect(clampPowBits("abc")).toBe(20);
    expect(clampPowBits("")).toBe(20);
    expect(clampPowBits("4")).toBe(POW_MIN_BITS);
    expect(clampPowBits("40")).toBe(POW_MAX_BITS);
    expect(clampPowBits("22")).toBe(22);
  });

  it("issues a signed challenge that a solution verifies, bound to the IP", async () => {
    const issued = await issueChallenge(SECRET, "203.0.113.7", NOW, POW_MIN_BITS);
    expect(issued.difficulty).toBe(POW_MIN_BITS);
    expect(new Date(issued.expiresAt).getTime()).toBe(NOW.getTime() + POW_TTL_MS);
    expect(issued.challenge).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const counter = await solveChallenge(issued.challenge, issued.difficulty);
    expect(await verifyChallenge(SECRET, "203.0.113.7", issued.challenge, counter, NOW)).toMatchObject({ ok: true });
    expect(await verifyChallenge(SECRET, "198.51.100.1", issued.challenge, counter, NOW)).toEqual({ ok: false, reason: "pow_invalid" });
  });

  it("rejects a wrong counter, a tampered or foreign-signed challenge, and malformed input", async () => {
    const issued = await issueChallenge(SECRET, null, NOW, POW_MIN_BITS);
    const counter = await solveChallenge(issued.challenge, issued.difficulty);
    // Some neighbouring counter must fail the 16-bit check (a hit has probability 2^-16 per try).
    let wrong = Number(counter) + 1;
    while ((await verifyChallenge(SECRET, null, issued.challenge, String(wrong), NOW)).ok) wrong++;
    expect(await verifyChallenge(SECRET, null, issued.challenge, String(wrong), NOW)).toEqual({ ok: false, reason: "pow_invalid" });
    const [payload, sig] = issued.challenge.split(".") as [string, string];
    expect((await verifyChallenge(SECRET, null, `${payload}x.${sig}`, counter, NOW)).ok).toBe(false);
    expect((await verifyChallenge(SECRET, null, `${payload}.${sig.slice(1)}A`, counter, NOW)).ok).toBe(false);
    expect((await verifyChallenge("another-secret-another-secret-123456", null, issued.challenge, counter, NOW)).ok).toBe(false);
    for (const junk of ["", "a", "a.b.c", ".", "x".repeat(600)]) {
      expect(await verifyChallenge(SECRET, null, junk, counter, NOW)).toEqual({ ok: false, reason: "pow_invalid" });
    }
    for (const c of ["", "-1", "1e3", "12 ", "abc", "1".repeat(16)]) {
      expect(await verifyChallenge(SECRET, null, issued.challenge, c, NOW)).toEqual({ ok: false, reason: "pow_invalid" });
    }
  });

  it("reports an expired challenge as pow_expired", async () => {
    const issued = await issueChallenge(SECRET, null, NOW, POW_MIN_BITS);
    const counter = "0"; // expiry is decided before the hash, so no solving is needed
    const later = new Date(NOW.getTime() + POW_TTL_MS + 1);
    expect(await verifyChallenge(SECRET, null, issued.challenge, counter, later)).toEqual({ ok: false, reason: "pow_expired" });
  });
});

describe("username rules", () => {
  it("accepts valid names and lower-cases them", () => {
    for (const ok of ["abc", "alice", "a.b-c_d", "john.doe99", "x1y", "A".repeat(32)]) {
      const r = checkUsername(ok);
      expect(r).toEqual({ ok: true, username: ok.toLowerCase() });
    }
  });

  it("rejects bad shapes", () => {
    const longName = "a".repeat(33);
    for (const bad of ["", "ab", longName, ".abc", "abc.", "-abc", "ab--c", "a..b", "a._b", "ab c", " abc", "abc ", "ab@c", "ünï", "a/b", "a+b"]) {
      expect(checkUsername(bad), bad).toEqual({ ok: false, reason: "invalid" });
    }
  });

  it("refuses reserved names, also with separators and case", () => {
    for (const r of ["admin", "Postmaster", "no-reply", "post.master", "abuse", "root", "hostmaster", "webmaster", "security", "noreply", "support", "info", "mail"]) {
      expect(checkUsername(r), r).toEqual({ ok: false, reason: "reserved" });
    }
  });

  it("publishes the contract pattern", () => {
    expect(USERNAME_PATTERN_SOURCE).toBe("^[a-z0-9](?:[a-z0-9]|[._-](?=[a-z0-9])){1,30}[a-z0-9]$");
  });
});

describe("recovery phrase", () => {
  it("bundles the 2048-word BIP-39 list without duplicates", () => {
    expect(WORDLIST.length).toBe(2048);
    expect(new Set(WORDLIST).size).toBe(2048);
    expect(WORDLIST[0]).toBe("abandon");
    expect(WORDLIST[2047]).toBe("zoo");
  });

  it("generates 12 listed words and varies between calls", () => {
    const a = generatePhrase();
    const b = generatePhrase();
    expect(a).toHaveLength(12);
    expect(a.every((w) => WORDLIST.includes(w))).toBe(true);
    expect(a.join(" ")).not.toBe(b.join(" "));
  });

  it("normalizes case and whitespace, and rejects anything else", () => {
    const words = generatePhrase();
    const canonical = words.join(" ");
    expect(normalizePhrase(words)).toBe(canonical);
    expect(normalizePhrase(`  ${canonical.toUpperCase().replace(/ /g, "\n ")}\t`)).toBe(canonical);
    expect(normalizePhrase(words.slice(0, 11))).toBeNull();
    expect(normalizePhrase([...words, "abandon"])).toBeNull();
    expect(normalizePhrase([...words.slice(0, 11), "notaword"])).toBeNull();
    expect(normalizePhrase("")).toBeNull();
    expect(normalizePhrase("a ".repeat(500))).toBeNull();
  });

  it("verifies against its Argon2id hash only for the same normalized phrase", async () => {
    const words = generatePhrase();
    const hash = await hashPhrase(words.join(" "));
    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPhrase(normalizePhrase(words.join("  ").toUpperCase()) as string, hash)).toBe(true);
    expect(await verifyPhrase(generatePhrase().join(" "), hash)).toBe(false);
  });
});

describe("new-account window", () => {
  it("is registered_at plus N days, and absent for admins", () => {
    expect(newAccountUntil(NOW, 7)?.toISOString()).toBe("2026-12-19T10:00:00.000Z");
    expect(newAccountUntil(null, 7)).toBeNull();
  });
});
