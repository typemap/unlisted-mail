import { describe, expect, it } from "vitest";
import { findHeaderEnd, headerFromSenderOk, MAX_HEADER_BLOCK_BYTES, scanHeaderBlock, scanHeaderBlockValues } from "./header-scan.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const scan = (s: string) => scanHeaderBlock(enc(s));

describe("scanHeaderBlock", () => {
  it("accepts a normal block: one From, folded lines with TAB or space", () => {
    const r = scan("From: <a@x.test>\r\nTo: <b@x.test>,\r\n\t<c@x.test>\r\nSubject: hi\r\n there\r\n\r\nbody From: x\r\n");
    expect(r).toEqual({ malformed: false, fromCount: 1, senderCount: 0 });
    expect(headerFromSenderOk(r)).toBe(true);
  });

  it("only looks at the header block; From-looking lines in the body do not count", () => {
    expect(scan("From: <a@x.test>\r\n\r\nFrom: <evil@x.test>\r\n").fromCount).toBe(1);
  });

  it("counts From case-insensitively and with whitespace before the colon", () => {
    for (const second of ["FROM: <e@x.test>", "from : <e@x.test>", "From\t: <e@x.test>", "fRoM:<e@x.test>"]) {
      const r = scan(`From: <a@x.test>\r\n${second}\r\n\r\n`);
      expect(r.fromCount, second).toBe(2);
      expect(headerFromSenderOk(r)).toBe(false);
    }
  });

  it("requires exactly one From and at most one Sender", () => {
    expect(headerFromSenderOk(scan("Subject: x\r\n\r\n"))).toBe(false);
    expect(headerFromSenderOk(scan("From: <a@x.test>\r\nSender: <a@x.test>\r\n\r\n"))).toBe(true);
    expect(headerFromSenderOk(scan("From: <a@x.test>\r\nSender: <a@x.test>\r\nsender: <e@x.test>\r\n\r\n"))).toBe(false);
  });

  it("flags a bare CR as malformed and still counts the smuggled line", () => {
    const r = scan("From: <a@x.test>\r\nMessage-ID: <x@y>\rFrom: <e@x.test>\r\n\r\n");
    expect(r.malformed).toBe(true);
    expect(r.fromCount).toBe(2);
  });

  it("flags a bare LF, NUL, other C0, DEL, an orphan continuation and a line without a field name", () => {
    for (const block of ["From: <a@x.test>\nTo: <b@x.test>\r\n\r\n", "From: <a@x.test>\r\nX: a\0b\r\n\r\n", "From: <a@x.test>\r\nX: a\u0001b\r\n\r\n", "From: <a@x.test>\r\nX: a\u007fb\r\n\r\n", " orphan\r\nFrom: <a@x.test>\r\n\r\n", "From: <a@x.test>\r\nno colon here\r\n\r\n"]) {
      expect(scan(block).malformed, JSON.stringify(block)).toBe(true);
    }
  });

  it("flags an oversized header block", () => {
    expect(scanHeaderBlock(enc(`From: <a@x.test>\r\nX: ${"a".repeat(MAX_HEADER_BLOCK_BYTES)}\r\n\r\n`)).malformed).toBe(true);
  });

  it("findHeaderEnd finds the first empty line", () => {
    expect(findHeaderEnd(enc("A: b\r\n\r\nbody"))).toBe(6);
    expect(findHeaderEnd(enc("\r\nbody"))).toBe(0);
    expect(findHeaderEnd(enc("A: b\r\n"))).toBe(-1);
  });
});

describe("scanHeaderBlockValues and extra line breaks", () => {
  it("returns the unfolded From and Sender values", () => {
    const r = scanHeaderBlockValues(enc('From: "A B"\r\n <a@x.test>\r\nSender: <s@x.test>\r\nSubject: x\r\n\r\n'));
    expect(r.fromValues).toEqual([' "A B" <a@x.test>']);
    expect(r.senderValues).toEqual([" <s@x.test>"]);
  });
  it("flags U+0085, U+2028 and U+2029 as malformed", () => {
    for (const c of ["\u0085", " ", " "]) expect(scan(`From: <a@x.test>\r\nSubject: x${c}From: <e@x.test>\r\n\r\n`).malformed, JSON.stringify(c)).toBe(true);
  });
});
