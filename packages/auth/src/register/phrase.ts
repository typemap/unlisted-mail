// Recovery phrase: 12 words from the bundled BIP-39 English list (2048 words, 132 bits), chosen with the crypto RNG.
// Only an Argon2id hash of the normalized phrase is stored.
import { hashPassword, verifyPassword, PASSWORD_PARAMS, type PasswordHasher } from "../password.js";
import { randomBytes } from "../encoding.js";
import { WORDLIST } from "./wordlist.js";

export const PHRASE_WORDS = 12;
const WORD_SET: ReadonlySet<string> = new Set(WORDLIST);

/** 2048 is a power of two, so masking 16 random bits to 11 is unbiased. */
export function generatePhrase(): string[] {
  const bytes = randomBytes(PHRASE_WORDS * 2);
  const words: string[] = [];
  for (let i = 0; i < PHRASE_WORDS; i++) {
    const index = ((bytes[2 * i] as number) << 8 | (bytes[2 * i + 1] as number)) & 0x7ff;
    words.push(WORDLIST[index] as string);
  }
  return words;
}

/** Trim, lower-case, collapse whitespace; null unless exactly 12 words, each from the list. */
export function normalizePhrase(input: string | readonly string[]): string | null {
  const text = typeof input === "string" ? input : input.join(" ");
  if (text.length > 400) return null;
  const words = text.normalize("NFKC").trim().toLowerCase().split(/\s+/);
  if (words.length !== PHRASE_WORDS || !words.every((w) => WORD_SET.has(w))) return null;
  return words.join(" ");
}

export const hashPhrase = (normalized: string, hasher?: PasswordHasher): Promise<string> => hashPassword(normalized, PASSWORD_PARAMS, hasher);
export const verifyPhrase = (normalized: string, hash: string, hasher?: PasswordHasher): Promise<boolean> => verifyPassword(normalized, hash, hasher);
