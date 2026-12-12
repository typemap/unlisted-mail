import type { BodyPart, EmailAddress, Id, JmapEmail } from "./jmap/types";
import { toSummary } from "./model";
import type { MailSummary } from "./model";

export interface AttachmentInfo {
  blobId: Id;
  name: string;
  type: string;
  size: number;
  cid: string | null;
  disposition: string | null;
}

/** A fetched message: the summary plus what is needed to render and answer it. */
export interface MailDetail {
  summary: MailSummary;
  cc: EmailAddress[];
  bcc: EmailAddress[];
  replyTo: EmailAddress[];
  sentAt: string | null;
  messageId: string[];
  inReplyTo: string[];
  references: string[];
  attachments: AttachmentInfo[];
  /** Plain text body (may be empty). */
  text: string;
  /** HTML body, untrusted. null when the message has no text/html part. */
  html: string | null;
  /** True when a body value was cut at the size cap. */
  truncated: boolean;
  contentType: string | null;
  /** Authentication-Results header values in message order (index 0 = topmost). */
  authenticationResults: string[];
  received: string[];
}

function bodyText(e: JmapEmail, parts: BodyPart[]): { value: string; truncated: boolean } | null {
  if (!e.bodyValues) return null;
  const chunks: string[] = [];
  let truncated = false;
  for (const p of parts) {
    if (!p.partId) continue;
    const v = e.bodyValues[p.partId];
    if (!v) continue;
    chunks.push(v.value);
    if (v.isTruncated) truncated = true;
  }
  return chunks.length ? { value: chunks.join("\n\n"), truncated } : null;
}

export function toDetail(accountId: Id, e: JmapEmail): MailDetail {
  const htmlParts = (e.htmlBody ?? []).filter((p) => p.type.toLowerCase() === "text/html");
  const textParts = (e.textBody ?? []).filter((p) => p.type.toLowerCase() === "text/plain");
  const html = bodyText(e, htmlParts);
  const text = bodyText(e, textParts);
  return {
    summary: toSummary(accountId, e),
    cc: e.cc ?? [],
    bcc: e.bcc ?? [],
    replyTo: e.replyTo ?? [],
    sentAt: e.sentAt ?? null,
    messageId: e.messageId ?? [],
    inReplyTo: e.inReplyTo ?? [],
    references: e.references ?? [],
    attachments: (e.attachments ?? [])
      .filter((p): p is BodyPart & { blobId: string } => typeof p.blobId === "string")
      .map((p) => ({
        blobId: p.blobId,
        name: p.name ?? "attachment",
        type: p.type || "application/octet-stream",
        size: p.size,
        cid: p.cid,
        disposition: p.disposition,
      })),
    text: text?.value ?? "",
    html: html?.value ?? null,
    truncated: (html?.truncated ?? false) || (text?.truncated ?? false),
    contentType: e["header:content-type:asText"] ?? null,
    authenticationResults: e["header:authentication-results:asText:all"] ?? [],
    received: e["header:received:asText:all"] ?? [],
  };
}

/** `Name <addr>` for display and quoting. */
export function formatAddress(a: EmailAddress): string {
  return a.name && a.name !== a.email ? `${a.name} <${a.email}>` : a.email;
}

export function addressLabel(a: EmailAddress | null | undefined): string {
  if (!a) return "(unknown sender)";
  return a.name?.trim() || a.email;
}
