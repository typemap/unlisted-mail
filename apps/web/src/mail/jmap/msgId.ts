/**
 * Strict msg-id validator. Mirrors the gateway rule in docs/API_MAIL.md ("Gateway rules"):
 * `messageId`, `references` and `inReplyTo` items of Email/set must be JMAP-form msg-ids,
 * `id-left@id-right`: printable ASCII, no whitespace, no `<` `>`, exactly one `@`, both sides
 * non-empty, at most 250 characters. The gateway answers 400 for the whole request otherwise.
 */
export const MSG_ID_MAX_LENGTH = 250;

const MSG_ID = /^[\x21-\x3b\x3d\x3f-\x7e]+@[\x21-\x3b\x3d\x3f-\x7e]+$/; // printable ASCII minus space, "<", ">"

export function isValidMsgId(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MSG_ID_MAX_LENGTH) return false;
  // The classes above allow "@"; exactly one is required.
  if (value.split("@").length !== 2) return false;
  return MSG_ID.test(value);
}

/** Keeps only valid msg-ids. Invalid items are dropped silently (threading degrades, sending still works). */
export function filterMsgIds(values: readonly string[] | null | undefined): string[] {
  return (values ?? []).filter(isValidMsgId);
}
