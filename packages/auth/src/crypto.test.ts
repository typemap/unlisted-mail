import { createCipheriv, createHash, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DUMMY_PASSWORD_HASH,
  MIN_PASSWORD_PARAMS,
  PASSWORD_PARAMS,
  PasswordPolicyError,
  assertPasswordPolicy,
  base32Decode,
  base32Encode,
  constantTimeEqual,
  createKeyring,
  fromBase64Url,
  generateRecoveryCode,
  generateRecoveryCodes,
  generateSessionToken,
  hashPassword,
  hashRecoveryCode,
  hashSessionToken,
  hotp,
  needsRehash,
  normalizeRecoveryCode,
  otpauthUri,
  parsePhc,
  toBase64,
  toHex,
  totpCode,
  unwrapSecret,
  verifyDummyPassword,
  verifyPassword,
  verifyTotp,
  wrapSecret,
  wrapSecretWithNonce,
  WrapError,
  type WrapContext,
} from "./index.js";

describe("password hashing (Argon2id)", () => {
  it("produces a PHC string with the configured parameters and verifies", async () => {
    const phc = await hashPassword("correct horse battery");
    expect(phc).toMatch(/^\$argon2id\$v=19\$m=32768,t=3,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(await verifyPassword("correct horse battery", phc)).toBe(true);
    expect(await verifyPassword("correct horse batterz", phc)).toBe(false);
    expect(await hashPassword("correct horse battery")).not.toBe(phc); // random salt
  });

  it("passes the RFC 9106 section 5.3 Argon2id test vector", async () => {
    const { argon2id } = await import("@noble/hashes/argon2.js");
    const tag = argon2id(new Uint8Array(32).fill(1), new Uint8Array(16).fill(2), {
      m: 32,
      t: 3,
      p: 4,
      dkLen: 32,
      key: new Uint8Array(8).fill(3),
      personalization: new Uint8Array(12).fill(4),
    });
    expect(toHex(tag)).toBe("0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659");
  });

  it("agrees with an independent Argon2id implementation (argon2id wasm, benchmarked in workerd) at OWASP minimum params", async () => {
    // Tag prefix 121,159,18,185 was produced by the wasm `argon2id` package for the same inputs.
    const { argon2id } = await import("@noble/hashes/argon2.js");
    const tag = argon2id(new TextEncoder().encode("correct horse battery staple"), new Uint8Array(16).fill(7), { m: 19456, t: 2, p: 1, dkLen: 32 });
    expect(Array.from(tag.slice(0, 4))).toEqual([121, 159, 18, 185]);
    const stored = `$argon2id$v=19$m=19456,t=2,p=1$${toBase64(new Uint8Array(16).fill(7)).replace(/=+$/, "")}$${toBase64(tag).replace(/=+$/, "")}`;
    expect(await verifyPassword("correct horse battery staple", stored)).toBe(true);
    expect(needsRehash(stored)).toBe(true); // below the target parameters
  });

  it("refuses to hash below the OWASP minimum", async () => {
    await expect(hashPassword("a long enough password", { m: 4096, t: 3, p: 1 })).rejects.toThrow(RangeError);
    await expect(hashPassword("a long enough password", { ...MIN_PASSWORD_PARAMS, t: 1 })).rejects.toThrow(RangeError);
  });

  it("normalizes Unicode (NFKC) so equivalent inputs verify", async () => {
    const phc = await hashPassword("passéword-long-enough"); // e acute, precomposed
    expect(await verifyPassword("passéword-long-enough", phc)).toBe(true); // decomposed
  });

  it("rejects malformed and out-of-range stored hashes without throwing", async () => {
    for (const bad of ["", "plain", "$argon2id$v=19$m=999999999,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "$argon2i$v=19$m=32768,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]) {
      expect(await verifyPassword("whatever-password", bad)).toBe(false);
      expect(needsRehash(bad)).toBe(true);
    }
  });

  it("needsRehash flags changed parameters and not current ones", async () => {
    const phc = await hashPassword("a long enough password");
    expect(needsRehash(phc)).toBe(false);
    expect(needsRehash(phc, { m: 65536, t: 3, p: 1 })).toBe(true);
    expect(needsRehash(phc, { m: 32768, t: 4, p: 1 })).toBe(true);
  });

  it("dummy hash carries the current parameters (equal work for unknown users) and never matches", async () => {
    expect(parsePhc(DUMMY_PASSWORD_HASH)?.params).toEqual(PASSWORD_PARAMS);
    expect(needsRehash(DUMMY_PASSWORD_HASH)).toBe(false);
    expect(await verifyDummyPassword("anything at all")).toBe(false);
  });

  it("enforces the 12 character policy", () => {
    expect(() => assertPasswordPolicy("short")).toThrow(PasswordPolicyError);
    expect(() => assertPasswordPolicy("elevenchars")).toThrow(PasswordPolicyError);
    expect(() => assertPasswordPolicy("twelve chars")).not.toThrow();
    expect(() => assertPasswordPolicy("x".repeat(1025))).toThrow(PasswordPolicyError);
  });
});

describe("session tokens", () => {
  it("are 256-bit base64url and hash to 32 bytes", async () => {
    const token = generateSessionToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fromBase64Url(token)).toHaveLength(32);
    const hash = await hashSessionToken(token);
    expect(hash).toHaveLength(32);
    expect(toHex(hash!)).toBe(createHash("sha256").update(fromBase64Url(token)).digest("hex"));
    expect(generateSessionToken()).not.toBe(token);
  });
  it("rejects malformed tokens without hashing", async () => {
    for (const bad of ["", "short", "x".repeat(44), `${"a".repeat(42)}!`]) expect(await hashSessionToken(bad)).toBeNull();
  });
  it("constantTimeEqual", () => {
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false);
  });
});

