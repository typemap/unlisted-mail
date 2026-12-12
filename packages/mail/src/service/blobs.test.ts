import { describe, expect, it } from "vitest";
import { downloadBlob, isSafePathSegment, type MailContext } from "../index.js";

describe("upstream download path", () => {
  it("accepts ordinary segments and refuses dot-only, dotted and separator-bearing ones", () => {
    for (const ok of ["blob1", "a.b", "Photo 1.png", "x-y_z~1"]) expect(isSafePathSegment(ok), ok).toBe(true);
    for (const bad of ["", ".", "..", "...", "a..b", "a/b", "a\\b", "x\u0000y"]) expect(isSafePathSegment(bad), JSON.stringify(bad)).toBe(false);
  });

  it("never builds an upstream URL that can leave /jmap/download/<account>/", async () => {
    const seen: string[] = [];
    const ctx = { stalwartUrl: "https://stalwart.invalid", fetch: (u: string) => (seen.push(u), Promise.resolve(new Response("x"))) } as unknown as MailContext;
    const account = { mailboxId: "m", stalwartAccountId: "acc1", key: "k" };
    for (const [blob, name] of [["..", "x"], [".", "."], ["a..b", "x"], ["x", ".."], ["x", "a/../b"], ["x", "%2e%2e"], ["x", "ok.txt"]] as const) {
      const res = await downloadBlob(ctx, account, blob, name);
      if (["..", ".", "a..b"].includes(blob)) expect(res.status, blob).toBe(404);
      else await res.arrayBuffer();
    }
    expect(seen).toHaveLength(4);
    for (const u of seen) expect(new URL(u).pathname.split("/").slice(0, 4).join("/"), u).toBe("/jmap/download/acc1");
    expect(new URL(seen[3] as string).pathname).toBe("/jmap/download/acc1/x/ok.txt");
  });
});
