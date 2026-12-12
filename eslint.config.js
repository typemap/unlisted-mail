import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/dist-embed/**", "**/.wrangler/**", "pnpm-lock.yaml"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    // packages/auth runs in Workers: no Node built-ins in shipped code (tests may use them).
    files: ["packages/auth/src/**/*.ts"],
    ignores: ["packages/auth/src/**/*.test.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["node:*"], message: "packages/auth must stay Workers-compatible (Web APIs only)." }] }],
      "no-restricted-globals": ["error", { name: "Buffer", message: "Use Uint8Array (Workers-compatible)." }, { name: "process", message: "No process in Workers code." }],
    },
  },
);
