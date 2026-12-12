import { defineConfig } from "drizzle-kit";

// Env is loaded by the package scripts (root .dev.vars, then infrastructure/.secrets/dev-admin.env for DATABASE_URL_DIRECT).
// Migrations use the DIRECT (non-pooled) connection. `generate` does not need it.
const url = process.env["DATABASE_URL_DIRECT"];

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./migrations",
  ...(url ? { dbCredentials: { url } } : {}),
  strict: true,
});
