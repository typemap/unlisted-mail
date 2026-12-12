import { useMemo } from "react";
import { buildFrameDocument, sanitizeEmailHtml } from "../sanitize";
import type { SanitizeResult } from "../sanitize";

export interface FrameContent {
  doc: string;
  result: SanitizeResult;
}

/** Sanitizes untrusted HTML and wraps it in the frame document. Pure; the sandbox itself lives in MessageFrame. */
export function useFrameContent(
  html: string,
  allowRemoteImages: boolean,
  cidImages: Readonly<Record<string, string>> | undefined,
): FrameContent {
  return useMemo(() => {
    const result = sanitizeEmailHtml(html, {
      allowRemoteImages,
      linkBase: window.location.origin,
      ...(cidImages ? { cidImages } : {}),
    });
    return { doc: buildFrameDocument(result.html, allowRemoteImages), result };
  }, [html, allowRemoteImages, cidImages]);
}

/**
 * The only place untrusted mail HTML is rendered. Isolation, in order of importance:
 *  1. sandbox without allow-scripts and without allow-same-origin: no script runs, the frame has an opaque origin.
 *     allow-popups (+ escape) exists only so interstitial links can open a normal tab (F-14); it grants no script.
 *  2. srcdoc carrying its own CSP meta (default-src 'none'; img-src data: blob: [https: after consent]).
 *  3. the sanitizer (DOMPurify allowlist, CSS filtering) already removed what the CSP would block.
 */
export function MessageFrame({ doc, title }: { doc: string; title: string }) {
  return (
    <iframe
      title={title}
      sandbox="allow-popups allow-popups-to-escape-sandbox"
      srcDoc={doc}
      referrerPolicy="no-referrer"
      className="block h-full w-full rounded-[12px] border-0 bg-white"
    />
  );
}
