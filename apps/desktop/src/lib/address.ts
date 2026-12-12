import type { Address } from "../ipc/types";

const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/;

export function isValidEmail(s: string): boolean {
  return s.length <= 254 && EMAIL.test(s);
}

/** Parses "Name <a@b.c>", "a@b.c" or a bare token. Returns the address even if invalid so it can be shown as an error chip. */
export function parseAddress(raw: string): Address {
  const t = raw.trim().replace(/^mailto:/i, "");
  const m = /^(.*?)<([^>]*)>$/.exec(t);
  if (m) {
    const name = (m[1] ?? "").trim().replace(/^"|"$/g, "").trim();
    return { name: name || null, email: (m[2] ?? "").trim() };
  }
  return { name: null, email: t };
}

/** Splits pasted text on commas/semicolons/newlines (not inside quotes or angle brackets). */
export function splitAddresses(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = false;
  let angle = false;
  for (const ch of text) {
    if (ch === '"') quote = !quote;
    if (!quote) {
      if (ch === "<") angle = true;
      if (ch === ">") angle = false;
    }
    if (!quote && !angle && (ch === "," || ch === ";" || ch === "\n")) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function sameEmail(a: Address, b: Address): boolean {
  return a.email.toLowerCase() === b.email.toLowerCase();
}
