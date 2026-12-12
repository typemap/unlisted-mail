import { describe, expect, it } from "vitest";
import { isAddrSpec, parseMailboxHeaderValue } from "./addr-spec.js";

describe("isAddrSpec", () => {
  it("accepts plain addresses", () => {
    for (const a of ["a@b.test", "first.last+tag@sub.example.com", "A@B.TEST", "x_y@xn--bcher-kva.example", "o'neil@example.org", "a@localhost"]) expect(isAddrSpec(a), a).toBe(true);
  });
  it("refuses everything that is not exactly an addr-spec", () => {
    const bad = [
      "a@b.test (ceo@evil.example)", " a@b.test", "a@b.test ", "a@b.test>", "<a@b.test>", "a@b.test (x)", "a b@c.test", "a@b@c.test", "a@@c.test", "@c.test", "a@",
      ".a@c.test", "a.@c.test", "a..b@c.test", "a@-c.test", "a@c-.test", "a@c..test", "a@c.test.", "a,b@c.test", "a;b@c.test", "a:b@c.test", 'a"b@c.test', "a\\b@c.test",
      "a(b)@c.test", "é@c.test", "a@bé.test", "a@c.test\n", `${"x".repeat(65)}@c.test`, `a@${"x".repeat(64)}.test`, `a@${"x.".repeat(130)}test`, "",
    ];
    for (const a of bad) expect(isAddrSpec(a), JSON.stringify(a)).toBe(false);
    expect(isAddrSpec(undefined)).toBe(false);
  });
});

describe("parseMailboxHeaderValue", () => {
  it("accepts <addr>, name <addr>, quoted and encoded-word names and lower-cases the address", () => {
    for (const v of [" <A@b.test>", " Jane Doe <a@b.test>", ' "Doe, Jane" <a@b.test>', " =?utf-8?Q?J=C3=BCrgen?= <a@b.test>", " =?utf-8?B?SsO8cmdlbg==?= <a@b.test>"]) {
      expect(parseMailboxHeaderValue(v), v).toBe("a@b.test");
    }
  });
  it("refuses comments, a second <...>, bare addresses, trailing text and controls", () => {
    for (const v of [" a@b.test", " <a@b.test> junk", " <a@b.test (x)>", " <a@b.test>>", " <a@b.test>, <c@d.test>", ' "x <c@d.test>" <a@b.test>', " <c@d.test> <a@b.test>", " Jane (ceo) <a@b.test>", " <a@b.test>\u0001", " "]) {
      expect(parseMailboxHeaderValue(v), JSON.stringify(v)).toBeNull();
    }
  });
});
