import { useState } from "react";
import { Copy, Warning } from "@phosphor-icons/react";
import { Button } from "../../components/ui";

const MAX_LEN = 2000;

/** Parses `#/open?u=<url>` (see interstitialHref). Only http(s) and mailto are ever offered. */
export function parseInterstitial(hash: string): { target: URL } | null {
  const m = /^#\/open\?(.*)$/.exec(hash);
  if (!m) return null;
  const raw = new URLSearchParams(m[1]).get("u");
  if (!raw || raw.length > MAX_LEN) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:" && url.protocol !== "mailto:") return null;
    return { target: url };
  } catch {
    return null;
  }
}

/** Bidi marks/overrides/isolates, C0/C1 controls, DEL, zero-width and line/paragraph separators. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** Makes invisible/reordering characters visible as `\uXXXX` so they cannot disguise the address. */
export function escapeUnsafe(s: string): string {
  return s.replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
}

/** RFC 3492 punycode decoder (display only). Returns null on malformed input. */
function punycodeDecode(input: string): string | null {
  const base = 36;
  const tMin = 1;
  const tMax = 26;
  const skew = 38;
  const damp = 700;
  const out: number[] = [];
  const d = input.lastIndexOf("-");
  for (let j = 0; j < Math.max(d, 0); j++) {
    const c = input.charCodeAt(j);
    if (c >= 0x80) return null;
    out.push(c);
  }
  let n = 128;
  let bias = 72;
  let i = 0;
  const adapt = (delta0: number, num: number, first: boolean): number => {
    let delta = first ? Math.floor(delta0 / damp) : delta0 >> 1;
    delta += Math.floor(delta / num);
    let k = 0;
    while (delta > ((base - tMin) * tMax) >> 1) {
      delta = Math.floor(delta / (base - tMin));
      k += base;
    }
    return k + Math.floor(((base - tMin + 1) * delta) / (delta + skew));
  };
  let idx = d > 0 ? d + 1 : 0;
  while (idx < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (idx >= input.length) return null;
      const c = input.charCodeAt(idx++);
      const digit = c - 48 < 10 ? c - 22 : c - 65 < 26 ? c - 65 : c - 97 < 26 ? c - 97 : base;
      if (digit >= base) return null;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    const len = out.length + 1;
    bias = adapt(i - oldi, len, oldi === 0);
    n += Math.floor(i / len);
    i %= len;
    if (n > 0x10ffff) return null;
    out.splice(i++, 0, n);
  }
  try {
    return String.fromCodePoint(...out);
  } catch {
    return null;
  }
}

export interface TargetView {
  scheme: string;
  /** Host (or mailto address), escaped for display. For IDN hosts this is the Unicode form. */
  host: string;
  /** ASCII (punycode) hostname, only when the host is an IDN. */
  asciiHost: string | null;
  rest: string;
  http: boolean;
}

/** Builds the display model. Never throws; returns null for input that cannot be shown safely (e.g. `mailto:%zz`). */
export function describeTarget(u: URL): TargetView | null {
  try {
    if (u.protocol === "mailto:") {
      const host = decodeURIComponent(u.pathname);
      const rest = u.search ? decodeURIComponent(u.search) : "";
      return { scheme: "mailto:", host: escapeUnsafe(host), asciiHost: null, rest: escapeUnsafe(rest), http: false };
    }
    const labels = u.hostname.split(".");
    const idn = labels.some((l) => l.toLowerCase().startsWith("xn--"));
    const host = idn
      ? labels.map((l) => (l.toLowerCase().startsWith("xn--") ? (punycodeDecode(l.slice(4).toLowerCase()) ?? "\uFFFD") : l)).join(".")
      : u.hostname;
    const rest = `${u.port ? `:${u.port}` : ""}${u.pathname}${u.search}${u.hash}`;
    return {
      scheme: `${u.protocol}//`,
      host: escapeUnsafe(host),
      asciiHost: idn ? escapeUnsafe(u.hostname) : null,
      rest: escapeUnsafe(rest),
      http: u.protocol === "http:",
    };
  } catch {
    return null;
  }
}

