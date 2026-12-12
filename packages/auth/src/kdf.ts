import { utf8 } from "./encoding.js";

/** HKDF-SHA256 (RFC 5869) through Web Crypto. `info` carries the purpose; the salt is a fixed protocol label. */
export async function hkdfSha256(ikm: Uint8Array, info: string, lengthBytes: number, salt = "pm:hkdf:v1"): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: utf8(salt), info: utf8(info) }, key, lengthBytes * 8);
  return new Uint8Array(bits);
}

export async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
