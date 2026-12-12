// Strict allowlists for the objects a browser may send in Email/set (create, update) and the
// EmailSubmission `onSuccessUpdateEmail` patches. The point: no property that can write a raw message
// header (`header:*`, `headers`, anywhere, including body parts) and nothing unknown. The From/Sender rule itself is
// enforced on the STORED message at submission time (service/jmap.ts); this keeps the surface small and the
// rejection early and cheap. Pure: no I/O.
import { z } from "zod";
import { isAddrSpec } from "./addr-spec.js";

export type ObjectCheck = "ok" | "header" | "invalid";

const MAX_PARTS = 200;
const MAX_PART_DEPTH = 8;
const MAX_LIST = 100;

/** Anything that can address a raw header: `header:From`, `header:X:asText`, `headers` (case-insensitive, whitespace tolerant). */
export const isHeaderKey = (key: string): boolean => /^\s*header(s\b|:)/i.test(key);

/**
 * Characters that can end or split a header line: C0 (NUL..US, including TAB, CR, LF), DEL, NEL (U+0085),
 * LINE SEPARATOR (U+2028), PARAGRAPH SEPARATOR (U+2029). Rejected in every string of an object, keys included.
 */
const isControlCode = (c: number): boolean => c <= 0x1f || c === 0x7f || c === 0x85 || c === 0x2028 || c === 0x2029;
const CONTROL = { test: (s: string): boolean => [...s].some((ch) => isControlCode(ch.codePointAt(0) as number)) };
/** The same without TAB, CR and LF: only for the text of a body value (`bodyValues.<id>.value`), which is never a header. */
const CONTROL_EXCEPT_TEXT_WS = { test: (s: string): boolean => [...s].some((ch) => { const c = ch.codePointAt(0) as number; return isControlCode(c) && c !== 0x09 && c !== 0x0a && c !== 0x0d; }) };

/** True when no string in `value` (values and object keys, recursively) contains a control character. */
export function controlFree(value: unknown, depth = 0): boolean {
  if (depth > 24) return false;
  if (typeof value === "string") return !CONTROL.test(value);
  if (Array.isArray(value)) return value.every((v) => controlFree(v, depth + 1));
  if (typeof value === "object" && value !== null) return Object.entries(value).every(([k, v]) => !CONTROL.test(k) && controlFree(v, depth + 1));
  return true;
}

/** `bodyValues`: keys and flags strict, only `value` may carry CR, LF and TAB. */
function bodyValuesControlFree(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(([partId, entry]) => {
    if (CONTROL.test(partId) || typeof entry !== "object" || entry === null) return false;
    return Object.entries(entry).every(([k, v]) => !CONTROL.test(k) && (k === "value" && typeof v === "string" ? !CONTROL_EXCEPT_TEXT_WS.test(v) : controlFree(v, 3)));
  });
}

/** One Message-ID as JMAP carries it (no angle brackets): `id-left@id-right`, printable ASCII, no `<`, `>`, `@` inside a side, no whitespace; at most 250 characters. */
const MSG_ID = /^[\x21-\x3b\x3d\x3f\x41-\x7e]+@[\x21-\x3b\x3d\x3f\x41-\x7e]+$/;
const msgId = z.string().max(250).regex(MSG_ID);

const text = z.string().max(2000);
const shortText = z.string().max(998);
const timestamp = z.string().max(40);
const address = z.strictObject({ name: shortText.nullable().optional(), email: z.string().refine(isAddrSpec, "not a valid addr-spec") });
const addressList = z.array(address).max(MAX_LIST).nullable();
const idList = z.array(msgId).max(MAX_LIST).nullable();

const FIELDS: Readonly<Record<string, z.ZodType>> = {
  mailboxIds: z.record(z.string().min(1).max(255), z.boolean()),
  keywords: z.record(z.string().min(1).max(255), z.boolean()),
  receivedAt: timestamp,
  sentAt: timestamp.nullable(),
  from: addressList,
  to: addressList,
  cc: addressList,
  bcc: addressList,
  replyTo: addressList,
  sender: addressList,
  subject: text.nullable(),
  inReplyTo: idList,
  references: idList,
  messageId: idList,
  bodyValues: z
    .record(
      z.string().min(1).max(255),
      z.strictObject({ value: z.string().max(1_048_576), isEncodingProblem: z.boolean().optional(), isTruncated: z.boolean().optional() }),
    )
    .refine((o) => Object.keys(o).length <= MAX_LIST, "too many body values"),
};
const PART_FIELDS = new Set(["bodyStructure", "textBody", "htmlBody", "attachments"]);

