import type { EmailAddress } from "../jmap/types";
import type { MailDetail } from "../detail";
import { formatFullDate, prefixSubject } from "../format";
import type { Identity } from "../model";
import { htmlToText } from "../sanitize";

export interface Recipient {
  name: string | null;
  email: string;
  valid: boolean;
  /** The text as typed, shown for invalid entries. */
  raw: string;
}

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** Gateway cap: recipients per request, all submissions together (docs/API_MAIL.md, 400 too_many_recipients). */
export const MAX_RECIPIENTS = 50;

export function isValidEmail(s: string): boolean {
  const e = s.trim();
  return e.length <= 254 && e.indexOf("@") > 0 && e.indexOf("@") <= 64 && !e.includes("..") && !/^\.|\.@/.test(e) && EMAIL_RE.test(e) && !/\.$/.test(e);
}

/** Splits at commas and semicolons outside quotes and angle brackets. */
function splitList(input: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote = false;
  let angle = false;
  for (const ch of input) {
    if (ch === '"') quote = !quote;
    else if (!quote && ch === "<") angle = true;
    else if (!quote && ch === ">") angle = false;
    if (!quote && !angle && (ch === "," || ch === ";" || ch === "\n")) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** "Name <a@b.c>", "a@b.c" and lists of them. Invalid entries are kept (and flagged), never dropped silently. */
export function parseRecipients(input: string): Recipient[] {
  return splitList(input).map((raw): Recipient => {
    const m = /^(?:"?([^"<]*?)"?\s*)?<([^<>]+)>$/.exec(raw);
    if (m) {
      const email = (m[2] ?? "").trim();
      const name = (m[1] ?? "").trim();
      return { name: name || null, email, valid: isValidEmail(email), raw };
    }
    return { name: null, email: raw, valid: isValidEmail(raw), raw };
  });
}

export const toAddress = (r: Recipient): EmailAddress => ({ name: r.name, email: r.email.trim() });
export const fromAddress = (a: EmailAddress): Recipient => ({ name: a.name, email: a.email, valid: isValidEmail(a.email), raw: a.email });

// ---------------------------------------------------------------------------------------------------------------
// Body conversion

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function plainToHtml(text: string): string {
  if (!text) return "";
  return text
    .split(/\r?\n/)
    .map((l) => (l ? `<div>${escapeHtml(l)}</div>` : "<div><br></div>"))
    .join("");
}

export function htmlToPlain(html: string): string {
  return htmlToText(html);
}

const quoteLines = (text: string): string => text.split(/\r?\n/).map((l) => (l ? `> ${l}` : ">")).join("\n");

// ---------------------------------------------------------------------------------------------------------------
// Replies and forwards

export type ReplyKind = "reply" | "replyAll" | "forward";

export interface ComposeInit {
  accountId: string;
  identityId: string;
  to: Recipient[];
  cc: Recipient[];
  bcc: Recipient[];
  subject: string;
  mode: "rich" | "plain";
  body: string;
  inReplyTo: string[] | null;
  references: string[] | null;
  forwardedAttachments: { blobId: string; name: string; type: string; size: number; accountId: string }[];
}

function dedupe(list: EmailAddress[], exclude: ReadonlySet<string>): EmailAddress[] {
  const seen = new Set<string>();
  const out: EmailAddress[] = [];
  for (const a of list) {
    const k = a.email.toLowerCase();
    if (seen.has(k) || exclude.has(k)) continue;
    seen.add(k);
    out.push(a);
  }
  return out;
}

/** The identity the answer should come from: the one the message was sent to, else the receiving mailbox's first. */
export function pickIdentity(d: MailDetail, identities: readonly Identity[]): Identity | undefined {
  const recipients = [...d.summary.to, ...d.cc].map((a) => a.email.toLowerCase());
  return (
    identities.find((i) => i.accountId === d.summary.accountId && recipients.includes(i.email.toLowerCase())) ??
    identities.find((i) => i.accountId === d.summary.accountId) ??
    identities[0]
  );
}

export function buildReply(kind: ReplyKind, d: MailDetail, identities: readonly Identity[]): ComposeInit | null {
  const identity = pickIdentity(d, identities);
  if (!identity) return null;
  const own = new Set(identities.map((i) => i.email.toLowerCase()));
  const s = d.summary;
  const source = d.text || (d.html ? htmlToText(d.html) : "");
  const when = formatFullDate(d.sentAt ?? s.receivedAt);
  const who = s.from ? (s.from.name ? `${s.from.name} <${s.from.email}>` : s.from.email) : "an unknown sender";

  if (kind === "forward") {
    const header = [
      "---------- Forwarded message ----------",
      `From: ${who}`,
      `Date: ${when}`,
      `Subject: ${s.subject}`,
      `To: ${s.to.map((a) => a.email).join(", ")}`,
    ].join("\n");
    const text = `\n\n${header}\n\n${source}`;
    return {
      accountId: identity.accountId,
      identityId: identity.id,
      to: [],
      cc: [],
      bcc: [],
      subject: prefixSubject(s.subject, "Fwd"),
      mode: "rich",
      body: plainToHtml(text),
      inReplyTo: null,
      references: null,
      forwardedAttachments: d.attachments
        .filter((a) => a.disposition !== "inline")
        .map((a) => ({ blobId: a.blobId, name: a.name, type: a.type, size: a.size, accountId: s.accountId })),
    };
  }

  const primary = d.replyTo[0] ?? s.from;
  let to: EmailAddress[] = primary ? [primary] : [];
  let cc: EmailAddress[] = [];
  if (kind === "replyAll") {
    to = dedupe([...to, ...s.to], own);
    cc = dedupe(d.cc, new Set([...own, ...to.map((a) => a.email.toLowerCase())]));
  } else if (to.length === 1 && own.has(to[0]!.email.toLowerCase())) {
    to = dedupe(s.to, new Set()); // answering my own message goes to its recipients
  }
  if (to.length === 0 && s.to.length) to = dedupe(s.to, own);

  const quoted = `On ${when}, ${who} wrote:\n${quoteLines(source)}`;
  const refs = [...d.references, ...d.messageId].slice(-20);
  return {
    accountId: identity.accountId,
    identityId: identity.id,
    to: to.map(fromAddress),
    cc: cc.map(fromAddress),
    bcc: [],
    subject: prefixSubject(s.subject, "Re"),
    mode: "rich",
    body: `<div><br></div><div><br></div>${plainToQuoteHtml(quoted)}`,
    inReplyTo: d.messageId.length ? [...d.messageId] : null,
    references: refs.length ? refs : null,
    forwardedAttachments: [],
  };
}

function plainToQuoteHtml(quotedText: string): string {
  const [head, ...rest] = quotedText.split("\n");
  const body = rest.map((l) => l.replace(/^> ?/, "")).join("\n");
  return `<div>${escapeHtml(head ?? "")}</div><blockquote>${plainToHtml(body)}</blockquote>`;
}
