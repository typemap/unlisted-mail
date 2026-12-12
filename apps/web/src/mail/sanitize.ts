import DOMPurify from "dompurify";
import type { DOMPurify as DOMPurifyInstance } from "dompurify";

/**
 * Email HTML sanitizer (SECURITY.md RN-01..RN-05, ARCHITECTURE F-03/F-14).
 *
 * Layers, deliberately redundant: (1) DOMPurify with a strict tag/attribute allowlist, (2) our own URL and CSS
 * filtering in DOMPurify hooks, (3) the frame's own CSP and sandbox (see buildFrameDocument and MessageFrame).
 * Remote content is blocked by (2) and (3) independently; consent re-renders with a relaxed img-src only.
 */

const ALLOWED_TAGS = [
  "a", "abbr", "address", "article", "b", "big", "blockquote", "br", "caption", "center", "cite", "code", "col",
  "colgroup", "dd", "del", "details", "dfn", "div", "dl", "dt", "em", "figcaption", "figure", "font", "footer",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "i", "img", "ins", "kbd", "li", "mark", "ol", "p", "pre", "q",
  "s", "samp", "section", "small", "span", "strike", "strong", "style", "sub", "summary", "sup", "table", "tbody",
  "td", "tfoot", "th", "thead", "tr", "tt", "u", "ul", "var", "wbr",
];

const ALLOWED_ATTR = [
  "href", "src", "alt", "title", "width", "height", "align", "valign", "bgcolor", "border", "cellpadding",
  "cellspacing", "colspan", "rowspan", "color", "face", "size", "style", "class", "id", "dir", "lang", "nowrap",
  "span", "start", "type", "target", "rel", "referrerpolicy",
];

const FORBID_TAGS = [
  "script", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "input", "button", "select",
  "textarea", "option", "meta", "link", "base", "svg", "math", "video", "audio", "source", "track", "canvas",
  "template", "noscript", "title", "head", "portal", "dialog", "slot", "picture", "map", "area", "marquee",
];

const FORBID_ATTR = ["srcset", "sizes", "background", "poster", "action", "formaction", "ping", "xlink:href", "data", "lowsrc", "dynsrc"];

// DOMPurify applies this to every attribute value that is not on its URI-safe list, so it must also accept
// scheme-less values (width="1"). Values with any scheme other than http(s), mailto, cid or raster data: fail it.
// Hooks below narrow it again per element.
const ALLOWED_URI = /^(?:(?:https?|mailto|cid):|data:image\/(?:png|jpe?g|gif|webp);base64,|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

export interface LinkInfo {
  href: string;
  text: string;
  /** The visible text looks like a different address than the real target. */
  mismatch: boolean;
}

export interface SanitizeOptions {
  /** After explicit consent. Default false: every remote image is removed. */
  allowRemoteImages?: boolean;
  /** Origin used for the link interstitial, e.g. `https://mail.example`. */
  linkBase: string;
  /** cid -> data: URL for the message's own inline images (resolved by the caller from the blob store). */
  cidImages?: Readonly<Record<string, string>>;
}

export interface SanitizeResult {
  html: string;
  /** Remote images found (blocked or, after consent, allowed). */
  remoteImages: number;
  /** Remote images removed because consent was not given. */
  blockedRemoteImages: number;
  /** Tiny remote images (<= 2px) that are almost certainly trackers. */
  trackingPixels: number;
  links: LinkInfo[];
}

// ---------------------------------------------------------------------------------------------------------------
// CSS

const DANGEROUS_FN = /(?:url|image-set|-webkit-image-set|expression|element|cross-fade|paint|src|attr|env)\s*\(/i;
const DANGEROUS_VALUE = /javascript:|vbscript:|data:text|-moz-binding|behavior\s*:/i;
const BLOCKED_PROPS = new Set(["behavior", "-moz-binding", "-ms-behavior", "binding", "zoom-binding"]);

/** Splits at `sep` outside quotes and parentheses. */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let cur = "";
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** Filters a declaration list (a style attribute value or the body of a rule). */
export function sanitizeDeclarations(input: string): string {
  const kept: string[] = [];
  const body = input.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const raw of splitTop(body, ";")) {
    const decl = raw.trim();
    const colon = decl.indexOf(":");
    if (colon < 1) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    let value = decl.slice(colon + 1).trim();
    if (!/^[a-z-]+$/.test(prop) || BLOCKED_PROPS.has(prop)) continue;
    // CSS escapes (\72 = r) are the classic way to hide url( from filters: any declaration with one is dropped.
    if (value.includes("\\") || DANGEROUS_FN.test(value) || DANGEROUS_VALUE.test(value)) continue;
    if (prop === "position" && /fixed|sticky/i.test(value)) value = "static";
    kept.push(`${prop}:${value}`);
  }
  return kept.join(";");
}

function sanitizeRules(css: string, depth: number): string {
  const out: string[] = [];
  let i = 0;
  while (i < css.length) {
    // prelude: up to the next `{` or `;` outside quotes
    let j = i;
    let quote = "";
    while (j < css.length) {
      const ch = css.charAt(j);
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "{" || ch === ";") break;
      j++;
    }
    if (j >= css.length) break;
    const prelude = css.slice(i, j).trim();
    if (css.charAt(j) === ";") {
      i = j + 1; // statement at-rule (@import, @charset, @namespace): dropped
      continue;
    }
    // block: find the matching `}`
    let level = 1;
    let k = j + 1;
    quote = "";
    while (k < css.length && level > 0) {
      const ch = css.charAt(k);
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "{") level++;
      else if (ch === "}") level--;
      k++;
    }
    const body = css.slice(j + 1, level === 0 ? k - 1 : k);
    i = k;
    if (prelude.startsWith("@")) {
      // Only @media survives. @font-face, @keyframes, @supports, @page, @import and friends are dropped.
      if (/^@media\b/i.test(prelude) && depth < 2) {
        const inner = sanitizeRules(body, depth + 1);
        if (inner) out.push(`${prelude}{${inner}}`);
      }
      continue;
    }
    if (!prelude || prelude.includes("\\") || DANGEROUS_FN.test(prelude)) continue;
    const decls = sanitizeDeclarations(body);
    if (decls) out.push(`${prelude}{${decls}}`);
  }
  return out.join("\n");
}

