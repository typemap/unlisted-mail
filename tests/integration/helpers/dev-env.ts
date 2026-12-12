// Loads the gitignored dev secret files into process.env (never overriding values already set, never printing them).
//  - root .dev.vars: the Worker's variables (DATABASE_URL, SESSION_SECRET, CREDENTIAL_WRAP_KEY, ...)
//  - infrastructure/.secrets/dev-admin.env: admin/test-only variables (DATABASE_URL_DIRECT for the admin CLI under test)
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { assertNotProduction } from "../../../packages/database/src/guard.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// Only the keys the auth tests need are copied; nothing else from the files reaches the test process.
const WANTED = new Set(["DATABASE_URL", "SESSION_SECRET", "CREDENTIAL_WRAP_KEY", "DATABASE_URL_DIRECT"]);

for (const file of [path.join(ROOT, ".dev.vars"), path.join(ROOT, "infrastructure", ".secrets", "dev-admin.env")]) {
  if (!existsSync(file)) continue;
  for (const [key, value] of Object.entries(parseEnv(readFileSync(file, "utf8")))) {
    if (WANTED.has(key) && value && process.env[key] === undefined) process.env[key] = value;
  }
}

// Tests create and delete rows: they must never run against a production-tagged database.
assertNotProduction("run the test suite", process.env["DATABASE_URL"], process.env["DATABASE_URL_DIRECT"]);
