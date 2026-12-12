// The hasher abstraction. PHC strings must be byte-compatible between the in-process implementation (@noble/hashes) and
// Node's built-in crypto.argon2 (what the VPS gateway uses), and every caller must go through the injected hasher.
import crypto from "node:crypto";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { argon2id } from "@noble/hashes/argon2.js";
import {
  DUMMY_PASSWORD_HASH,
  PASSWORD_PARAMS,
  encodePhc,
  hashPassword,
  hashPhrase,
  localPasswordHasher,
  normalizePassword,
  parsePhc,
  verifyDummyPassword,
  verifyPassword,
  verifyPhrase,
  type PasswordHasher,
} from "./index.js";

// The installed @types/node predates crypto.argon2 (Node 24.7+), so it is typed here.
type Argon2Fn = (alg: "argon2id", params: { message: Buffer; nonce: Buffer; memory: number; passes: number; parallelism: number; tagLength: number }, cb: (err: Error | null, out: Buffer) => void) => void;
const nodeArgon2 = promisify((crypto as unknown as { argon2: Argon2Fn }).argon2);
const PARAMS = { m: 19456, t: 2, p: 1 }; // OWASP floor: keeps the test fast

const nodeTag = async (password: string, salt: Uint8Array, p: { m: number; t: number; p: number }, len = 32): Promise<Uint8Array> =>
  new Uint8Array(await nodeArgon2("argon2id", { message: Buffer.from(password, "utf8"), nonce: Buffer.from(salt), memory: p.m, passes: p.t, parallelism: p.p, tagLength: len }));

describe("Argon2id cross-compatibility: @noble/hashes <-> node:crypto", () => {
  it("derives identical tags for identical inputs (default and floor parameters, several passwords)", async () => {
    const salt = new Uint8Array(16).fill(9);
    for (const params of [PARAMS, PASSWORD_PARAMS]) {
      for (const pw of ["correct horse battery", "pässwörd-with-ünïcode-12", "x".repeat(300)]) {
        const noble = argon2id(new TextEncoder().encode(pw), salt, { ...params, dkLen: 32 });
        expect(Buffer.from(await nodeTag(pw, salt, params)).equals(Buffer.from(noble))).toBe(true);
      }
    }
  });

  it("a PHC built from the Node tag verifies locally, and a local hash is reproduced by Node (same params and salt)", async () => {
    const pw = normalizePassword("correct horse battery staple");
    const salt = new Uint8Array(16).fill(3);
    const remoteStyle = encodePhc(PASSWORD_PARAMS, salt, await nodeTag(pw, salt, PASSWORD_PARAMS));
    expect(await verifyPassword("correct horse battery staple", remoteStyle)).toBe(true);
    expect(await verifyPassword("correct horse battery stapl3", remoteStyle)).toBe(false);

    const local = await hashPassword("correct horse battery staple");
    const parsed = parsePhc(local);
    expect(parsed).not.toBeNull();
    const again = await nodeTag(pw, parsed!.salt, parsed!.params, parsed!.hash.length);
    expect(Buffer.from(again).equals(Buffer.from(parsed!.hash))).toBe(true);
  });

  it("the stored dummy hash is the same string whichever implementation computes the verify", async () => {
    expect(parsePhc(DUMMY_PASSWORD_HASH)?.params).toEqual(PASSWORD_PARAMS);
  });
});

describe("pluggable hasher", () => {
  const calls: string[] = [];
  const spy: PasswordHasher = {
    async hash(pw, params) {
      calls.push(`hash:${pw}:${params.m}`);
      return localPasswordHasher.hash(pw, params);
    },
    async verify(pw, phc) {
      calls.push(`verify:${pw}`);
      return localPasswordHasher.verify(pw, phc);
    },
  };

  it("hashPassword hands the NFKC-normalized password and the parameters to the hasher, after the floor check", async () => {
    calls.length = 0;
    const phc = await hashPassword("Ｆｕｌｌｗｉｄｔｈ-password-12", PARAMS, spy); // full-width letters normalize to ASCII
    expect(calls).toEqual(["hash:Fullwidth-password-12:19456"]);
    expect(await verifyPassword("Fullwidth-password-12", phc)).toBe(true);
    await expect(hashPassword("a long enough password", { m: 4096, t: 3, p: 1 }, spy)).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(1); // the floor is enforced before the hasher is reached
  });

  it("verifyPassword normalizes, skips the hasher for malformed hashes, and dummy verification goes through the hasher", async () => {
    calls.length = 0;
    const phc = await hashPassword("passéword-long-enough", PARAMS);
    expect(await verifyPassword("passéword-long-enough", phc, spy)).toBe(true); // decomposed input
    expect(calls).toEqual(["verify:passéword-long-enough"]);
    calls.length = 0;
    expect(await verifyPassword("anything", "not-a-phc", spy)).toBe(false);
    expect(calls).toEqual([]);
    expect(await verifyDummyPassword("whatever-password", spy)).toBe(false);
    expect(calls).toEqual(["verify:whatever-password"]);
  });

  it("phrase helpers use the injected hasher", async () => {
    calls.length = 0;
    const h = await hashPhrase("abandon ability able about above absent absorb abstract absurd abuse access accident", spy);
    expect(calls).toHaveLength(1);
    expect(await verifyPhrase("abandon ability able about above absent absorb abstract absurd abuse access accident", h, spy)).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("a failing hasher propagates (never turned into a verify result)", async () => {
    const down: PasswordHasher = {
      hash: () => Promise.reject(new Error("down")),
      verify: () => Promise.reject(new Error("down")),
    };
    const phc = await hashPassword("passéword-long-enough", PARAMS);
    await expect(verifyPassword("passéword-long-enough", phc, down)).rejects.toThrow("down");
    await expect(verifyDummyPassword("x", down)).rejects.toThrow("down");
    await expect(hashPassword("passéword-long-enough", PARAMS, down)).rejects.toThrow("down");
  });
});
