// Static guards (no stack needed): the dev-only Stalwart abuse-ban exemption cannot reach production files, and migration 0002 stays
// additive. Pure file reads.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { schema } from "@pm/database";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (...p: string[]) => readFileSync(path.join(ROOT, ...p), "utf8");

describe("static guards", () => {
  it("production files never mention the dev abuse-ban exemption or the unban helper", () => {
    const dir = path.join(ROOT, "infrastructure", "production");
    const files = readdirSync(dir);
    expect(files).toEqual(expect.arrayContaining(["bootstrap-prod.mjs", "compose.yaml", "run-bootstrap.sh", "README.md"]));
    for (const f of files) {
      const text = readFileSync(path.join(dir, f), "utf8");
      // README may say "must NOT"; code and compose must not contain the mechanism at all.
      if (f === "README.md") continue;
      expect(text, f).not.toMatch(/x:AllowedIp|x:BlockedIp|\bAllowedIp\b|\bBlockedIp\b|ensureDevAllowedIps|unban|172\.18\.0\.1|abuse-ban/);
    }
  });

  it("bootstrap-prod.mjs imports only stalwart/common.mjs and stalwart/jmap-client.mjs, and the documented deploy bundle ships only those two", () => {
    const imports = [...read("infrastructure", "production", "bootstrap-prod.mjs").matchAll(/from\s+"(\.[^"]+)"/g)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["../stalwart/common.mjs", "../stalwart/jmap-client.mjs"]);
    const readme = read("infrastructure", "production", "README.md");
    const shipped = [...readme.matchAll(/\bstalwart\/([\w.-]+\.mjs)/g)].map((m) => m[1]);
    expect(new Set(shipped)).toEqual(new Set(["common.mjs", "jmap-client.mjs"]));
    expect(readme).not.toMatch(/bootstrap\.mjs\b(?!-)/); // the dev bootstrap is not part of the bundle
  });

  it("the exemption lives only in the dev bootstrap, not in the shared helper that production imports", () => {
    expect(read("infrastructure", "stalwart", "common.mjs")).not.toMatch(/AllowedIp|ensureDevAllowedIps/);
    expect(read("infrastructure", "stalwart", "jmap-client.mjs")).not.toMatch(/AllowedIp/);
    expect(read("infrastructure", "stalwart", "bootstrap.mjs")).toMatch(/ensureDevAllowedIps/);
    expect(read("infrastructure", "README.md")).toMatch(/Production must not have this/i);
  });

  it("migration 0002 is one additive, nullable column and the journal is strictly increasing", () => {
    const sql = read("packages", "database", "migrations", "0002_rate_limit_ticket.sql").trim();
    expect(sql).toBe('ALTER TABLE "rate_limits" ADD COLUMN "ticket" text;');
    const journal = JSON.parse(read("packages", "database", "migrations", "meta", "_journal.json")) as { entries: { idx: number; when: number; tag: string }[] };
    const whens = journal.entries.map((e) => e.when);
    expect(whens).toEqual([...whens].sort((a, b) => a - b));
    expect(new Set(whens).size).toBe(whens.length);
    expect(journal.entries.map((e) => e.tag)).toContain("0002_rate_limit_ticket"); // later migrations may follow; 0002 itself never changes
    expect(schema.rateLimits.ticket.notNull, "legacy rows have no ticket").toBe(false);
  });

  it("Worker observability stays off (LG-02)", () => {
    expect(read("wrangler.jsonc")).toMatch(/"observability":\s*\{\s*"enabled":\s*false\s*\}/);
  });
});