describe("secret wrapping (F-08)", () => {
  const rootB64 = toBase64(Uint8Array.from({ length: 32 }, (_, i) => i));
  const ctx: WrapContext = { table: "credentials", rowId: "00000000-0000-4000-8000-000000000001", purpose: "totp" };
  const plaintext = new TextEncoder().encode("12345678901234567890");
  const nonce = Uint8Array.from({ length: 12 }, (_, i) => i + 100);

  it("matches a fixed test vector and an independent node:crypto implementation (HKDF subkey + AES-256-GCM + AAD)", async () => {
    const keyring = await createKeyring(rootB64);
    const wrapped = await wrapSecretWithNonce(keyring, ctx, plaintext, nonce);
    const expected = "457fb9f2bb11a1bd9ca890395109a2a2a80b3451f671dde383c57aa26c462499a3363a2d";
    expect(toHex(wrapped.ciphertext)).toBe(expected);

    const sub = Buffer.from(hkdfSync("sha256", Buffer.from(rootB64, "base64"), "pm:wrap:v1", "pm:wrap:subkey:totp", 32));
    const c = createCipheriv("aes-256-gcm", sub, nonce);
    c.setAAD(Buffer.from(`pm:wrap:v1|${ctx.table}|${ctx.rowId}|${ctx.purpose}`));
    const ref = Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
    expect(toHex(wrapped.ciphertext)).toBe(ref.toString("hex"));

    expect(wrapped.keyId).toMatch(/^[0-9a-f]{12}$/);
    expect(await unwrapSecret(keyring, ctx, wrapped)).toEqual(plaintext);
  });

  it("uses a fresh random nonce each time", async () => {
    const keyring = await createKeyring(rootB64);
    const a = await wrapSecret(keyring, ctx, plaintext);
    const b = await wrapSecret(keyring, ctx, plaintext);
    expect(toHex(a.nonce)).not.toBe(toHex(b.nonce));
    expect(toHex(a.ciphertext)).not.toBe(toHex(b.ciphertext));
  });

  it("detects tampering with ciphertext, nonce, and the AAD fields (row, table, purpose)", async () => {
    const keyring = await createKeyring(rootB64);
    const w = await wrapSecret(keyring, ctx, plaintext);
    const flip = (bytes: Uint8Array) => Uint8Array.from(bytes, (b, i) => (i === 0 ? b ^ 1 : b));
    await expect(unwrapSecret(keyring, ctx, { ...w, ciphertext: flip(w.ciphertext) })).rejects.toThrow(WrapError);
    await expect(unwrapSecret(keyring, ctx, { ...w, nonce: flip(w.nonce) })).rejects.toThrow(WrapError);
    await expect(unwrapSecret(keyring, { ...ctx, rowId: "00000000-0000-4000-8000-000000000002" }, w)).rejects.toThrow(WrapError);
    await expect(unwrapSecret(keyring, { ...ctx, table: "other" }, w)).rejects.toThrow(WrapError);
    await expect(unwrapSecret(keyring, { ...ctx, purpose: "mailbox_jmap" }, w)).rejects.toThrow(WrapError);
    await expect(unwrapSecret(keyring, ctx, { ...w, keyId: "ffffffffffff" })).rejects.toThrow(WrapError);
  });

  it("separates purposes by subkey, and supports rotation through the keyring", async () => {
    const oldRing = await createKeyring(rootB64);
    const w = await wrapSecret(oldRing, ctx, plaintext);
    const newKey = toBase64(Uint8Array.from({ length: 32 }, (_, i) => 255 - i));
    const rotated = await createKeyring(newKey, [rootB64]);
    expect(rotated.currentId).not.toBe(oldRing.currentId);
    expect(await unwrapSecret(rotated, ctx, w)).toEqual(plaintext); // old data still readable
    const fresh = await wrapSecret(rotated, ctx, plaintext);
    expect(fresh.keyId).toBe(rotated.currentId);
    await expect(unwrapSecret(oldRing, ctx, fresh)).rejects.toThrow(WrapError); // old ring lacks the new key
  });

  it("rejects malformed root keys", async () => {
    await expect(createKeyring("not base64!!")).rejects.toThrow(WrapError);
    await expect(createKeyring(toBase64(new Uint8Array(16)))).rejects.toThrow(WrapError);
  });
});

