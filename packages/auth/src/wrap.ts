// Secret wrapping (F-08). CREDENTIAL_WRAP_KEY is a root key: it is never used directly. Each purpose gets its own
// AES-256-GCM subkey through HKDF-SHA256, and every ciphertext is bound to (table, row id, purpose) as AAD, so a
// ciphertext copied to another row or purpose fails authentication. A key id is stored with each ciphertext so the
// root key can be rotated: new data uses the current key, old data stays readable while its key is in the keyring.
import { concatBytes, fromBase64, randomBytes, sha256, toHex, utf8 } from "./encoding.js";
import { hkdfSha256 } from "./kdf.js";

export class WrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WrapError";
  }
}

export interface WrapKeyring {
  readonly currentId: string;
  readonly keys: ReadonlyMap<string, Uint8Array>;
}

export interface WrapContext {
  /** Table that holds the ciphertext, for example `credentials`. */
  readonly table: string;
  /** Primary key of the row that holds the ciphertext. */
  readonly rowId: string;
  /** What the secret is for, for example `totp`. Also selects the HKDF subkey. */
  readonly purpose: string;
}

export interface WrappedSecret {
  readonly ciphertext: Uint8Array;
  readonly nonce: Uint8Array;
  readonly keyId: string;
}

const NONCE_BYTES = 12;
const ROOT_KEY_BYTES = 32;

/** Key ids are derived from the key itself (not secret, not reversible), so no extra configuration is needed. */
export async function keyIdOf(rootKey: Uint8Array): Promise<string> {
  return toHex((await sha256(concatBytes(utf8("pm:wrap:kid:v1"), rootKey))).subarray(0, 6));
}

/** `current` and `previous` are base64 strings of 32 random bytes (CREDENTIAL_WRAP_KEY and its predecessors). */
export async function createKeyring(current: string, previous: readonly string[] = []): Promise<WrapKeyring> {
  const decode = (b64: string): Uint8Array => {
    let bytes: Uint8Array;
    try {
      bytes = fromBase64(b64.trim());
    } catch {
      throw new WrapError("Wrap key is not valid base64");
    }
    if (bytes.length !== ROOT_KEY_BYTES) throw new WrapError("Wrap key must be exactly 32 bytes");
    return bytes;
  };
  const keys = new Map<string, Uint8Array>();
  const currentKey = decode(current);
  const currentId = await keyIdOf(currentKey);
  keys.set(currentId, currentKey);
  for (const p of previous) {
    const key = decode(p);
    keys.set(await keyIdOf(key), key);
  }
  return { currentId, keys };
}

export const aadFor = (ctx: WrapContext): Uint8Array<ArrayBuffer> =>
  utf8(`pm:wrap:v1|${ctx.table}|${ctx.rowId}|${ctx.purpose}`);

async function subkey(rootKey: Uint8Array, purpose: string, usage: "encrypt" | "decrypt") {
  const raw = await hkdfSha256(rootKey, `pm:wrap:subkey:${purpose}`, 32, "pm:wrap:v1");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [usage]);
}

/** Deterministic variant for test vectors only. Production code must call `wrapSecret` (random nonce). */
export async function wrapSecretWithNonce(
  keyring: WrapKeyring,
  ctx: WrapContext,
  plaintext: Uint8Array,
  nonce: Uint8Array,
): Promise<WrappedSecret> {
  const root = keyring.keys.get(keyring.currentId);
  if (!root) throw new WrapError("Current wrap key is missing from the keyring");
  if (nonce.length !== NONCE_BYTES) throw new WrapError("Nonce must be 12 bytes");
  const key = await subkey(root, ctx.purpose, "encrypt");
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aadFor(ctx), tagLength: 128 }, key, plaintext);
  return { ciphertext: new Uint8Array(ciphertext), nonce: new Uint8Array(nonce), keyId: keyring.currentId };
}

export function wrapSecret(keyring: WrapKeyring, ctx: WrapContext, plaintext: Uint8Array): Promise<WrappedSecret> {
  return wrapSecretWithNonce(keyring, ctx, plaintext, randomBytes(NONCE_BYTES));
}

/** Throws WrapError for an unknown key id, a wrong context (row, table, purpose) or any tampering. */
export async function unwrapSecret(keyring: WrapKeyring, ctx: WrapContext, wrapped: WrappedSecret): Promise<Uint8Array<ArrayBuffer>> {
  const root = keyring.keys.get(wrapped.keyId);
  if (!root) throw new WrapError("Unknown wrap key id");
  const key = await subkey(root, ctx.purpose, "decrypt");
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: wrapped.nonce, additionalData: aadFor(ctx), tagLength: 128 },
      key,
      wrapped.ciphertext,
    );
    return new Uint8Array(plain);
  } catch {
    throw new WrapError("Secret failed authentication");
  }
}
