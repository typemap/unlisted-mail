import { describe, expect, it } from "vitest";
import { GATEWAY_HEADER, isUsableGatewaySecret, withGatewayHeader } from "./gateway-fetch.js";

const SECRET = "g".repeat(43);

describe("withGatewayHeader", () => {
  it("adds the header to every call and keeps the caller's own headers (object, Headers, tuple array)", async () => {
    const seen: Headers[] = [];
    const base = async (_: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return new Response("ok");
    };
    const f = withGatewayHeader(base, SECRET);
    expect(f).toBeDefined();
    await f?.("https://mx.example/jmap/", { headers: { authorization: "Bearer k" } });
    await f?.("https://mx.example/jmap/", { headers: new Headers({ authorization: "Bearer k" }) });
    await f?.("https://mx.example/jmap/", { headers: [["authorization", "Bearer k"]] });
    await f?.("https://mx.example/jmap/session");
    expect(seen).toHaveLength(4);
    for (const h of seen) expect(h.get(GATEWAY_HEADER)).toBe(SECRET);
    for (const h of seen.slice(0, 3)) expect(h.get("authorization")).toBe("Bearer k");
  });

  it("a caller cannot override the secret with its own header, and the other init fields survive", async () => {
    let got: RequestInit | undefined;
    const f = withGatewayHeader(async (_: string, init?: RequestInit) => ((got = init), new Response("ok")), SECRET);
    await f?.("https://x/", { method: "POST", body: "{}", redirect: "error", headers: { "x-pm-gateway": "attacker" } });
    expect(new Headers(got?.headers).get(GATEWAY_HEADER)).toBe(SECRET);
    expect(got?.method).toBe("POST");
    expect(got?.redirect).toBe("error");
  });

  it("without a secret the base fetch is returned unchanged (local development)", () => {
    const base = async () => new Response("ok");
    expect(withGatewayHeader(base, undefined)).toBe(base);
    expect(withGatewayHeader(undefined, "")).toBeUndefined();
  });

  it("accepts only printable ASCII secrets of at least 32 characters", () => {
    expect(isUsableGatewaySecret(SECRET)).toBe(true);
    expect(isUsableGatewaySecret("short")).toBe(false);
    expect(isUsableGatewaySecret(`${"a".repeat(40)} b`)).toBe(false);
    expect(isUsableGatewaySecret(`${"a".repeat(40)}\n`)).toBe(false);
  });
});
