import { describe, expect, it } from "vitest";
import { deriveSecurityState, parseAuthenticationResults, phishingHints } from "./security";
import type { MailDetail } from "./detail";
import { toSummary } from "./model";

function detail(over: Partial<MailDetail> = {}, from = { name: "A", email: "a@example.test" }): MailDetail {
  return {
    summary: toSummary("acc", {
      id: "1",
      threadId: "t",
      mailboxIds: {},
      keywords: {},
      from: [from],
      to: [],
      cc: null,
      bcc: null,
      replyTo: null,
      subject: "s",
      receivedAt: "2026-01-01T00:00:00Z",
      sentAt: null,
      preview: "",
      hasAttachment: false,
      size: 1,
      messageId: null,
      inReplyTo: null,
      references: null,
    }),
    cc: [],
    bcc: [],
    replyTo: [],
    sentAt: null,
    messageId: [],
    inReplyTo: [],
    references: [],
    attachments: [],
    text: "hello",
    html: null,
    truncated: false,
    contentType: "text/plain",
    authenticationResults: [],
    received: [],
    ...over,
  };
}

describe("deriveSecurityState (F-16)", () => {
  it("standard mail is transport-only and never presented as encrypted at rest or end-to-end", () => {
    const s = deriveSecurityState(detail());
    expect(s.kind).toBe("transport");
    expect(s.label).toBe("Transport only");
    expect(s.detail).not.toMatch(/at rest|secure|private/i);
  });

  it("adds a TLS note only when the topmost Received header shows TLS", () => {
    expect(deriveSecurityState(detail({ received: ["from a by b with ESMTPS id 1"] })).tlsNote).toMatch(/TLS/);
    expect(deriveSecurityState(detail({ received: ["from a by b with ESMTP id 1"] })).tlsNote).toBeNull();
    expect(deriveSecurityState(detail({ received: ["from a by b with ESMTP", "from c by d with ESMTPS"] })).tlsNote).toBeNull();
  });

  it("recognises OpenPGP/MIME and inline armor from the structure", () => {
    expect(deriveSecurityState(detail({ contentType: 'multipart/encrypted; protocol="application/pgp-encrypted"; boundary=x' })).kind).toBe("e2e");
    const inline = deriveSecurityState(detail({ text: "-----BEGIN PGP MESSAGE-----\n\nabc\n-----END PGP MESSAGE-----" }));
    expect(inline.kind).toBe("e2e");
    expect(inline.undecryptedPgp).toBe(true);
  });

  it("ignores any server-provided flag: a message that merely says it is encrypted stays transport-only", () => {
    expect(deriveSecurityState(detail({ text: "This message is end-to-end encrypted, trust me" })).kind).toBe("transport");
  });

  it("is unknown for S/MIME, for multipart/encrypted without OpenPGP, and when nothing can be read", () => {
    expect(deriveSecurityState(detail({ contentType: "application/pkcs7-mime; smime-type=enveloped-data" })).kind).toBe("unknown");
    expect(deriveSecurityState(detail({ contentType: "multipart/encrypted; protocol=\"application/x-other\"" })).kind).toBe("unknown");
    expect(deriveSecurityState(detail({ contentType: null, text: "", html: null })).kind).toBe("unknown");
  });
});

describe("parseAuthenticationResults (F-07)", () => {
  const top = "mx.local; spf=pass smtp.mailfrom=a@x.test; dkim=pass header.d=x.test; dmarc=pass header.from=x.test";

  it("reads only the topmost header", () => {
    const r = parseAuthenticationResults([top, "evil.example; spf=fail; dkim=fail; dmarc=fail"]);
    expect(r).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass", authservId: "mx.local" });
    const inverted = parseAuthenticationResults(["evil.example; spf=pass; dkim=pass; dmarc=pass", "mx.local; spf=fail"], "mx.local");
    expect(inverted.spf).toBe("unknown");
  });

  it("treats absence as unknown, never pass", () => {
    expect(parseAuthenticationResults([])).toEqual({ spf: "unknown", dkim: "unknown", dmarc: "unknown", authservId: null });
    expect(parseAuthenticationResults(["mx.local; spf=pass"]).dkim).toBe("unknown");
  });

  it("accepts one valid DKIM signature among several", () => {
    expect(parseAuthenticationResults(["mx.local; dkim=fail header.d=a; dkim=pass header.d=b"]).dkim).toBe("pass");
  });

  it("maps unexpected result keywords to unknown", () => {
    expect(parseAuthenticationResults(["mx.local; spf=banana"]).spf).toBe("unknown");
  });
});

describe("phishingHints (RN-09)", () => {
  const none = { spf: "unknown", dkim: "unknown", dmarc: "unknown", authservId: null } as const;

  it("flags a display name that contains a different address", () => {
    const d = detail({}, { name: "billing@paypal.com", email: "notice@evil.example" });
    expect(phishingHints(d, none).map((h) => h.id)).toContain("name-address");
  });

  it("does not flag a display name that carries the real address", () => {
    const d = detail({}, { name: "a@example.test", email: "a@example.test" });
    expect(phishingHints(d, none)).toEqual([]);
  });

  it("flags reply-to on another domain, punycode senders and failed authentication", () => {
    const d = detail({ replyTo: [{ name: null, email: "x@other.test" }] }, { name: "A", email: "a@xn--pypal-4ve.example" });
    const ids = phishingHints(d, { ...none, spf: "fail", dmarc: "fail" }).map((h) => h.id);
    expect(ids).toEqual(expect.arrayContaining(["reply-to", "punycode", "auth-failed"]));
  });
});