describe("TOTP (RFC 6238)", () => {
  // RFC 6238 Appendix B, SHA-1, secret "12345678901234567890", 8-digit codes.
  const secret = new TextEncoder().encode("12345678901234567890");
  const vectors: [number, string][] = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  for (const [t, code] of vectors) {
    it(`RFC vector T=${t}`, async () => {
      expect(await totpCode(secret, t * 1000, 8)).toBe(code);
      expect(await totpCode(secret, t * 1000, 6)).toBe(code.slice(-6));
    });
  }

  it("RFC 4226 HOTP vectors", async () => {
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    for (const [i, code] of expected.entries()) expect(await hotp(secret, i)).toBe(code);
  });

  it("verifies within +/-1 step and returns the matched step, rejects outside", async () => {
    const t = 1_700_000_000_000;
    const code = await totpCode(secret, t);
    const step = Math.floor(t / 30000);
    expect(await verifyTotp(secret, code, t)).toBe(step);
    expect(await verifyTotp(secret, code, t + 30_000)).toBe(step); // one step late
    expect(await verifyTotp(secret, code, t - 30_000)).toBe(step); // one step early
    expect(await verifyTotp(secret, code, t + 90_000)).toBeNull();
    expect(await verifyTotp(secret, code, t - 90_000)).toBeNull();
  });

  it("rejects malformed codes", async () => {
    for (const bad of ["", "12345", "1234567", "12345a", " 123456", "٠٠٠٠٠٠"]) expect(await verifyTotp(secret, bad, 59_000)).toBeNull();
  });

  it("base32 round trip and otpauth URI", () => {
    expect(base32Encode(new TextEncoder().encode("foobar"))).toBe("MZXW6YTBOI");
    expect(new TextDecoder().decode(base32Decode("MZXW6YTBOI"))).toBe("foobar");
    const uri = otpauthUri({ issuer: "Private Mail", account: "admin@alpha.test", secret });
    const u = new URL(uri);
    expect(u.protocol).toBe("otpauth:");
    expect(u.host).toBe("totp");
    expect(decodeURIComponent(u.pathname)).toBe("/Private Mail:admin@alpha.test");
    expect(u.searchParams.get("secret")).toBe(base32Encode(secret));
    expect(u.searchParams.get("digits")).toBe("6");
    expect(u.searchParams.get("period")).toBe("30");
    expect(u.searchParams.get("algorithm")).toBe("SHA1");
  });
});

describe("recovery codes", () => {
  it("generates 10 distinct codes with 80 bits of alphabet entropy", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
  });
  it("normalizes input and hashes per user", async () => {
    const code = generateRecoveryCode();
    const messy = ` ${code.toLowerCase().replace(/-/g, " ")} `;
    expect(normalizeRecoveryCode(messy)).toBe(code.replace(/-/g, ""));
    const a = await hashRecoveryCode("user-a", code);
    expect(a).toBe(await hashRecoveryCode("user-a", messy));
    expect(a).not.toBe(await hashRecoveryCode("user-b", code));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashRecoveryCode("user-a", "short")).toBeNull();
    expect(await hashRecoveryCode("user-a", "IIII-OOOO-0000-1111")).toBeNull();
  });
});
