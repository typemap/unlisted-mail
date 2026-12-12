// Small targeted abuse probes of the registration primitives (pure, no database). `it.fails` documents a known weakness.
import { describe, expect, it, vi } from "vitest";
import { adaptivePowBits, assertPublicPasswordPolicy, checkUsername, isCommonPassword, issueChallenge, normalizePhrase, PasswordPolicyError, sendThrottleFor, solveChallenge, verifyChallenge } from "../index.js";

vi.setConfig({ testTimeout: 60_000 });
const SECRET = "unit-test-session-secret-0123456789abcdef";
const NOW = new Date("2026-12-12T10:00:00Z");

describe("registration abuse: proof of work", () => {
  it("a solved challenge is bound to the issuing IP (cross-IP reuse is refused)", async () => {
    const c = await issueChallenge(SECRET, "203.0.113.5", NOW, 16);
    const counter = await solveChallenge(c.challenge, 16);
    expect((await verifyChallenge(SECRET, "203.0.113.5", c.challenge, counter, NOW)).ok).toBe(true);
    expect((await verifyChallenge(SECRET, "203.0.113.6", c.challenge, counter, NOW)).ok).toBe(false);
  });

  it("the difficulty cannot be lowered by the client (payload is signed)", async () => {
    const c = await issueChallenge(SECRET, "203.0.113.5", NOW, 20);
    const [p, s] = c.challenge.split(".") as [string, string];
    const payload = JSON.parse(Buffer.from(p, "base64url").toString()) as { d: number };
    payload.d = 16;
    const forged = `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${s}`;
    expect((await verifyChallenge(SECRET, "203.0.113.5", forged, "1", NOW)).ok).toBe(false);
  });

  it("expired challenges are refused", async () => {
    const c = await issueChallenge(SECRET, null, NOW, 16);
    const counter = await solveChallenge(c.challenge, 16);
    const later = new Date(NOW.getTime() + 6 * 60_000);
    expect(await verifyChallenge(SECRET, null, c.challenge, counter, later)).toEqual({ ok: false, reason: "pow_expired" });
  });

});

describe("registration abuse: usernames", () => {
  it("case, separators and the Kelvin sign collapse onto the same canonical name", () => {
    expect(checkUsername("Kevin")).toEqual({ ok: true, username: "kevin" });
    expect(checkUsername("Kevin")).toEqual({ ok: true, username: "kevin" }); // same name, so a duplicate is caught by the unique login
    expect(checkUsername("ad.min")).toEqual({ ok: false, reason: "reserved" });
    expect(checkUsername("Post-Master")).toEqual({ ok: false, reason: "reserved" });
    expect(checkUsername("ab\n")).toEqual({ ok: false, reason: "invalid" });
    expect(checkUsername("aıb")).toEqual({ ok: false, reason: "invalid" });
  });

  // Look-alike names of authority are not reserved (phishing from an @unlistd.xyz address).
  it("refuses look-alike authority names such as admin1, support-team, unlistd-support", () => {
    for (const name of ["admin1", "support-team", "unlistd-support", "security-team"]) {
      expect(checkUsername(name).ok).toBe(false);
    }
  });
});

describe("registration abuse: reserved names", () => {
  it("reserves names containing authority words and RFC 2142 names", () => {
    for (const name of ["admin1", "my-admin", "support.desk", "xsecurityx", "abuse-report", "unlistd-help", "official.me", "billing2", "no-reply", "noreply2", "staff-01", "team.unlistd", "info", "marketing", "sales", "noc", "hostmaster", "usenet", "news", "webmaster", "www", "uucp", "ftp", "ssl", "cert"]) {
      expect(checkUsername(name), name).toEqual({ ok: false, reason: "reserved" });
    }
  });
  it("still allows ordinary names", () => {
    for (const name of ["alice", "bob.smith", "kevin-99", "marta_rossi".replace("_", "-")]) expect(checkUsername(name).ok, name).toBe(true);
  });
});

describe("registration abuse: common passwords", () => {
  it("refuses common passwords in any case and normalisation", () => {
    for (const p of ["password1234", "PASSWORD1234", "Password123!", "qwertyuiop123", "aaaaaaaaaaaa", "123456789012", "abababababab", "iloveyou2025", "qwertyuiopas", "1q2w3e4r5t6y", "mypassword123", "Administrator1"]) {
      expect(isCommonPassword(p), p).toBe(true);
    }
  });
  it("accepts ordinary long passwords", () => {
    for (const p of ["correct horse battery", "tr0ub4dor&3-violet-lamp", "Zx9!kLm2#pQw8vTn"]) expect(isCommonPassword(p), p).toBe(false);
    expect(() => assertPublicPasswordPolicy("correct horse battery")).not.toThrow();
  });
  it("maps to PasswordPolicyError (route: 400 weak_password), and still enforces the length", () => {
    expect(() => assertPublicPasswordPolicy("password1234")).toThrow(PasswordPolicyError);
    expect(() => assertPublicPasswordPolicy("short")).toThrow(PasswordPolicyError);
  });
});

describe("registration abuse: adaptive proof of work", () => {
  it("adds one bit per 20% of the global cap and never exceeds 26", () => {
    expect(adaptivePowBits(20, 0, 300)).toBe(20);
    expect(adaptivePowBits(20, 59, 300)).toBe(20);
    expect(adaptivePowBits(20, 60, 300)).toBe(21);
    expect(adaptivePowBits(20, 150, 300)).toBe(22);
    expect(adaptivePowBits(20, 300, 300)).toBe(25);
    expect(adaptivePowBits(24, 300, 300)).toBe(26);
    expect(adaptivePowBits(26, 300, 300)).toBe(26);
  });
  it("the raised difficulty is inside the signed payload", async () => {
    const c = await issueChallenge(SECRET, "203.0.113.5", NOW, adaptivePowBits(16, 120, 300));
    expect(c.difficulty).toBe(18);
    const [p] = c.challenge.split(".") as [string];
    expect((JSON.parse(Buffer.from(p, "base64url").toString()) as { d: number }).d).toBe(18);
  });
});

describe("registration abuse: send throttle decision", () => {
  const now = new Date("2026-12-12T10:00:00Z");
  it("treats a missing row and a user without registration time as a new account", () => {
    expect(sendThrottleFor(null, 7, now)).toEqual({ publicUser: true, newAccount: true });
    expect(sendThrottleFor({ role: "user", registeredAt: null }, 7, now)).toEqual({ publicUser: true, newAccount: true });
  });
  it("admins are never throttled; users leave the new-account window after the configured days but stay public users", () => {
    expect(sendThrottleFor({ role: "admin", registeredAt: null }, 7, now)).toEqual({ publicUser: false, newAccount: false });
    expect(sendThrottleFor({ role: "user", registeredAt: new Date("2026-12-10T10:00:00Z") }, 7, now)).toEqual({ publicUser: true, newAccount: true });
    expect(sendThrottleFor({ role: "user", registeredAt: new Date("2026-12-01T10:00:00Z") }, 7, now)).toEqual({ publicUser: true, newAccount: false });
  });
});

describe("registration abuse: phrase", () => {
  it("rejects malformed phrases before any hashing", () => {
    expect(normalizePhrase("abandon ".repeat(11))).toBeNull();
    expect(normalizePhrase("a ".repeat(200))).toBeNull();
  });
});
