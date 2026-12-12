import { describe, expect, it } from "vitest";
import { checkEmailCreate } from "./email-objects.js";

const base = (over: Record<string, unknown> = {}) => ({
  mailboxIds: { m1: true },
  from: [{ email: "a@b.test" }],
  to: [{ name: "X", email: "c@d.test" }],
  bodyValues: { t: { value: "hi" } },
  textBody: [{ partId: "t", type: "text/plain" }],
  ...over,
});
const part = (p: Record<string, unknown>) => base({ attachments: [{ blobId: "b1", type: "application/pdf", ...p }] });

describe("checkEmailCreate: addresses", () => {
  it("accepts valid addr-specs in every address field", () => {
    const a = [{ email: "ok@x.test" }];
    expect(checkEmailCreate(base({ cc: a, bcc: a, replyTo: a, sender: a }))).toBe("ok");
  });
  it("refuses a non addr-spec in every address field", () => {
    for (const f of ["from", "sender", "to", "cc", "bcc", "replyTo"]) {
      for (const e of ["a@b.test (x@y.test)", " a@b.test", "a@b.test ", "a@b.test>", "a b@c.test", "A@b.test ", "no-at"]) {
        expect(checkEmailCreate(base({ [f]: [{ email: e }] })), `${f} ${JSON.stringify(e)}`).toBe("invalid");
      }
    }
  });
});

describe("checkEmailCreate: body part strings", () => {
  it("accepts what the web client sends", () => {
    expect(checkEmailCreate(part({ name: "a b.pdf", disposition: "attachment" }))).toBe("ok");
    expect(checkEmailCreate(part({ type: "text/html", disposition: "inline", cid: "img1@x.test", charset: "utf-8", language: ["en", "it-IT"] }))).toBe("ok");
    expect(checkEmailCreate(part({ disposition: null }))).toBe("ok");
  });
  it("refuses MIME parameter injection and malformed values", () => {
    const bad: Record<string, unknown>[] = [
      { type: "multipart/mixed; boundary=XYZ" }, { type: "text/plain;charset=x" }, { type: "text" }, { type: "a/b/c" }, { type: "a/b c" },
      { disposition: 'attachment; filename="a.pdf"; x' }, { disposition: "Attachment" }, { disposition: "form-data" },
      { charset: 'utf-8"; x=' }, { charset: "x".repeat(41) }, { charset: "a b" },
      { cid: "a b" }, { cid: "<a@b>" }, { location: "x y" },
      { language: ["en US"] }, { language: ["e;n"] }, { language: [""] },
    ];
    for (const p of bad) expect(checkEmailCreate(part(p)), JSON.stringify(p)).toBe("invalid");
  });
});
