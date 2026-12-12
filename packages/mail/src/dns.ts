// DNS records a domain needs (from Stalwart's zone data plus our own MX/SPF/DMARC/MTA-STS/TLS-RPT defaults) and the
// DNS-over-HTTPS check for public domains. Pure and fetch-only (Workers compatible); the fetch is injectable for tests.
import { StalwartError } from "./errors.js";
import type { FetchLike } from "./http.js";

export type DnsPurpose = "mx" | "spf" | "dkim" | "dmarc" | "mta-sts" | "tls-rpt";
export type DnsRecordType = "MX" | "TXT" | "CNAME";

export interface DnsRecord {
  type: DnsRecordType;
  /** Fully qualified host without the trailing dot, lower-case. */
  host: string;
  /** Record data. TXT: the unquoted, concatenated text. MX: `<preference> <host>`. */
  value: string;
  ttl: number;
  purpose: DnsPurpose;
}

export type VerificationMode = "local" | "public";

const LOCAL_TLDS: ReadonlySet<string> = new Set(["test", "localhost", "invalid", "example", "local", "internal", "lan"]);

/** Reserved/private names never resolve publicly, so they are verified by simulation only. */
export function verificationModeFor(domainName: string): VerificationMode {
  const name = domainName.toLowerCase();
  const tld = name.slice(name.lastIndexOf(".") + 1);
  return LOCAL_TLDS.has(tld) || name.endsWith(".home.arpa") ? "local" : "public";
}

// ---------------------------------------------------------------------------------------------------------------
// Zone file parsing

function logicalLines(text: string): string[] {
  const lines: string[] = [];
  let cur = "";
  let inQuote = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inQuote) {
      cur += ch;
      if (ch === "\\") cur += text[++i] ?? "";
      else if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      cur += ch;
    } else if (ch === ";") {
      while (i < text.length && text[i] !== "\n") i++;
      i--;
    } else if (ch === "(") {
      depth++;
      cur += " ";
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      cur += " ";
    } else if (ch === "\n") {
      if (depth > 0) cur += " ";
      else {
        lines.push(cur);
        cur = "";
      }
    } else if (ch !== "\r") cur += ch;
  }
  lines.push(cur);
  return lines.filter((l) => l.trim() !== "");
}

function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inQuote = false;
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (inQuote) {
      if (ch === "\\") cur += line[++i] ?? "";
      else if (ch === '"') inQuote = false;
      else cur += ch;
    } else if (ch === '"') {
      inQuote = true;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur !== "") tokens.push(cur);
      cur = "";
      started = false;
    } else cur += ch;
  }
  if (started || cur !== "") tokens.push(cur);
  return tokens;
}

const stripDot = (s: string): string => s.replace(/\.$/, "").toLowerCase();

interface RawRecord {
  host: string;
  type: string;
  ttl: number;
  rdata: string[];
}

function parseZone(zone: string): RawRecord[] {
  const out: RawRecord[] = [];
  for (const line of logicalLines(zone)) {
    const tokens = tokenize(line);
    const name = tokens.shift();
    if (name === undefined) continue;
    let ttl = 3600;
    if (tokens[0] !== undefined && /^\d+$/.test(tokens[0])) ttl = Number(tokens.shift());
    if (tokens[0]?.toUpperCase() === "IN") tokens.shift();
    const type = tokens.shift()?.toUpperCase();
    if (!type) continue;
    out.push({ host: stripDot(name), type, ttl, rdata: tokens });
  }
  return out;
}

const hash32 = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return String(h);
};

export interface DomainDnsRecords {
  records: DnsRecord[];
  /** False while Stalwart has not generated DKIM keys (or no MX host is known) yet: publish nothing partial yet. */
  complete: boolean;
}

/** Selects the six record kinds we show and fills in the ones Stalwart's zone did not provide. */
export function buildDomainDnsRecords(domainName: string, zone: string | null): DomainDnsRecords {
  const domain = domainName.toLowerCase();
  const records: DnsRecord[] = [];
  let mailHost: string | null = null;

  for (const r of parseZone(zone ?? "")) {
    const txt = r.type === "TXT" ? r.rdata.join("") : "";
    if (r.type === "MX" && r.host === domain && r.rdata.length >= 2) {
      records.push({ type: "MX", host: r.host, value: `${r.rdata[0]} ${stripDot(r.rdata[1] as string)}`, ttl: r.ttl, purpose: "mx" });
    } else if (r.type === "TXT" && r.host === domain && /^v=spf1(\s|$)/i.test(txt)) {
      records.push({ type: "TXT", host: r.host, value: txt, ttl: r.ttl, purpose: "spf" });
    } else if (r.type === "TXT" && r.host.includes("._domainkey.")) {
      records.push({ type: "TXT", host: r.host, value: txt, ttl: r.ttl, purpose: "dkim" });
    } else if (r.type === "TXT" && r.host === `_dmarc.${domain}`) {
      records.push({ type: "TXT", host: r.host, value: txt, ttl: r.ttl, purpose: "dmarc" });
    } else if (r.type === "TXT" && r.host === `_mta-sts.${domain}`) {
      records.push({ type: "TXT", host: r.host, value: txt, ttl: r.ttl, purpose: "mta-sts" });
    } else if (r.type === "CNAME" && r.host === `mta-sts.${domain}` && r.rdata[0]) {
      records.push({ type: "CNAME", host: r.host, value: stripDot(r.rdata[0]), ttl: r.ttl, purpose: "mta-sts" });
    } else if (r.type === "TXT" && r.host === `_smtp._tls.${domain}`) {
      records.push({ type: "TXT", host: r.host, value: txt, ttl: r.ttl, purpose: "tls-rpt" });
    }
    if (mailHost === null && r.type === "CNAME" && r.rdata[0]) mailHost = stripDot(r.rdata[0]);
    if (mailHost === null && r.type === "SRV" && r.rdata[3]) mailHost = stripDot(r.rdata[3]);
  }

  const has = (purpose: DnsPurpose): boolean => records.some((r) => r.purpose === purpose);
  if (!has("mx") && mailHost) records.push({ type: "MX", host: domain, value: `10 ${mailHost}`, ttl: 3600, purpose: "mx" });
  if (!has("spf")) records.push({ type: "TXT", host: domain, value: "v=spf1 mx -all", ttl: 3600, purpose: "spf" });
  if (!has("dmarc")) {
    records.push({ type: "TXT", host: `_dmarc.${domain}`, value: `v=DMARC1; p=quarantine; rua=mailto:postmaster@${domain}`, ttl: 3600, purpose: "dmarc" });
  }
  if (!records.some((r) => r.purpose === "mta-sts" && r.type === "TXT")) {
    records.push({ type: "TXT", host: `_mta-sts.${domain}`, value: `v=STSv1; id=${hash32(domain)}`, ttl: 3600, purpose: "mta-sts" });
  }
  if (!has("tls-rpt")) {
    records.push({ type: "TXT", host: `_smtp._tls.${domain}`, value: `v=TLSRPTv1; rua=mailto:postmaster@${domain}`, ttl: 3600, purpose: "tls-rpt" });
  }

  return { records, complete: has("mx") && has("dkim") };
}

