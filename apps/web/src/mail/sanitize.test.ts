import { describe, expect, it } from "vitest";
import {
  buildFrameDocument,
  frameCsp,
  interstitialHref,
  linkTextMismatch,
  linkifyText,
  sanitizeCss,
  sanitizeDeclarations,
  sanitizeEmailHtml,
} from "./sanitize";

const BASE = "https://mail.example";
const clean = (html: string, allow = false) => sanitizeEmailHtml(html, { linkBase: BASE, allowRemoteImages: allow });

describe("sanitizeEmailHtml: malicious corpus", () => {
  it("removes script elements and their content", () => {
    const r = clean('<p>hi</p><script>alert(1)</script><SCRIPT SRC="//evil/x.js"></SCRIPT>');
    expect(r.html).not.toMatch(/script/i);
    expect(r.html).not.toContain("alert");
    expect(r.html).toContain("hi");
  });

  it("removes event handler attributes", () => {
    const r = clean('<img src="data:image/png;base64,AAAA" onerror="alert(1)" onload="x()"><div onclick="x()" onmouseover="y()">a</div><a href="https://a.example" onfocus="z()">l</a>');
    expect(r.html).not.toMatch(/\son\w+=/i);
  });

  it("neutralises javascript:, vbscript: and data:text/html links", () => {
    const r = clean(
      '<a href="javascript:alert(1)">a</a><a href="  JaVaScRiPt:alert(1)">b</a><a href="vbscript:x">c</a><a href="data:text/html,<script>alert(1)</script>">d</a><a href="&#106;avascript:alert(1)">e</a>',
    );
    expect(r.html).not.toMatch(/javascript|vbscript|data:text/i);
    expect(r.links).toHaveLength(0);
  });

  it("drops SVG (and the script inside it) and MathML", () => {
    const r = clean('<svg onload="alert(1)"><script>alert(2)</script><circle r="5"/></svg><math><mi>x</mi></math><p>ok</p>');
    expect(r.html).not.toMatch(/<svg|<math|alert|<circle/i);
    expect(r.html).toContain("ok");
  });

  it("removes meta refresh, base, link and title", () => {
    const r = clean('<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/"><link rel="stylesheet" href="https://evil.example/a.css"><title>t</title><p>x</p>');
    expect(r.html).not.toMatch(/<meta|<base|<link|<title|refresh/i);
  });

  it("removes forms, inputs, iframes, objects and embeds", () => {
    const r = clean(
      '<form action="https://evil.example" method="post"><input name="pw" type="password"><button>go</button></form><iframe src="https://evil.example"></iframe><object data="x.swf"></object><embed src="x.swf"><p>after</p>',
    );
    expect(r.html).not.toMatch(/<form|<input|<button|<iframe|<object|<embed|action=/i);
    expect(r.html).toContain("after");
  });

  it("strips CSS url(), @import, expression() and fixed positioning from <style> and style attributes", () => {
    const r = clean(
      '<style>@import url(https://evil.example/a.css); .a{background:url(https://evil.example/b.png);color:red} .b{width:expression(alert(1));position:fixed;top:0} @font-face{font-family:x;src:url(https://evil.example/f.woff)}</style><div class="a" style="background-image:url(\'https://evil.example/c.png\');color:blue;position:sticky">x</div>',
    );
    expect(r.html).not.toMatch(/url\s*\(|@import|expression|@font-face|fixed|sticky|evil\.example/i);
    expect(r.html).toContain("color:red");
    expect(r.html).toContain("color:blue");
  });

  it("is not fooled by CSS escapes or comments hiding url()", () => {
    const css = sanitizeCss(".a{background:u\\72l(https://evil.example/x.png)} .b{background:ur/**/l(https://evil.example/y)} .c{color:green}");
    expect(css).not.toMatch(/evil/);
    expect(css).toContain("color:green");
  });

  it("keeps @media blocks but drops other at-rules", () => {
    const css = sanitizeCss("@media (max-width:600px){.a{color:red}} @keyframes x{from{opacity:0}} @font-face{font-family:y}");
    expect(css).toContain("@media (max-width:600px)");
    expect(css).not.toMatch(/keyframes|font-face/);
  });

  it("drops dangerous declarations individually", () => {
    expect(sanitizeDeclarations("color:red;behavior:url(x.htc);-moz-binding:url(x);width:10px")).toBe("color:red;width:10px");
    expect(sanitizeDeclarations("position:FIXED")).toBe("position:static");
  });

  it("blocks remote images by default and counts tracking pixels", () => {
    const r = clean(
      '<img src="https://tracker.example/o.gif?u=1" width="1" height="1"><img src="https://cdn.example/b.png" width="500" height="100" alt="Banner"><img src="http://insecure.example/c.png">',
    );
    expect(r.html).not.toMatch(/tracker\.example|cdn\.example|insecure\.example|src=/);
    expect(r.remoteImages).toBe(3);
    expect(r.blockedRemoteImages).toBe(3);
    expect(r.trackingPixels).toBe(1);
    expect(r.html).toContain(">Banner<"); // the alt text survives as plain text in an inert box
  });

  it("keeps https images only after consent, never http, and adds no-referrer", () => {
    const r = clean('<img src="https://cdn.example/b.png"><img src="http://insecure.example/c.png">', true);
    expect(r.html).toContain("https://cdn.example/b.png");
    expect(r.html).toContain('referrerpolicy="no-referrer"');
    expect(r.html).not.toContain("insecure.example");
    expect(r.blockedRemoteImages).toBe(1);
  });

  it("removes srcset, background attributes and picture/source/video/audio", () => {
    const r = clean(
      '<table background="https://evil.example/bg.png"><tr><td background="https://evil.example/bg2.png">x</td></tr></table><img srcset="https://evil.example/a.png 2x" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><picture><source srcset="https://evil.example/s.png"></picture><video src="https://evil.example/v.mp4"></video>',
    );
    expect(r.html).not.toMatch(/evil\.example|srcset|background=|<video|<source|<picture/i);
  });

  it("keeps an embedded inline raster image and resolves cid: images from the supplied map only", () => {
    const px = "data:image/png;base64,iVBORw0KGgo=";
    const r = sanitizeEmailHtml(`<img src="${px}"><img src="cid:logo@x"><img src="cid:other">`, {
      linkBase: BASE,
      cidImages: { "logo@x": px },
    });
    expect(r.html.match(/src="data:image\/png/g)).toHaveLength(2);
    expect(r.html).not.toContain("cid:");
  });

  it("refuses non-raster data: images", () => {
    const r = clean('<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="><img src="data:text/html;base64,PHNjcmlwdD4=">');
    expect(r.html).not.toMatch(/data:/);
  });

  it("rewrites links to the interstitial with noopener noreferrer and records the real target", () => {
    const r = clean('<a href="https://example.com/path?a=1&b=2">Click</a><a href="mailto:a@b.test">mail</a>');
    expect(r.links.map((l) => l.href)).toEqual(["https://example.com/path?a=1&b=2", "mailto:a@b.test"]);
    expect(r.html).toContain(`href="${BASE}/#/open?u=`);
    expect(r.html).toContain('rel="noopener noreferrer nofollow"');
    expect(r.html).toContain('target="_blank"');
    expect(r.html).not.toContain('href="https://example.com');
  });

  it("flags links whose visible text names a different host", () => {
    const r = clean('<a href="https://evil.example/login">https://bank.example/login</a><a href="https://bank.example/">www.bank.example</a><a href="https://x.example/">Read more</a>');
    expect(r.links.map((l) => l.mismatch)).toEqual([true, false, false]);
    expect(linkTextMismatch("bank.example", "https://evil.example")).toBe(true);
    expect(linkTextMismatch("Click here", "https://evil.example")).toBe(false);
  });

  it("survives mutation-XSS style nesting", () => {
    const r = clean('<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript><math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">');
    expect(r.html).not.toMatch(/onerror/i);
  });

  it("returns an empty document for empty input", () => {
    expect(clean("").html).toBe("");
  });
});

describe("frame document", () => {
  it("starts with a restrictive CSP that blocks images until consent", () => {
    const doc = buildFrameDocument("<p>x</p>", false);
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain("img-src data: blob:;");
    expect(doc).not.toContain("https:");
    expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<p>x</p>"));
  });
  it("relaxes only img-src after consent", () => {
    const csp = frameCsp(true);
    expect(csp).toContain("img-src data: blob: https:");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).not.toMatch(/script-src|connect-src|frame-src/);
  });
});

describe("links and plain text", () => {
  it("builds an interstitial url that carries the target as data", () => {
    expect(interstitialHref("https://m.example/", "https://a.example/?q=1&r=2")).toBe(
      "https://m.example/#/open?u=https%3A%2F%2Fa.example%2F%3Fq%3D1%26r%3D2",
    );
  });
  it("linkifies plain text without including trailing punctuation", () => {
    const segs = linkifyText("See https://a.example/x, and (https://b.example/y).");
    expect(segs.filter((s) => s.href).map((s) => s.href)).toEqual(["https://a.example/x", "https://b.example/y"]);
    expect(segs.map((s) => s.text).join("")).toBe("See https://a.example/x, and (https://b.example/y).");
  });
  it("never produces a link for javascript: text", () => {
    expect(linkifyText("javascript:alert(1)").some((s) => s.href)).toBe(false);
  });
});
