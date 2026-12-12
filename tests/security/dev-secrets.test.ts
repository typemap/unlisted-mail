// wrangler loads EVERY key of the root .dev.vars into the Worker environment, so that file must never
// hold an admin or test-only credential. Only key NAMES are read here; values are never read into a variable or printed.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function keyNames(file: string): string[] {
  if (!existsSync(file)) return [];
  const names: string[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m?.[1]) names.push(m[1]);
  }
  return names;
}

describe("dev secrets separation", () => {
  it("root .dev.vars (loaded into the Worker) has no admin/test-only key names", () => {
    const names = keyNames(path.join(ROOT, ".dev.vars"));
    const forbidden = names.filter(
      (n) => /ADMIN|TEST_MAILBOX|PASSWORD|DATABASE_URL_DIRECT|MAILBOX_ROLE_ID/i.test(n),
    );
    expect(forbidden).toEqual([]);
  });

  it(".env.example is tracked by git and documents both files", () => {
    const r = spawnSync("git", ["ls-files", ".env.example"], { cwd: ROOT, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(".env.example");
    const text = readFileSync(path.join(ROOT, ".env.example"), "utf8");
    expect(text).toContain("infrastructure/.secrets/dev-admin.env");
    for (const name of ["DATABASE_URL", "STALWART_ADMIN_PASSWORD", "STALWART_TEST_MAILBOX_PASSWORD"]) {
      expect(keyNames(path.join(ROOT, ".env.example"))).toContain(name);
    }
  });

  it("infrastructure/.secrets/ is gitignored", () => {
    const r = spawnSync("git", ["check-ignore", "-q", "infrastructure/.secrets/dev-admin.env"], { cwd: ROOT });
    expect(r.status).toBe(0);
  });
});