// ---------------------------------------------------------------------------------------------------------------
// DNS-over-HTTPS verification (public mode)

export const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";

export type RecordStatus = "ok" | "missing" | "mismatch" | "error";

export interface RecordCheck {
  type: DnsRecordType;
  host: string;
  purpose: DnsPurpose;
  status: RecordStatus;
  expected: string;
  /** What DNS returned for that host and type (truncated). */
  found: string[];
}

const QTYPE: Record<DnsRecordType, number> = { MX: 15, TXT: 16, CNAME: 5 };

function txtData(data: string): string {
  const chunks = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => (m[1] as string).replace(/\\(.)/g, "$1"));
  return chunks.length > 0 ? chunks.join("") : data;
}

const squash = (s: string): string => s.replace(/\s+/g, "");

async function lookup(doh: FetchLike, host: string, type: DnsRecordType): Promise<string[]> {
  const url = `${DOH_ENDPOINT}?name=${encodeURIComponent(host)}&type=${type}`;
  const res = await doh(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(5000), redirect: "manual" });
  if (res.status !== 200) throw new StalwartError("http_error", `DNS-over-HTTPS returned HTTP ${res.status}`, { status: res.status });
  const json = (await res.json()) as { Status?: number; Answer?: { type?: number; data?: string }[] };
  if (json.Status === 3) return []; // NXDOMAIN
  if (json.Status !== 0) throw new StalwartError("invalid_response", "DNS-over-HTTPS query failed");
  return (json.Answer ?? [])
    .filter((a) => a.type === QTYPE[type] && typeof a.data === "string")
    .map((a) => (type === "TXT" ? txtData(a.data as string) : (a.data as string)));
}

function judge(record: DnsRecord, found: string[]): RecordStatus {
  if (found.length === 0) return "missing";
  switch (record.type) {
    case "MX": {
      const want = record.value.split(/\s+/)[1]?.toLowerCase() ?? "";
      return found.some((f) => stripDot(f.split(/\s+/)[1] ?? "") === want) ? "ok" : "mismatch";
    }
    case "CNAME":
      return found.some((f) => stripDot(f) === record.value.toLowerCase()) ? "ok" : "mismatch";
    case "TXT": {
      if (found.some((f) => squash(f) === squash(record.value))) return "ok";
      // DMARC, MTA-STS and TLS-RPT are free to differ in policy; the tag only has to be present.
      const tag = /^v=[A-Za-z0-9]+/.exec(record.value)?.[0]?.toLowerCase();
      const tagged = tag ? found.some((f) => f.toLowerCase().startsWith(tag)) : false;
      if (tagged && (record.purpose === "dmarc" || record.purpose === "mta-sts" || record.purpose === "tls-rpt")) return "ok";
      return tagged ? "mismatch" : "missing";
    }
  }
}

export interface VerifyResult {
  checks: RecordCheck[];
  /** True when every MX, SPF and DKIM record is published as expected. */
  verified: boolean;
}

/** Checks each record through DNS-over-HTTPS. A failing lookup is reported per record, never thrown. */
export async function verifyRecordsViaDoh(records: readonly DnsRecord[], doh: FetchLike): Promise<VerifyResult> {
  const checks = await Promise.all(
    records.map(async (r): Promise<RecordCheck> => {
      try {
        const found = await lookup(doh, r.host, r.type);
        return { type: r.type, host: r.host, purpose: r.purpose, status: judge(r, found), expected: r.value, found: found.slice(0, 5).map((f) => f.slice(0, 300)) };
      } catch {
        return { type: r.type, host: r.host, purpose: r.purpose, status: "error", expected: r.value, found: [] };
      }
    }),
  );
  const required = checks.filter((c) => c.purpose === "mx" || c.purpose === "spf" || c.purpose === "dkim");
  return { checks, verified: required.some((c) => c.purpose === "mx") && required.some((c) => c.purpose === "dkim") && required.every((c) => c.status === "ok") };
}
