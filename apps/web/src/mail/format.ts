const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const dayYearFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** List timestamp: time today, day and month this year, day month year before that. */
export function formatListTime(ts: number, now = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return timeFmt.format(d);
  if (d.getFullYear() === n.getFullYear()) return dayFmt.format(d);
  return dayYearFmt.format(d);
}

export function formatFullDate(iso: string): string {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? fullFmt.format(new Date(t)) : iso;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** Subject prefix handling for replies and forwards. */
export function prefixSubject(subject: string, prefix: "Re" | "Fwd"): string {
  const re = prefix === "Re" ? /^\s*(re|aw|sv)\s*:\s*/i : /^\s*(fwd?|wg|tr)\s*:\s*/i;
  return re.test(subject) ? subject.replace(re, `${prefix}: `) : `${prefix}: ${subject}`.trim();
}
