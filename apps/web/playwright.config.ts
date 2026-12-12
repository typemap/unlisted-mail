import { defineConfig } from "@playwright/test";

/**
 * Minimal e2e against the running dev stack (`pnpm dev`, wait for the READY line).
 * Uses the locally installed Edge so no browser download is needed.
 * Credentials come from E2E_LOGIN / E2E_PASSWORD (a throwaway admin created with `pnpm admin:create`).
 */
export default defineConfig({
  testDir: "./e2e",
  testMatch: "*.e2e.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  outputDir: "./test-results",
  reporter: [["list"]],
  use: {
    baseURL: process.env["E2E_BASE_URL"] ?? "http://127.0.0.1:5173",
    channel: process.env["E2E_CHANNEL"] ?? "msedge",
    trace: "off",
    colorScheme: process.env["E2E_SCHEME"] === "light" ? "light" : "dark",
  },
});
