// Client-IP keying of the public registration limits (pure, no database).
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { clientIp, normalizeClientIp } from "../auth/request.js";
import type { AppEnv } from "../env.js";

const probe = new Hono<AppEnv>().get("/ip", (c) => c.json({ ip: clientIp(c) }));
const ipOf = async (h: Record<string, string>): Promise<string | null> => ((await (await probe.request("/ip", { headers: h })).json()) as { ip: string | null }).ip;

describe("registration clientIp", () => {
  it("returns null when the header is absent", async () => {
    expect(await ipOf({})).toBeNull();
  });

  // Every address of one IPv6 /64 (a single home connection owns 2^64 of them) must share one per-IP budget.
  it("maps IPv6 addresses of the same /64 to one limiter key", async () => {
    const a = await ipOf({ "CF-Connecting-IP": "2001:db8:1:2::1" });
    const b = await ipOf({ "CF-Connecting-IP": "2001:db8:1:2:ffff:ffff:ffff:ffff" });
    expect(a).toBe(b);
    expect(a).toBe("2001:db8:1:2::/64");
  });
});

describe("normalizeClientIp", () => {
  it("keeps IPv4 and rejects malformed IPv4", () => {
    expect(normalizeClientIp("203.0.113.5")).toBe("203.0.113.5");
    expect(normalizeClientIp(" 203.0.113.5 ")).toBe("203.0.113.5");
    for (const bad of ["", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4", "1..2.3", "abc", "1.2.3.4/8"]) expect(normalizeClientIp(bad)).toBeNull();
  });

  it("maps IPv4-mapped IPv6 to the IPv4 in every spelling", () => {
    expect(normalizeClientIp("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(normalizeClientIp("::FFFF:203.0.113.5")).toBe("203.0.113.5");
    expect(normalizeClientIp("::ffff:cb00:7105")).toBe("203.0.113.5");
    expect(normalizeClientIp("0:0:0:0:0:ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(normalizeClientIp("0000:0000:0000:0000:0000:ffff:cb00:7105")).toBe("203.0.113.5");
  });

  it("reduces any IPv6 address to a canonical lower-case compressed /64", () => {
    expect(normalizeClientIp("2001:DB8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(normalizeClientIp("2001:0db8:0001:0002:0000:0000:0000:0001")).toBe("2001:db8:1:2::/64");
    expect(normalizeClientIp("2001:db8::1")).toBe("2001:db8::/64");
    expect(normalizeClientIp("2001:db8:0:0:5::1")).toBe("2001:db8::/64");
    expect(normalizeClientIp("2001:db8:0:1:2::")).toBe("2001:db8:0:1::/64");
    expect(normalizeClientIp("2001:db8:1:0:2:3:4:5")).toBe("2001:db8:1::/64");
    expect(normalizeClientIp("1:0:0:2::3")).toBe("1:0:0:2::/64");
    expect(normalizeClientIp("::1")).toBe("::/64");
    expect(normalizeClientIp("::")).toBe("::/64");
    expect(normalizeClientIp("fe80::1")).toBe("fe80::/64");
    expect(normalizeClientIp("64:ff9b::203.0.113.5")).toBe("64:ff9b::/64");
  });

  it("separates different /64 prefixes", () => {
    expect(normalizeClientIp("2001:db8:1:2::1")).not.toBe(normalizeClientIp("2001:db8:1:3::1"));
  });

  it("rejects malformed IPv6", () => {
    for (const bad of [":::", "1::2::3", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "12345::1", "g::1", ":1:2:3:4:5:6:7", "1:2:3:4:5:6:7::8:9", "::ffff:999.1.1.1", "2001:db8::1%eth0", "1:2:3:4:5:6:7:8::"]) {
      expect(normalizeClientIp(bad)).toBeNull();
    }
  });
});

describe("registration quota", () => {
  it("defaults to 250 MiB and ignores invalid or out-of-range values", async () => {
    const { registrationQuotaBytes } = await import("../mail/context.js");
    expect(registrationQuotaBytes({})).toBe(262_144_000);
    expect(registrationQuotaBytes({ REGISTRATION_QUOTA_BYTES: "104857600" })).toBe(104_857_600);
    for (const bad of ["abc", "-1", "0", "1.5", "999999999999999", "", "10"]) expect(registrationQuotaBytes({ REGISTRATION_QUOTA_BYTES: bad })).toBe(262_144_000);
  });
});
