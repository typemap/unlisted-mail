import { describe, expect, it } from "vitest";
import { filterMsgIds, isValidMsgId } from "./msgId";

describe("isValidMsgId", () => {
  it("accepts id-left@id-right", () => {
    expect(isValidMsgId("abc.123@mail.example")).toBe(true);
    expect(isValidMsgId("a+b=c$d@[127.0.0.1]")).toBe(true);
    expect(isValidMsgId(`${"a".repeat(125)}@${"b".repeat(124)}`)).toBe(true); // 250 chars
  });
  it("rejects a missing @ or an empty side", () => {
    expect(isValidMsgId("no-at-sign")).toBe(false);
    expect(isValidMsgId("@right")).toBe(false);
    expect(isValidMsgId("left@")).toBe(false);
    expect(isValidMsgId("")).toBe(false);
  });
  it("rejects whitespace", () => {
    expect(isValidMsgId("a b@c")).toBe(false);
    expect(isValidMsgId("a@c ")).toBe(false);
    expect(isValidMsgId("a@c\t")).toBe(false);
  });
  it("rejects angle brackets", () => {
    expect(isValidMsgId("<a@b>")).toBe(false);
    expect(isValidMsgId("a<@b")).toBe(false);
    expect(isValidMsgId("a@b>")).toBe(false);
  });
  it("rejects non-ASCII", () => {
    expect(isValidMsgId("é@example.test")).toBe(false);
    expect(isValidMsgId("a@exämple.test")).toBe(false);
  });
  it("rejects control characters", () => {
    expect(isValidMsgId("a\r\nBcc: x@y@z")).toBe(false);
    expect(isValidMsgId("a\x00@b")).toBe(false);
    expect(isValidMsgId("a@b\x7f")).toBe(false);
  });
  it("rejects more than 250 characters", () => {
    expect(isValidMsgId(`${"a".repeat(126)}@${"b".repeat(124)}`)).toBe(false); // 251
  });
  it("rejects a second @", () => {
    expect(isValidMsgId("a@b@c")).toBe(false);
    expect(isValidMsgId("a@@b")).toBe(false);
  });
  it("rejects non-strings", () => {
    expect(isValidMsgId(null)).toBe(false);
    expect(isValidMsgId(42)).toBe(false);
  });
});

describe("filterMsgIds", () => {
  it("drops invalid items and keeps order", () => {
    expect(filterMsgIds(["a@b", "<c@d>", "e", "f@g"])).toEqual(["a@b", "f@g"]);
    expect(filterMsgIds(null)).toEqual([]);
  });
});