const PART_STRINGS = new Set(["partId", "blobId", "type", "name", "disposition", "cid", "charset", "location"]);

// RFC 2045 token characters (no specials, no space, no controls).
const TOKEN = "[A-Za-z0-9!#$%&'*+\\-.^_`{|}~]+";
const MIME_TYPE = new RegExp("^" + TOKEN + "/" + TOKEN + "$");
const CHARSET = /^[A-Za-z0-9!#$%&'+\-^_`{}~]{1,40}$/;
const NO_SPECIALS = /^[^\s<>]+$/u; // controls are already refused for every string by CONTROL
const LANG_TAG = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8}){0,7}$/;

/** Value rules for the strings of a body part that end up in MIME header parameters. */
function partStringOk(key: string, value: string): boolean {
  switch (key) {
    case "type":
      return MIME_TYPE.test(value) && value.length <= 127;
    case "disposition":
      return value === "inline" || value === "attachment";
    case "charset":
      return CHARSET.test(value);
    case "cid":
    case "location":
      return NO_SPECIALS.test(value);
    default:
      return true;
  }
}

/** One body part, recursively. `header` wins over `invalid` so the caller can answer with the right code. */
function checkPart(part: unknown, depth: number, budget: { left: number }): ObjectCheck {
  if (typeof part !== "object" || part === null || Array.isArray(part)) return "invalid";
  if (depth > MAX_PART_DEPTH || --budget.left < 0) return "invalid";
  let result: ObjectCheck = "ok";
  for (const [key, value] of Object.entries(part)) {
    if (isHeaderKey(key)) return "header";
    if (CONTROL.test(key)) result = "invalid";
    if (key === "disposition" && value === null) continue;
    if (PART_STRINGS.has(key)) {
      if (typeof value !== "string" || value.length > 1000 || CONTROL.test(value) || !partStringOk(key, value)) result = "invalid";
    } else if (key === "language") {
      if (!Array.isArray(value) || value.length > 20 || value.some((v) => typeof v !== "string" || v.length > 64 || CONTROL.test(v) || !LANG_TAG.test(v))) result = "invalid";
    } else if (key === "subParts") {
      if (!Array.isArray(value) || value.length > MAX_LIST) {
        result = "invalid";
        continue;
      }
      for (const sub of value) {
        const r = checkPart(sub, depth + 1, budget);
        if (r === "header") return "header";
        if (r === "invalid") result = "invalid";
      }
    } else {
      result = "invalid"; // includes `size`, `headers`-like spellings caught above, and anything unknown
    }
  }
  return result;
}

/** Email/set `create` value. */
export function checkEmailCreate(obj: unknown): ObjectCheck {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return "invalid";
  const budget = { left: MAX_PARTS };
  let result: ObjectCheck = "ok";
  for (const [key, value] of Object.entries(obj)) {
    if (isHeaderKey(key)) return "header";
    if (PART_FIELDS.has(key)) {
      const parts = key === "bodyStructure" ? [value] : value;
      if (!Array.isArray(parts) || parts.length > MAX_LIST) {
        result = "invalid";
        continue;
      }
      for (const part of parts) {
        const r = checkPart(part, 0, budget);
        if (r === "header") return "header";
        if (r === "invalid") result = "invalid";
      }
      continue;
    }
    const schema = FIELDS[key];
    if (!schema || !Object.hasOwn(FIELDS, key) || !schema.safeParse(value).success) result = "invalid";
    else if (!(key === "bodyValues" ? bodyValuesControlFree(value) : controlFree(value))) result = "invalid";
  }
  return result;
}

const flag = z.union([z.boolean(), z.null()]);

/** Email/set `update` value (and `onSuccessUpdateEmail` values): only keywords and mailboxIds, whole or as a patch path. */
export function checkEmailUpdate(obj: unknown): ObjectCheck {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return "invalid";
  let result: ObjectCheck = "ok";
  for (const [key, value] of Object.entries(obj)) {
    if (isHeaderKey(key)) return "header";
    if (CONTROL.test(key)) {
      result = "invalid";
      continue;
    }
    if (key === "keywords" || key === "mailboxIds") {
      if (!FIELDS[key]?.safeParse(value).success || !controlFree(value)) result = "invalid";
    } else if (/^(keywords|mailboxIds)\/[^/]{1,255}$/.test(key)) {
      if (!flag.safeParse(value).success) result = "invalid";
    } else {
      result = "invalid";
    }
  }
  return result;
}
