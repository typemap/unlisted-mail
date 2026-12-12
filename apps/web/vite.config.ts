import { createHash } from "node:crypto";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/**
 * Dev-only CSP relaxations. The built index.html keeps the strict policy.
 *  - style-src 'unsafe-inline': Vite dev injects CSS through <style> elements.
 *  - connect-src ws://127.0.0.1:5173: Vite HMR websocket.
 *  - script-src hash: the React Fast Refresh preamble is an inline module script; allow only
 *    its exact content via a sha256 hash instead of 'unsafe-inline'.
 */
function devCsp(): Plugin {
  return {
    name: "pm-dev-csp",
    apply: "serve",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const inline = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map(
          (m) =>
            `'sha256-${createHash("sha256")
              .update(m[1] ?? "")
              .digest("base64")}'`,
        );
        const policy = [
          "default-src 'self'",
          `script-src 'self' ${inline.join(" ")}`.trim(),
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob: https:",
          "font-src 'self'",
          "connect-src 'self' ws://127.0.0.1:5173",
          "frame-src 'none'",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'self'",
        ].join("; ");
        return html.replace(
          /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")[^"]*(")/,
          `$1${policy}$2`,
        );
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), devCsp()],
  // CSP font-src is 'self' (no data:): never inline fonts as base64, whatever their size.
  build: { assetsInlineLimit: (file: string) => (/\.(woff2?|ttf|otf)$/.test(file) ? false : undefined) },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
    },
  },
  test: {
    name: "@pm/web",
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    css: false,
  },
});
