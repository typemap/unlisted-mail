// Proof of work for public registration. By design there is no captcha provider and no third-party script.
//
// challenge = base64url(payload JSON) "." base64url(HMAC-SHA256(key, payload bytes)); key = HKDF(SESSION_SECRET, "pm:register:pow:v1").
// payload = { n: random nonce, i: truncated HMAC of the client IP, e: expiry (ms since epoch), d: difficulty in bits }.
// Solution: a decimal `counter` such that SHA-256(challenge + ":" + counter) has at least `d` leading zero bits.
// Single use: the verified challenge is claimed once in `rate_limits` (scope `register:pow`) until it expires.
import { sql } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import { constantTimeEqual, fromBase64Url, randomBytes, sha256, toBase64Url, utf8 } from "../encoding.js";
import { hkdfSha256, hmacSha256 } from "../kdf.js";

const { rateLimits } = schema;

export const POW_ALGORITHM = "sha256-leading-zero-bits" as const;
export const POW_TTL_MS = 5 * 60_000;
export const POW_DEFAULT_BITS = 20;
export const POW_MIN_BITS = 16;
export const POW_MAX_BITS = 26;
const MAX_CHALLENGE_LENGTH = 512;
const COUNTER_PATTERN = /^\d{1,15}$/;

/** `REGISTER_POW_BITS`: an integer clamped to 16..26; anything unparsable falls back to 20. */
export function clampPowBits(raw: string | undefined): number {
  const n = Number(raw);
  if (raw === undefined || raw.trim() === "" || !Number.isFinite(n)) return POW_DEFAULT_BITS;
  return Math.min(POW_MAX_BITS, Math.max(POW_MIN_BITS, Math.trunc(n)));
}

/**
 * +1 bit for every 20% of the global daily registration cap already used (so +5 at the cap), never above POW_MAX_BITS.
 * The result is signed into the challenge, so the client cannot lower it.
 */
export function adaptivePowBits(base: number, used: number, cap: number): number {
  if (!(cap > 0) || !(used > 0)) return Math.min(POW_MAX_BITS, base);
  return Math.min(POW_MAX_BITS, base + Math.floor((used * 5) / cap));
}

export function leadingZeroBits(bytes: Uint8Array): number {
  let bits = 0;
  for (const byte of bytes) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

const powKey = (sessionSecret: string): Promise<Uint8Array> => hkdfSha256(utf8(sessionSecret), "pm:register:pow:v1", 32);

async function ipTag(key: Uint8Array, ip: string | null): Promise<string> {
  return toBase64Url((await hmacSha256(key, utf8(`ip:${ip ?? "unknown"}`))).slice(0, 16));
}

export interface IssuedChallenge {
  challenge: string;
  difficulty: number;
  expiresAt: string;
}

export async function issueChallenge(sessionSecret: string, ip: string | null, now: Date, bits: number): Promise<IssuedChallenge> {
  const key = await powKey(sessionSecret);
  const expires = now.getTime() + POW_TTL_MS;
  const payload = utf8(JSON.stringify({ n: toBase64Url(randomBytes(16)), i: await ipTag(key, ip), e: expires, d: bits }));
  const signature = await hmacSha256(key, payload);
  return { challenge: `${toBase64Url(payload)}.${toBase64Url(signature)}`, difficulty: bits, expiresAt: new Date(expires).toISOString() };
}

export type PowVerdict = { ok: true; expiresAt: Date } | { ok: false; reason: "pow_invalid" | "pow_expired" };

/** Pure check (no database): signature, expiry, IP binding, counter format and the leading zero bits. Consuming is a separate step. */
export async function verifyChallenge(sessionSecret: string, ip: string | null, challenge: string, counter: string, now: Date): Promise<PowVerdict> {
  const invalid: PowVerdict = { ok: false, reason: "pow_invalid" };
  if (challenge.length > MAX_CHALLENGE_LENGTH || !COUNTER_PATTERN.test(counter)) return invalid;
  const parts = challenge.split(".");
  if (parts.length !== 2) return invalid;
  let payloadBytes: Uint8Array;
  let signature: Uint8Array;
  try {
    payloadBytes = fromBase64Url(parts[0] ?? "");
    signature = fromBase64Url(parts[1] ?? "");
  } catch {
    return invalid;
  }
  const key = await powKey(sessionSecret);
  if (!constantTimeEqual(await hmacSha256(key, payloadBytes), signature)) return invalid;
  let payload: { i?: unknown; e?: unknown; d?: unknown };
  try {
    payload = JSON.parse(new TextDecoder().decode(payloadBytes)) as typeof payload;
  } catch {
    return invalid;
  }
  if (typeof payload.e !== "number" || typeof payload.d !== "number" || typeof payload.i !== "string") return invalid;
  if (payload.d < POW_MIN_BITS || payload.d > POW_MAX_BITS) return invalid;
  if (payload.i !== (await ipTag(key, ip))) return invalid;
  if (payload.e <= now.getTime()) return { ok: false, reason: "pow_expired" };
  const digest = await sha256(utf8(`${challenge}:${counter}`));
  if (leadingZeroBits(digest) < payload.d) return invalid;
  return { ok: true, expiresAt: new Date(payload.e) };
}

/** Claims a verified challenge exactly once (atomic upsert; a live row means "already used"). */
export async function consumeChallenge(db: Db, challenge: string, expiresAt: Date, now: Date): Promise<boolean> {
  const hash = await sha256(utf8(challenge));
  const rows = await db
    .insert(rateLimits)
    .values({ scope: "register:pow", keyHash: hash, count: 1, windowStart: now, expiresAt })
    .onConflictDoUpdate({
      target: [rateLimits.scope, rateLimits.keyHash],
      set: { count: 1, windowStart: now, expiresAt },
      setWhere: sql`${rateLimits.expiresAt} <= ${now.toISOString()}::timestamptz`,
    })
    .returning({ scope: rateLimits.scope });
  return rows.length > 0;
}

/** Reference solver (tests and tooling). The browser runs the same loop in a Web Worker. */
export async function solveChallenge(challenge: string, bits: number, limit = 50_000_000): Promise<string> {
  for (let counter = 0; counter < limit; counter++) {
    if (leadingZeroBits(await sha256(utf8(`${challenge}:${counter}`))) >= bits) return String(counter);
  }
  throw new Error("no solution within the limit");
}
