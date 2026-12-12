import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";

// Tauri dev server contract: port 1420, strictPort. Bound to 127.0.0.1 (set the Tauri devUrl to http://127.0.0.1:1420).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome105", // WebView2
    // The app CSP has font-src 'self' (no data:): never inline fonts as base64.
    assetsInlineLimit: (file: string) => (/\.(woff2?|ttf|otf)$/.test(file) ? false : undefined),
  },
  server: { host: "127.0.0.1", port: 1420, strictPort: true },
  test: {
    name: "@pm/desktop",
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    css: false,
    testTimeout: 15_000,
  },
});
