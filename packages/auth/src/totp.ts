// TOTP (RFC 6238) over HMAC-SHA1 (RFC 4226 dynamic truncation). SHA-1 is what authenticator apps universally support;
// HMAC-SHA1 is not affected by SHA-1 collision attacks.
import { randomBytes } from "./encoding.js";

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_SECRET_BYTES = 20; // 160 bits, the RFC 4226 recommendation
export const TOTP_WINDOW = 1; // accept one step either side for clock drift

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Uint8Array {
  const clean = text.replace(/=+$/, "").toUpperCase();
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new TypeError("Invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export const generateTotpSecret = (): Uint8Array<ArrayBuffer> => randomBytes(TOTP_SECRET_BYTES);

/** The RFC 4226 HOTP value for a counter. */
export async function hotp(secret: Uint8Array, counter: number, digits = TOTP_DIGITS): Promise<string> {
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setBigUint64(0, BigInt(counter));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const bin =
    (((mac[offset] ?? 0) & 0x7f) << 24) |
    (((mac[offset + 1] ?? 0) & 0xff) << 16) |
    (((mac[offset + 2] ?? 0) & 0xff) << 8) |
    ((mac[offset + 3] ?? 0) & 0xff);
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export const totpStep = (timeMs: number, period = TOTP_PERIOD_SECONDS): number => Math.floor(timeMs / 1000 / period);

export function totpCode(secret: Uint8Array, timeMs: number, digits = TOTP_DIGITS, period = TOTP_PERIOD_SECONDS): Promise<string> {
  return hotp(secret, totpStep(timeMs, period), digits);
}

function sameDigits(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Returns the matching time step, or null. All window steps are always evaluated (no early exit), so the work does
 * not depend on which step matched. The caller enforces single use by storing the step (replay protection).
 */
export async function verifyTotp(secret: Uint8Array, code: string, timeMs: number, window = TOTP_WINDOW): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const current = totpStep(timeMs);
  let matched: number | null = null;
  for (let delta = -window; delta <= window; delta++) {
    const step = current + delta;
    if (step < 0) continue;
    if (sameDigits(await hotp(secret, step), code) && (matched === null || step > matched)) matched = step;
  }
  return matched;
}

export function otpauthUri(params: { issuer: string; account: string; secret: Uint8Array }): string {
  const label = `${encodeURIComponent(params.issuer)}:${encodeURIComponent(params.account)}`;
  const query = new URLSearchParams({
    secret: base32Encode(params.secret),
    issuer: params.issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}
