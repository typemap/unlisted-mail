// Password hashing: Argon2id (@noble/hashes, pure JS, runs unchanged in Node, workerd and Workers).
// Output is a PHC string: $argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$<salt b64>$<hash b64> (unpadded standard base64).
import { argon2id } from "@noble/hashes/argon2.js";
import { constantTimeEqual, fromBase64, randomBytes, toBase64 } from "./encoding.js";

export interface PasswordParams {
  /** Memory in KiB. */
  readonly m: number;
  /** Passes. */
  readonly t: number;
  /** Parallelism (lanes). */
  readonly p: number;
}

/**
 * 32 MiB, 3 passes, 1 lane. OWASP Password Storage Cheat Sheet minimum for Argon2id is m=19 MiB, t=2, p=1;
 * this is one configuration step above it (~175 ms in workerd, ~2x the CPU of the minimum).
 */
export const PASSWORD_PARAMS: PasswordParams = { m: 32768, t: 3, p: 1 };
/** Hard floor: hashes are never created below the OWASP minimum, whatever the caller passes. */
export const MIN_PASSWORD_PARAMS: PasswordParams = { m: 19456, t: 2, p: 1 };

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 1024;

const SALT_BYTES = 16;
const HASH_BYTES = 32;
const VERSION = 19;
// Upper bounds applied when PARSING a stored hash, so a corrupted row cannot make us allocate gigabytes.
const MAX_PARSE = { m: 262144, t: 12, p: 4 } as const;

/** NFKC so that visually identical passwords from different input methods verify the same. */
export const normalizePassword = (password: string): string => password.normalize("NFKC");

export class PasswordPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasswordPolicyError";
  }
}

/** Length policy: at least 12 characters. Throws PasswordPolicyError. */
export function assertPasswordPolicy(password: string): void {
  const length = [...normalizePassword(password)].length;
  if (length < MIN_PASSWORD_LENGTH) {
    throw new PasswordPolicyError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (length > MAX_PASSWORD_LENGTH) {
    throw new PasswordPolicyError(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
}

// Argon2 is synchronous, so there is no in-isolate concurrency to cap. The control against a hashing flood is the atomic
// attempt reservation BEFORE hashing (login.ts, per IP and per account), not a concurrency wall.

/** Raw Argon2id on an ALREADY NORMALIZED password. */
function derive(normalized: string, salt: Uint8Array, params: PasswordParams, dkLen = HASH_BYTES): Uint8Array {
  return argon2id(new TextEncoder().encode(normalized), salt, { ...params, dkLen });
}

/**
 * Where the Argon2id work runs (in-process, or offloaded to the gateway where the Worker CPU limit is too low). Implementations receive the NFKC-normalized password; normalization, the
 * parameter floor, PHC parsing of stored hashes and `needsRehash` stay with the callers below, so a remote implementation
 * cannot weaken any policy. Contract: `hash` returns a PHC string with exactly `params`; `verify` gets a well-formed PHC
 * (already parsed and bounded) and answers true/false. Any failure to answer MUST throw (never resolve true/false on error),
 * so an outage can neither accept nor wrongly reject a password silently.
 */
export interface PasswordHasher {
  hash(normalizedPassword: string, params: PasswordParams): Promise<string>;
  verify(normalizedPassword: string, phc: string): Promise<boolean>;
}

/** In-process Argon2id (@noble/hashes). The default; used by tests, local development and the CLI. */
export const localPasswordHasher: PasswordHasher = {
  async hash(normalized, params) {
    const salt = randomBytes(SALT_BYTES);
    return encodePhc(params, salt, derive(normalized, salt, params));
  },
  async verify(normalized, phc) {
    const parsed = parsePhc(phc);
    if (!parsed) return false;
    return constantTimeEqual(derive(normalized, parsed.salt, parsed.params, parsed.hash.length), parsed.hash);
  },
};

const b64 = (bytes: Uint8Array): string => toBase64(bytes).replace(/=+$/, "");

export function encodePhc(params: PasswordParams, salt: Uint8Array, hash: Uint8Array): string {
  return `$argon2id$v=${VERSION}$m=${params.m},t=${params.t},p=${params.p}$${b64(salt)}$${b64(hash)}`;
}

export interface ParsedPhc {
  params: PasswordParams;
  salt: Uint8Array;
  hash: Uint8Array;
}

export function parsePhc(phc: string): ParsedPhc | null {
  const match = /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,3}),p=(\d{1,3})\$([A-Za-z0-9+/]{11,})\$([A-Za-z0-9+/]{22,})$/.exec(phc);
  if (!match) return null;
  const [, m, t, p, saltB64, hashB64] = match;
  const params = { m: Number(m), t: Number(t), p: Number(p) };
  if (params.m < 8 * params.p || params.m > MAX_PARSE.m || params.t < 1 || params.t > MAX_PARSE.t) return null;
  if (params.p < 1 || params.p > MAX_PARSE.p) return null;
  try {
    const salt = fromBase64(saltB64 ?? "");
    const hash = fromBase64(hashB64 ?? "");
    if (salt.length < 8 || hash.length < 16) return null;
    return { params, salt, hash };
  } catch {
    return null;
  }
}

export async function hashPassword(password: string, params: PasswordParams = PASSWORD_PARAMS, hasher: PasswordHasher = localPasswordHasher): Promise<string> {
  if (params.m < MIN_PASSWORD_PARAMS.m || params.t < MIN_PASSWORD_PARAMS.t || params.p < MIN_PASSWORD_PARAMS.p) {
    throw new RangeError("Argon2id parameters are below the OWASP minimum");
  }
  return hasher.hash(normalizePassword(password), params);
}

/** Constant-time comparison of the derived tag. Malformed stored hashes verify as false (and do no hashing, nor any remote call). */
export async function verifyPassword(password: string, phc: string, hasher: PasswordHasher = localPasswordHasher): Promise<boolean> {
  if (!parsePhc(phc)) return false;
  return hasher.verify(normalizePassword(password), phc);
}

/** True when the stored hash should be recomputed (weaker or different parameters, or unparsable). */
export function needsRehash(phc: string, target: PasswordParams = PASSWORD_PARAMS): boolean {
  const parsed = parsePhc(phc);
  if (!parsed) return true;
  return parsed.params.m !== target.m || parsed.params.t !== target.t || parsed.params.p !== target.p;
}

/**
 * Verified for unknown or unusable accounts so the login path does the same amount of work (AU-03).
 * Fixed salt and an all-zero tag: it matches no password, and it always carries the current PASSWORD_PARAMS so the cost is identical.
 */
export const DUMMY_PASSWORD_HASH = encodePhc(PASSWORD_PARAMS, new Uint8Array(16), new Uint8Array(HASH_BYTES));

export async function verifyDummyPassword(password: string, hasher: PasswordHasher = localPasswordHasher): Promise<false> {
  await verifyPassword(password, DUMMY_PASSWORD_HASH, hasher);
  return false;
}
