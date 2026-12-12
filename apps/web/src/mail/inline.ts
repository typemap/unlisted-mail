import { useEffect, useState } from "react";
import { fetchBlob } from "./jmap/client";
import type { MailDetail } from "./detail";

const MAX_INLINE = 20;
const MAX_BYTES = 3 * 1024 * 1024;

/** Raster formats only, decided from the bytes and never from the declared type or the file name (SVG is never inlined). */
export function sniffRaster(b: Uint8Array): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

function toDataUrl(bytes: Uint8Array, type: string): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return `data:${type};base64,${btoa(s)}`;
}

/** Resolves the message's own cid: images to data: URLs through the download route. Undefined until done. */
export function useInlineImages(detail: MailDetail | null): Readonly<Record<string, string>> | undefined {
  const [map, setMap] = useState<{ key: string; value: Record<string, string> } | null>(null);
  const key = detail?.summary.key ?? null;

  useEffect(() => {
    if (!detail || !detail.html || !/cid:/i.test(detail.html)) return;
    const wanted = detail.attachments
      .filter((a) => a.cid && a.size <= MAX_BYTES && /^image\//i.test(a.type) && !/svg/i.test(a.type))
      .slice(0, MAX_INLINE);
    if (!wanted.length) return;
    const ctl = new AbortController();
    void (async () => {
      const out: Record<string, string> = {};
      for (const a of wanted) {
        try {
          const blob = await fetchBlob(detail.summary.accountId, a.blobId, a.name, ctl.signal);
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const type = sniffRaster(bytes);
          if (type && a.cid) out[a.cid.replace(/^<|>$/g, "")] = toDataUrl(bytes, type);
        } catch {
          /* an image that cannot be fetched stays blocked */
        }
      }
      if (!ctl.signal.aborted) setMap({ key: detail.summary.key, value: out });
    })();
    return () => ctl.abort();
  }, [detail]);

  return map && map.key === key ? map.value : undefined;
}
