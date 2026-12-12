// Recovery codes (AU-05): 10 codes of 16 symbols from a 32-symbol alphabet = 80 bits of entropy each.
// Stored as a SHA-256 digest. A fast hash is appropriate here and a slow KDF would add nothing: the secret is a
// uniformly random 80-bit value, so offline guessing needs ~2^80 hashes whatever the hash speed, unlike a human
// password. The digest is bound to the user id so equal codes never produce equal rows across users.
import { randomBytes, sha256, toHex, utf8 } from "./encoding.js";

export const RECOVERY_CODE_COUNT = 10;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, no I or O, no 0/1
const CODE_SYMBOLS = 16;

export function generateRecoveryCode(): string {
  const bytes = randomBytes(CODE_SYMBOLS);
  let raw = "";
  for (const b of bytes) raw += ALPHABET[b & 31]; // 256 % 32 == 0, so uniform
  return raw.replace(/(.{4})(?=.)/g, "$1-");
}

export const generateRecoveryCodes = (count = RECOVERY_CODE_COUNT): string[] =>
  Array.from({ length: count }, generateRecoveryCode);

/** Upper-cases and strips separators and spaces. Returns null when the shape is wrong. */
export function normalizeRecoveryCode(input: string): string | null {
  const clean = input.toUpperCase().replace(/[\s-]/g, "");
  if (clean.length !== CODE_SYMBOLS) return null;
  for (const ch of clean) if (!ALPHABET.includes(ch)) return null;
  return clean;
}

export async function hashRecoveryCode(userId: string, code: string): Promise<string | null> {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) return null;
  return toHex(await sha256(utf8(`pm:recovery:v1:${userId}:${normalized}`)));
}
