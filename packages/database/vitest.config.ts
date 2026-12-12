import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Values are never printed. DATABASE_URL comes from the gitignored root .dev.vars (the Worker's file);
// DATABASE_URL_DIRECT (migrations/tests only, never the Worker) comes from infrastructure/.secrets/dev-admin.env.
function load(relative: string): Record<string, string | undefined> {
  const file = fileURLToPath(new URL(relative, import.meta.url));
  return existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
}
const workerVars = load("../../.dev.vars");
const adminVars = load("../../infrastructure/.secrets/dev-admin.env");
const env: Record<string, string> = {};
for (const key of ["DATABASE_URL", "DATABASE_URL_DIRECT"]) {
  const value = process.env[key] ?? adminVars[key] ?? workerVars[key];
  if (value) env[key] = value;
}

// Database tests create and delete rows: never against a production-tagged database (see src/guard.ts).
if (process.env["PM_ENV"]?.toLowerCase() === "production" || Object.values(env).some((u) => u.toLowerCase().includes("application_name=pm-production"))) {
  throw new Error("Refusing to run database tests: the database is tagged production.");
}

export default defineConfig({
  test: { name: "database", env, testTimeout: 30_000, hookTimeout: 30_000 },
});
