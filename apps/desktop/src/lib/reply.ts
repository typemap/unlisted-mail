import type { Account, Address, MessageDetail } from "../ipc/types";
import { addressList, displayName, fullTime } from "./format";
import { sameEmail } from "./address";

export type ComposeMode = "new" | "reply" | "replyAll" | "forward";

export interface ComposeInit {
  mode: ComposeMode;
  accountId: string;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  /** Plain text the editor starts with, above the quote. */
  intro: string;
  /** Quoted original, as plain text. Rendered by DOM text nodes, never as HTML. */
  quote: string;
  quoteHeader: string;
  inReplyTo?: string;
  forwardOf?: string;
  attachments: { path: string }[];
  /** Attachments of the original that a forward carries over (the engine copies them; shown read-only). */
  kept: { messageId: string; attachmentId: string; filename: string; size: number }[];
  /** Existing draft being resumed. */
  draftId?: string;
}

/** Plain-text view of a sanitized HTML body. DOMParser never executes scripts or loads resources. */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("style,script,head,title").forEach((n) => n.remove());
  doc.querySelectorAll("br").forEach((n) => n.replaceWith("\n"));
  doc.querySelectorAll("p,div,tr,li,h1,h2,h3,h4,h5,h6,blockquote").forEach((n) => n.append("\n"));
  return (doc.body.textContent ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function bodyText(d: MessageDetail): string {
  return d.text?.trim() ? d.text : d.html ? htmlToText(d.html) : "";
}

export function replySubject(s: string): string {
  return /^re:\s*/i.test(s) ? s : `Re: ${s}`;
}
export function forwardSubject(s: string): string {
  return /^(fwd?|fw):\s*/i.test(s) ? s : `Fwd: ${s}`;
}

export function newCompose(accountId: string): ComposeInit {
  return { mode: "new", accountId, to: [], cc: [], bcc: [], subject: "", intro: "", quote: "", quoteHeader: "", attachments: [], kept: [] };
}

export function buildReply(d: MessageDetail, mode: "reply" | "replyAll" | "forward", accounts: Account[]): ComposeInit {
  const mine = accounts.find((a) => a.id === d.accountId);
  const me: Address = { name: mine?.displayName ?? null, email: mine?.email ?? "" };
  const quoteHeader = `On ${fullTime(d.date)}, ${displayName(d.from[0])} <${d.from[0]?.email ?? ""}> wrote:`;
  const base = { accountId: d.accountId, bcc: [] as Address[], quote: bodyText(d), quoteHeader, intro: "", attachments: [] as { path: string }[], kept: [] as ComposeInit["kept"] };
  if (mode === "forward") {
    return {
      ...base,
      mode,
      to: [],
      cc: [],
      subject: forwardSubject(d.subject),
      forwardOf: d.id,
      kept: d.attachments.filter((a) => !a.inline).map((a) => ({ messageId: d.id, attachmentId: a.id, filename: a.filename, size: a.size })),
      quoteHeader: `---------- Forwarded message ----------\nFrom: ${addressList(d.from)}\nDate: ${fullTime(d.date)}\nSubject: ${d.subject}\nTo: ${addressList(d.to)}`,
    };
  }
  const primary = d.replyTo.length ? d.replyTo : d.from;
  // A message I sent myself: reply to its recipients, not to me.
  const toSelf = primary.length > 0 && primary.every((a) => sameEmail(a, me));
  const to = toSelf ? d.to : primary;
  let cc: Address[] = [];
  let all = to;
  if (mode === "replyAll") {
    all = [...to, ...d.to].filter((a) => !sameEmail(a, me));
    cc = d.cc.filter((a) => !sameEmail(a, me));
  }
  const seen: Address[] = [];
  for (const a of all) if (!seen.some((s) => sameEmail(s, a))) seen.push(a);
  cc = cc.filter((a) => !seen.some((s) => sameEmail(s, a)));
  return { ...base, mode, to: seen.length ? seen : to, cc, subject: replySubject(d.subject), inReplyTo: d.id };
}