export const isInterstitialHash = (hash: string): boolean => hash.startsWith("#/open");

/**
 * Standalone page opened from a message link. It shows the real destination and loads nothing from it:
 * the destination is requested only when the user presses "Open link" (SECURITY.md RN-05).
 */
export function LinkInterstitial({ hash }: { hash: string }) {
  const parsed = parseInterstitial(hash);
  const [copied, setCopied] = useState(false);

  const view = parsed ? describeTarget(parsed.target) : null;

  if (!parsed || !view) {
    return (
      <main className="m-2.5 grid h-[calc(100%-20px)] place-items-center rounded-[18px] bg-app px-5 shadow-[inset_0_0_0_1px_hsl(218_30%_85%/0.06)]">
        <div className="w-full max-w-[26rem]">
          <h1 className="m-0 mb-1 text-xl font-semibold tracking-tight">This link cannot be opened</h1>
          <p className="m-0 mb-4 text-sm text-fg-2">The address is invalid, missing, too long, or uses a type of link that is not allowed.</p>
          <a href={import.meta.env.BASE_URL} className="text-sm text-fg underline underline-offset-2">
            Go to Mail
          </a>
        </div>
      </main>
    );
  }

  const u = parsed.target;

  return (
    <main className="m-2.5 grid h-[calc(100%-20px)] place-items-center rounded-[18px] bg-app px-5 shadow-[inset_0_0_0_1px_hsl(218_30%_85%/0.06)]">
      <div className="w-full max-w-[34rem]">
        <h1 className="m-0 mb-1 text-xl font-semibold tracking-tight">Leave Mail?</h1>
        <p className="m-0 mb-4 text-sm text-fg-2">
          A message contains a link to the address below. Nothing has been loaded from it. Check it carefully; mail can disguise where a link goes.
        </p>

        <p className="m-0 break-all rounded-[12px] border border-line-strong bg-surface px-3 py-2.5 font-mono text-sm" data-testid="link-target">
          <span className="text-fg-3">{view.scheme}</span>
          <strong className="font-semibold text-fg">{view.host}</strong>
          <span className="text-fg-3">{view.rest}</span>
        </p>

        {view.asciiHost && (
          <p role="note" className="m-0 mt-2 flex items-start gap-1.5 text-xs text-sec-transport">
            <Warning size={14} weight="bold" aria-hidden="true" className="mt-px shrink-0" />
            <span>
              This domain uses international characters. Its real ASCII (punycode) name is{" "}
              <code className="break-all font-mono text-fg" data-testid="link-ascii-host">
                {view.asciiHost}
              </code>
              . Such domains can imitate well-known sites.
            </span>
          </p>
        )}
        {view.http && (
          <p role="note" className="m-0 mt-2 flex items-start gap-1.5 text-xs text-sec-transport">
            <Warning size={14} weight="bold" aria-hidden="true" className="mt-px shrink-0" />
            This address is not encrypted (http). Anything you type there can be read on the way.
          </p>
        )}

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <a
            href={import.meta.env.BASE_URL}
            className="inline-flex h-9 items-center justify-center rounded-[10px] border border-line-strong px-3 text-sm font-medium text-fg hover:bg-hover"
          >
            Go back to Mail
          </a>
          <a
            href={u.href}
            rel="noopener noreferrer nofollow"
            referrerPolicy="no-referrer"
            className="inline-flex h-8 items-center justify-center rounded-md border border-transparent bg-accent px-3 text-sm font-medium text-accent-fg hover:bg-accent-hover"
          >
            Open link
          </a>
          <Button
            variant="ghost"
            onClick={() => {
              void navigator.clipboard?.writeText(u.href).then(() => setCopied(true));
            }}
          >
            <Copy size={14} aria-hidden="true" />
            {copied ? "Copied" : "Copy address"}
          </Button>
        </div>
      </div>
    </main>
  );
}
