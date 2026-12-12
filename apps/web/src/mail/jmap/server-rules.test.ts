// Client mirrors of two gateway rules: strict addr-spec and bare media type. See docs/API_MAIL.md.
import { describe, expect, it } from "vitest";
import { bareMediaType } from "./builders";
import { isValidEmail } from "../compose/model";

describe("bareMediaType", () => {
  it("keeps a bare type and lower-cases it", () => {
    expect(bareMediaType("application/pdf")).toBe("application/pdf");
    expect(bareMediaType("Image/PNG")).toBe("image/png");
  });
  it("drops parameters", () => {
    expect(bareMediaType("text/plain;charset=utf-8")).toBe("text/plain");
    expect(bareMediaType("multipart/mixed; boundary=XYZ")).toBe("multipart/mixed");
  });
  it("falls back to octet-stream when empty or malformed", () => {
    for (const t of [undefined, "", "pdf", "a/b/c", "text/ plain", "x/y\r\nFrom: e@v.example", "a".repeat(130) + "/b"]) {
      expect(bareMediaType(t)).toBe("application/octet-stream");
    }
  });
});

describe("isValidEmail mirrors the server addr-spec", () => {
  it("accepts normal addresses", () => {
    expect(isValidEmail("me@pm.test")).toBe(true);
    expect(isValidEmail("first.last+tag@sub.example.com")).toBe(true);
  });
  it("rejects dot-atom violations the server refuses", () => {
    for (const e of [".a@x.com", "a.@x.com", "a..b@x.com", `${"a".repeat(65)}@x.com`, "a@x.com.", "a b@x.com", "a@@x.com"]) {
      expect(isValidEmail(e), e).toBe(false);
    }
  });
});
