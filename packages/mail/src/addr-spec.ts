// Strict addr-spec validation. Deliberately narrower than RFC 5322: ASCII only, dot-atom local part, LDH domain.
// No trimming and no normalisation here: an input is either exactly a valid addr-spec or it is refused. Pure.

const ATEXT = "A-Za-z0-9!#$%&'*+/=?^_`{|}~-";
const LOCAL = new RegExp(`^[${ATEXT}]+(?:\\.[${ATEXT}]+)*$`);
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

export const MAX_ADDR_LENGTH = 254;
export const MAX_LOCAL_LENGTH = 64;

/** True only when `value` is, byte for byte, a valid `local@domain` address. */
export function isAddrSpec(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 3 || value.length > MAX_ADDR_LENGTH) return false;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > MAX_LOCAL_LENGTH || !LOCAL.test(local)) return false;
  if (domain.length < 1 || domain.length > 253) return false;
  return domain.split(".").every((label) => LABEL.test(label));
}

/** Case-insensitive comparison form of an address that already passed `isAddrSpec`. */
export const normalizeAddrSpec = (value: string): string => value.toLowerCase();

const NAME_ATOMS = new RegExp(`^[${ATEXT.replace("/", "")}]+(?: [${ATEXT.replace("/", "")}]+)*$`);
const NAME_QUOTED = /^"(?:[^"\\<>]|\\[^<>])*"$/u;
const hasControl = (s: string): boolean => [...s].some((ch) => { const c = ch.codePointAt(0) as number; return (c <= 0x1f && c !== 0x09) || c === 0x7f; });
const NAME_ENCODED = /^=\?[A-Za-z0-9!#$%&'+^_`{|}~-]+\?[BbQq]\?[!->@-~]*\?=(?: =\?[A-Za-z0-9!#$%&'+^_`{|}~-]+\?[BbQq]\?[!->@-~]*\?=)*$/;

/**
 * The value of a stored From/Sender header line (after the colon, unfolded) must be `<addr>`, `name <addr>`, `"name" <addr>` or
 * `=?cs?q?...?= <addr>`, with exactly one `<...>` and an addr that is a valid addr-spec. Returns the lower-cased addr, or null.
 */
export function parseMailboxHeaderValue(value: string): string | null {
  if (hasControl(value)) return null;
  const v = value.replace(/^[ \t]+|[ \t]+$/g, "");
  const m = /^(.*?)\s*<([^<>]*)>$/su.exec(v);
  if (!m) return null;
  const name = (m[1] as string).trim();
  const addr = m[2] as string;
  if (!isAddrSpec(addr)) return null;
  if (name !== "" && !(NAME_QUOTED.test(name) || NAME_ENCODED.test(name) || NAME_ATOMS.test(name))) return null;
  return normalizeAddrSpec(addr);
}
