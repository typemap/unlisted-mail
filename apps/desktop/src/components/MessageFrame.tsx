import { useEffect, useMemo, useRef } from "react";
import { usingMock } from "../ipc/client";

/**
 * Browser preview only (mock backend, not under test): the real webview emits `link_requested` for popups, which a plain
 * browser cannot. The mock's own demo HTML is trusted, so the preview frame gets a tiny click shim that posts the URL up.
 * Never active in the Tauri app or with real mail.
 */
const PREVIEW_SHIM = () => usingMock() && import.meta.env.MODE !== "test";
const SHIM_SCRIPT = `document.addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(a){e.preventDefault();parent.postMessage({unlistedLink:a.href},"*")}});`;

/** CSP carried inside the frame document: nothing loads except inline styles, data: images, and https images after consent. */
export function frameCsp(allowRemoteImages: boolean, shim = false): string {
  return [
    "default-src 'none'",
    `img-src data: blob:${allowRemoteImages ? " https:" : ""}`,
    "style-src 'unsafe-inline'",
    ...(shim ? ["script-src 'unsafe-inline'"] : []),
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

const BASE_CSS = `
html{color-scheme:light}
body{margin:0;padding:18px 22px 32px;background:#fff;color:#16181d;font:14px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow-wrap:anywhere;word-break:break-word}
img{max-width:100%;height:auto}
img[data-blocked]{background:#eceef2}
table{max-width:100%}
pre{white-space:pre-wrap}
blockquote{margin:8px 0;padding:0 0 0 12px;border-left:2px solid #c5cad3;color:#4a5160}
a{color:#1d4f9f}
`;

/** `bodyHtml` must be the sanitized HTML from the engine (Rust). It is placed in a sandboxed srcdoc, never in this document. */
export function buildFrameDocument(bodyHtml: string, allowRemoteImages: boolean, shim = false): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${frameCsp(allowRemoteImages, shim)}">` +
    `<meta name="referrer" content="no-referrer"><style>${BASE_CSS}</style>${shim ? `<script>${SHIM_SCRIPT}</script>` : ""}</head><body>${bodyHtml}</body></html>`
  );
}

/**
 * The only place mail HTML is rendered. Sandbox: no scripts and an opaque origin (no allow-scripts, no allow-same-origin).
 * allow-popups lets a link click request a new window; the engine denies it and emits `link_requested`, and the UI
 * confirms before calling `open_external`.
 */
export function MessageFrame({ html, allowRemoteImages, title, onLink }: { html: string; allowRemoteImages: boolean; title: string; onLink?: (url: string) => void }) {
  const shim = PREVIEW_SHIM();
  const doc = useMemo(() => buildFrameDocument(html, allowRemoteImages, shim), [html, allowRemoteImages, shim]);
  const ref = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (!shim || !onLink) return;
    const on = (e: MessageEvent) => {
      const d = e.data as { unlistedLink?: unknown } | null;
      if (e.source === ref.current?.contentWindow && d && typeof d.unlistedLink === "string") onLink(d.unlistedLink);
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [shim, onLink]);
  return (
    <iframe
      ref={ref}
      title={title}
      sandbox={shim ? "allow-scripts" : "allow-popups allow-popups-to-escape-sandbox"}
      srcDoc={doc}
      referrerPolicy="no-referrer"
      className="block h-full w-full rounded-[12px] border-0 bg-white"
    />
  );
}