/** Sanitizes the text of a <style> element: no url(), @import, expression(), fixed/sticky positioning, escapes. */
export function sanitizeCss(css: string): string {
  const flat = css
    .replace(/\/\*[\s\S]*?\*\//g, "") // comments
    .replace(/<!--|-->/g, "")
    .replace(/</g, "");
  return sanitizeRules(flat, 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Links

const SAFE_LINK = /^(?:https?:\/\/|mailto:)/i;

export function interstitialHref(base: string, target: string): string {
  return `${base.replace(/\/+$/, "")}/#/open?u=${encodeURIComponent(target)}`;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** The visible text claims to be an address (a URL or a bare domain) that is not the real destination. */
export function linkTextMismatch(text: string, href: string): boolean {
  const t = text.trim();
  if (!/^(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?:[/:?#]\S*)?$/i.test(t)) return false;
  const shown = hostOf(/^https?:/i.test(t) ? t : `https://${t}`);
  const real = hostOf(href);
  return !!shown && !!real && shown !== real;
}

// ---------------------------------------------------------------------------------------------------------------
// DOMPurify instance and hooks

interface RunContext {
  opts: SanitizeOptions;
  result: SanitizeResult;
}
let ctx: RunContext | null = null;
let purify: DOMPurifyInstance | null = null;

function instance(): DOMPurifyInstance {
  if (purify) return purify;
  const p = DOMPurify(window);
  p.addHook("uponSanitizeElement", (node, data) => {
    if (data.tagName === "style") {
      const clean = sanitizeCss(node.textContent ?? "");
      if (clean) node.textContent = clean;
      else node.parentNode?.removeChild(node);
    }
  });
  p.addHook("afterSanitizeAttributes", (node) => {
    if (!ctx) return;
    const { opts, result } = ctx;
    if (node.hasAttribute("style")) {
      const clean = sanitizeDeclarations(node.getAttribute("style") ?? "");
      if (clean) node.setAttribute("style", clean);
      else node.removeAttribute("style");
    }
    const tag = node.nodeName.toLowerCase();
    if (tag !== "a") {
      node.removeAttribute("target");
      node.removeAttribute("rel");
    }
    if (tag === "a") {
      const href = (node.getAttribute("href") ?? "").trim();
      if (SAFE_LINK.test(href) && href.length <= 1800) {
        const text = node.textContent ?? "";
        result.links.push({ href, text: text.trim().slice(0, 200), mismatch: linkTextMismatch(text, href) });
        node.setAttribute("href", interstitialHref(opts.linkBase, href));
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer nofollow");
        node.setAttribute("title", `Opens a confirmation first: ${href.slice(0, 120)}`);
      } else {
        node.removeAttribute("href");
        node.removeAttribute("target");
        node.removeAttribute("rel");
      }
    } else if (tag === "img") {
      const src = (node.getAttribute("src") ?? "").trim();
      const tiny = isTiny(node.getAttribute("width")) || isTiny(node.getAttribute("height"));
      if (/^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(src)) {
        // the message's own embedded image: stays
      } else if (/^cid:/i.test(src)) {
        const data = opts.cidImages?.[src.slice(4).replace(/^<|>$/g, "")];
        if (data && /^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(data)) node.setAttribute("src", data);
        else blockImage(node);
      } else if (/^https?:\/\//i.test(src)) {
        result.remoteImages++;
        if (tiny) result.trackingPixels++;
        if (opts.allowRemoteImages === true && /^https:\/\//i.test(src)) {
          node.setAttribute("referrerpolicy", "no-referrer");
          node.setAttribute("loading", "lazy");
        } else {
          result.blockedRemoteImages++;
          blockImage(node, tiny);
        }
      } else {
        blockImage(node);
      }
    }
  });
  purify = p;
  return p;
}

function isTiny(v: string | null): boolean {
  if (v === null) return false;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n <= 2;
}

/** A blocked image becomes an inert box with its alt text (no broken-image icon); a tracking pixel disappears. */
function blockImage(node: Element, tiny = false): void {
  const box = node.ownerDocument.createElement("span");
  if (tiny) {
    box.setAttribute("style", "display:none");
  } else {
    const w = Number.parseInt(node.getAttribute("width") ?? "", 10);
    const h = Number.parseInt(node.getAttribute("height") ?? "", 10);
    const size = `${Number.isFinite(w) && w > 0 ? `width:${Math.min(w, 2000)}px;` : ""}${Number.isFinite(h) && h > 0 ? `height:${Math.min(h, 2000)}px;` : ""}`;
    box.setAttribute(
      "style",
      `display:inline-block;box-sizing:border-box;max-width:100%;overflow:hidden;background:#eceef2;color:#5b6270;font:11px/1.3 system-ui,sans-serif;padding:4px 6px;${size}`,
    );
    box.textContent = node.getAttribute("alt") || "Image not loaded";
  }
  node.replaceWith(box);
}

export function sanitizeEmailHtml(input: string, opts: SanitizeOptions): SanitizeResult {
  const result: SanitizeResult = { html: "", remoteImages: 0, blockedRemoteImages: 0, trackingPixels: 0, links: [] };
  ctx = { opts, result };
  try {
    result.html = instance().sanitize(input, {
      ALLOWED_TAGS,
      ALLOWED_ATTR,
      FORBID_TAGS,
      FORBID_ATTR,
      ALLOWED_URI_REGEXP: ALLOWED_URI,
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      ALLOW_UNKNOWN_PROTOCOLS: false,
      ALLOW_SELF_CLOSE_IN_ATTR: false,
      FORCE_BODY: true,
      WHOLE_DOCUMENT: false,
      RETURN_DOM: false,
      RETURN_DOM_FRAGMENT: false,
    });
  } finally {
    ctx = null;
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Composer (outgoing) HTML: the editor is a contenteditable, so its markup is untrusted too (paste, drag, extensions).

const COMPOSER_TAGS = ["a", "b", "blockquote", "br", "div", "em", "i", "li", "ol", "p", "s", "span", "strike", "strong", "u", "ul"];

export function sanitizeComposerHtml(input: string): string {
  return instance().sanitize(input, {
    ALLOWED_TAGS: COMPOSER_TAGS,
    ALLOWED_ATTR: ["href"],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:)/i,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    RETURN_DOM: false,
    RETURN_DOM_FRAGMENT: false,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Frame document

export function frameCsp(allowRemoteImages: boolean): string {
  return [
    "default-src 'none'",
    `img-src data: blob:${allowRemoteImages ? " https:" : ""}`,
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

const FRAME_BASE_CSS = `
html{color-scheme:light}
body{margin:0;padding:16px 20px 28px;background:#fff;color:#16181d;font:14px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow-wrap:anywhere;word-break:break-word}
img{max-width:100%;height:auto}
img[data-blocked]{display:inline-block;min-width:24px;min-height:16px;background:#eceef2;color:#5b6270;font-size:11px;overflow:hidden}
table{max-width:100%}
pre{white-space:pre-wrap}
blockquote{margin:8px 0;padding:0 0 0 12px;border-left:2px solid #c5cad3;color:#4a5160}
a{color:#1d4f9f}
`;

/** The complete srcdoc for the sandboxed frame. `bodyHtml` must come from sanitizeEmailHtml. */
export function buildFrameDocument(bodyHtml: string, allowRemoteImages: boolean): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${frameCsp(allowRemoteImages)}">` +
    `<meta name="referrer" content="no-referrer">` +
    `<style>${FRAME_BASE_CSS}</style></head><body>${bodyHtml}</body></html>`
  );
}

/** Plain-text rendering of HTML for the fallback view (no markup survives). */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("style,script,head").forEach((n) => n.remove());
  doc.querySelectorAll("br").forEach((n) => n.replaceWith("\n"));
  doc.querySelectorAll("p,div,tr,li,h1,h2,h3,h4,h5,h6,blockquote").forEach((n) => n.append("\n"));
  return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

// ---------------------------------------------------------------------------------------------------------------
// Plain text

export type TextSegment = { text: string; href?: string };

/** Splits plain text into text and URL segments. URLs become links only through the interstitial path (RN-05, RN-08). */
export function linkifyText(text: string): TextSegment[] {
  const out: TextSegment[] = [];
  const re = /https?:\/\/[^\s<>"]+/gi;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    let url = m[0];
    const trail = /[.,;:!?)\]}'"]+$/.exec(url);
    if (trail) url = url.slice(0, url.length - trail[0].length);
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ text: url, href: url });
    last = start + url.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
