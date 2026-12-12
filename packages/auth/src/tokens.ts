import { fromBase64Url, randomBytes, sha256, toBase64Url } from "./encoding.js";

export const SESSION_TOKEN_BYTES = 32;

/** 256 random bits, base64url (43 characters). Only the SHA-256 of the bytes is stored. */
export const generateSessionToken = (): string => toBase64Url(randomBytes(SESSION_TOKEN_BYTES));

/** SHA-256 of the raw token bytes, or null if the string is not a well-formed token (no database lookup is needed). */
export async function hashSessionToken(token: string): Promise<Uint8Array<ArrayBuffer> | null> {
  if (token.length !== 43) return null;
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(token);
  } catch {
    return null;
  }
  if (bytes.length !== SESSION_TOKEN_BYTES) return null;
  return sha256(bytes);
}
