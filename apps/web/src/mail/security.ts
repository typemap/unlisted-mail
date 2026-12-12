import type { MailDetail } from "./detail";

/**
 * Client-side security state of a message (SECURITY.md section 2, F-16): derived from the message itself,
 * never from a server flag. "Encrypted at rest" is deliberately not offered (UI-03): stored mail is not encrypted at rest by this stack.
 */
export type SecurityKind = "transport" | "e2e" | "unknown";

export interface SecurityState {
  kind: SecurityKind;
  label: string;
  /** One or two sentences, plain language, says what remains visible (UI-10). */
  detail: string;
  /** Present only when the topmost Received header shows TLS (SECURITY.md table, state 1). */
  tlsNote: string | null;
  /** The body is OpenPGP armor that this client cannot decrypt yet. */
  undecryptedPgp: boolean;
  signed: boolean;
}

const PGP_ARMOR = /^\s*-----BEGIN PGP MESSAGE-----/;

function topReceivedUsedTls(received: string[]): boolean {
  const top = received[0];
  if (!top) return false;
  return /\bwith\s+(?:E?SMTPS|ESMTPSA|SMTPSA)\b/i.test(top) || /\bTLS(?:v?1\.\d)?\b/i.test(top);
}

export function deriveSecurityState(d: MailDetail): SecurityState {
  const ct = (d.contentType ?? "").toLowerCase();
  const signed = /multipart\/signed/.test(ct) && /application\/pgp-signature/.test(ct);

  if (/multipart\/encrypted/.test(ct)) {
    if (/application\/pgp-encrypted/.test(ct)) return e2e(signed);
    return {
      kind: "unknown",
      label: "Encryption status unknown",
      detail: "This message uses an encryption format this client does not support. It is shown as received.",
      tlsNote: null,
      undecryptedPgp: false,
      signed: false,
    };
  }
  if (/application\/(?:x-)?pkcs7-mime/.test(ct)) {
    return {
      kind: "unknown",
      label: "Encryption status unknown",
      detail: "S/MIME messages are not supported by this client.",
      tlsNote: null,
      undecryptedPgp: false,
      signed: false,
    };
  }
  if (PGP_ARMOR.test(d.text) || PGP_ARMOR.test(d.html ?? "")) return e2e(signed);

  if (d.contentType === null && d.text === "" && d.html === null) {
    return {
      kind: "unknown",
      label: "Encryption status unknown",
      detail: "The message structure could not be read, so its protection cannot be established.",
      tlsNote: null,
      undecryptedPgp: false,
      signed: false,
    };
  }

  return {
    kind: "transport",
    label: "Transport only",
    detail: "Standard email, not end-to-end encrypted. The mail server can read this message and its metadata.",
    tlsNote: topReceivedUsedTls(d.received) ? "The last hop it arrived over used TLS (from the Received header)." : null,
    undecryptedPgp: false,
    signed,
  };
}

function e2e(signed: boolean): SecurityState {
  return {
    kind: "e2e",
    label: "End-to-end encrypted",
    detail:
      "OpenPGP message: the server never saw its content. This client cannot decrypt it yet, and subject and addresses stay visible to the server.",
    tlsNote: null,
    undecryptedPgp: true,
    signed,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Authentication-Results (F-07, UI-08)

export type AuthVerdict = "pass" | "fail" | "softfail" | "neutral" | "none" | "temperror" | "permerror" | "unknown";

export interface AuthResults {
  spf: AuthVerdict;
  dkim: AuthVerdict;
  dmarc: AuthVerdict;
  /** authserv-id of the header that was used; null when there was none. */
  authservId: string | null;
}

const VERDICTS: ReadonlySet<string> = new Set(["pass", "fail", "softfail", "neutral", "none", "temperror", "permerror"]);

/**
 * Only the topmost Authentication-Results header is read. When the caller knows our own authserv-id it must match,
 * otherwise nothing is trusted. Absent means "unknown", never "pass".
 */
export function parseAuthenticationResults(headers: readonly string[], trustedAuthservId?: string): AuthResults {
  const empty: AuthResults = { spf: "unknown", dkim: "unknown", dmarc: "unknown", authservId: null };
  const top = headers[0];
  if (!top) return empty;
  const parts = top.split(";").map((p) => p.trim());
  const id = (parts[0] ?? "").split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!id) return empty;
  if (trustedAuthservId && id !== trustedAuthservId.toLowerCase()) return empty;
  const found: Partial<Record<"spf" | "dkim" | "dmarc", AuthVerdict[]>> = {};
  for (const p of parts.slice(1)) {
    const m = /^(spf|dkim|dmarc)\s*=\s*([a-z]+)/i.exec(p);
    if (!m) continue;
    const method = (m[1] as string).toLowerCase() as "spf" | "dkim" | "dmarc";
    const verdict = (m[2] as string).toLowerCase();
    (found[method] ??= []).push(VERDICTS.has(verdict) ? (verdict as AuthVerdict) : "unknown");
  }
  const pick = (list: AuthVerdict[] | undefined): AuthVerdict => {
    if (!list?.length) return "unknown";
    // A message can carry several DKIM signatures: one valid signature is what counts.
    return list.includes("pass") ? "pass" : (list[0] as AuthVerdict);
  };
  return { spf: pick(found.spf), dkim: pick(found.dkim), dmarc: pick(found.dmarc), authservId: id };
}

// ---------------------------------------------------------------------------------------------------------------
// Phishing hints (RN-09). Advisory only: their absence proves nothing.

export interface PhishingHint {
  id: "name-address" | "reply-to" | "punycode" | "auth-failed";
  text: string;
}

const ADDRESS_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

export function phishingHints(d: MailDetail, auth: AuthResults): PhishingHint[] {
  const hints: PhishingHint[] = [];
  const from = d.summary.from;
  if (from) {
    const shown = from.name ? ADDRESS_IN_TEXT.exec(from.name)?.[0] : undefined;
    if (shown && shown.toLowerCase() !== from.email.toLowerCase()) {
      hints.push({
        id: "name-address",
        text: `The sender name contains the address ${shown}, but the message came from ${from.email}.`,
      });
    }
    if (domainOf(from.email).split(".").some((l) => l.startsWith("xn--"))) {
      hints.push({
        id: "punycode",
        text: `The sender domain ${domainOf(from.email)} uses international characters and can imitate another domain.`,
      });
    }
    const reply = d.replyTo[0];
    if (reply && domainOf(reply.email) !== domainOf(from.email)) {
      hints.push({ id: "reply-to", text: `Replies go to ${reply.email}, a different domain from the sender.` });
    }
  }
  const failed = (["spf", "dkim", "dmarc"] as const).filter((k) => ["fail", "softfail", "permerror"].includes(auth[k]));
  if (failed.length) {
    hints.push({ id: "auth-failed", text: `${failed.map((k) => k.toUpperCase()).join(", ")} did not pass for this message.` });
  }
  return hints;
}
