import type { Account, Address } from "../ipc/types";

export function displayName(a: Address | undefined): string {
  if (!a) return "(unknown)";
  return a.name?.trim() || a.email;
}

export function addressList(list: Address[]): string {
  return list.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(", ");
}

export function initials(a: Address | undefined): string {
  const n = displayName(a).replace(/[<>"]/g, "").trim();
  const parts = n.split(/[\s._@-]+/).filter(Boolean);
  const first = parts[0]?.[0] ?? "?";
  const second = parts.length > 1 ? parts[parts.length - 1]?.[0] : "";
  return (first + (second ?? "")).toUpperCase();
}

const timeFmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
const dayFmt = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short" });
const yearFmt = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric" });
const longFmt = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** List timestamp: time today, "Mon 08" style within a week would be noise; day + month afterwards. */
export function listTime(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return timeFmt.format(d);
  if (d.getFullYear() === n.getFullYear()) return dayFmt.format(d);
  return yearFmt.format(d);
}

export function fullTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : longFmt.format(d);
}

export function relativeSync(iso: string | null, now = Date.now()): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/** "45 seconds", "12 minutes", "1 hour 2 minutes": a wait a person can read (never "1385:31"). Minutes round up. */
export function humanDuration(totalSeconds: number): string {
  const s = Math.max(1, Math.ceil(totalSeconds));
  if (s < 60) return plural(s, "second");
  const mins = Math.ceil(s / 60);
  if (mins < 60) return plural(mins, "minute");
  const h = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest === 0 ? plural(h, "hour") : `${plural(h, "hour")} ${plural(rest, "minute")}`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function accountLabel(a: Account): string {
  return a.email;
}

export function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
