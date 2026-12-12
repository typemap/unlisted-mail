import { describe, expect, it } from "vitest";
import { buildDomainDnsRecords, verificationModeFor, verifyRecordsViaDoh } from "./dns.js";
import type { FetchLike } from "./http.js";

// Shape of the zone text Stalwart 1.x returns in `dnsZoneFile` (multi-line TXT in parentheses, SRV and CNAME extras).
const ZONE = `v1-ed25519-20261212._domainkey.alpha.test. IN TXT "v=DKIM1; k=ed25519; h=sha256; p=LjEtyDsipUPCC/QiRx1TAOxfHFjWhPaDzlpQo9LL6zY="
v1-rsa-20261212._domainkey.alpha.test. IN TXT (
    "v=DKIM1; k=rsa; h=sha256; p=AAAA"
    "BBBB"
)
alpha.test. IN TXT "v=spf1 mx -all"
alpha.test. IN MX 10 mail.localhost.
_dmarc.alpha.test. IN TXT "v=DMARC1; p=reject; rua=mailto:postmaster@alpha.test"
_imaps._tcp.alpha.test. IN SRV 0 1 993 mail.localhost.
mta-sts.alpha.test. IN CNAME mail.localhost.
_mta-sts.alpha.test. IN TXT "v=STSv1; id=12616112893290268038"
_smtp._tls.alpha.test. IN TXT "v=TLSRPTv1; rua=mailto:postmaster@alpha.test"
autoconfig.alpha.test. IN CNAME mail.localhost.
; a comment line with "quotes"
`;

describe("buildDomainDnsRecords", () => {
  it("selects MX, SPF, DKIM, DMARC, MTA-STS and TLS-RPT from Stalwart's zone and ignores the rest", () => {
    const { records, complete } = buildDomainDnsRecords("ALPHA.test", ZONE);
    expect(complete).toBe(true);
    expect(records.map((r) => r.purpose).sort()).toEqual(["dkim", "dkim", "dmarc", "mta-sts", "mta-sts", "mx", "spf", "tls-rpt"]);
    expect(records.find((r) => r.purpose === "mx")).toEqual({ type: "MX", host: "alpha.test", value: "10 mail.localhost", ttl: 3600, purpose: "mx" });
    expect(records.find((r) => r.type === "CNAME")).toMatchObject({ host: "mta-sts.alpha.test", value: "mail.localhost" });
    // Multi-chunk TXT inside parentheses is joined without separators.
    expect(records.find((r) => r.host.startsWith("v1-rsa"))?.value).toBe("v=DKIM1; k=rsa; h=sha256; p=AAAABBBB");
    expect(records.find((r) => r.purpose === "dmarc")?.value).toContain("p=reject");
  });

  it("fills in SPF, DMARC, MTA-STS and TLS-RPT when the zone has none, and flags the result incomplete without DKIM/MX", () => {
    const { records, complete } = buildDomainDnsRecords("example.test", null);
    expect(complete).toBe(false);
    expect(records.map((r) => r.purpose).sort()).toEqual(["dmarc", "mta-sts", "spf", "tls-rpt"]);
    expect(records.find((r) => r.purpose === "spf")?.value).toBe("v=spf1 mx -all");
    expect(records.find((r) => r.purpose === "tls-rpt")?.host).toBe("_smtp._tls.example.test");
  });

  it("derives the MX host from other zone targets when the MX line is missing", () => {
    const { records } = buildDomainDnsRecords("a.test", "_imaps._tcp.a.test. IN SRV 0 1 993 mx.host.example.\n");
    expect(records.find((r) => r.purpose === "mx")?.value).toBe("10 mx.host.example");
  });
});

describe("verificationModeFor", () => {
  it("treats reserved names as local and everything else as public", () => {
    for (const n of ["alpha.test", "a.b.localhost", "x.invalid", "x.example", "nas.home.arpa", "box.lan"]) expect(verificationModeFor(n), n).toBe("local");
    for (const n of ["unlistd.xyz", "example.com", "test.co.uk"]) expect(verificationModeFor(n), n).toBe("public");
  });
});

function doh(table: Record<string, string[]>, status = 200): { fetch: FetchLike; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: (input) => {
      urls.push(input);
      const u = new URL(input);
      const type = u.searchParams.get("type") as string;
      const answers = table[`${type}|${u.searchParams.get("name")}`] ?? [];
      const code = { MX: 15, TXT: 16, CNAME: 5 }[type];
      return Promise.resolve(new Response(JSON.stringify(answers.length ? { Status: 0, Answer: answers.map((data) => ({ type: code, data })) } : { Status: 3 }), { status }));
    },
  };
}

describe("verifyRecordsViaDoh", () => {
  const { records } = buildDomainDnsRecords("alpha.test", ZONE);
  const published = {
    "MX|alpha.test": ["10 mail.localhost."],
    "TXT|alpha.test": ['"v=spf1 mx -all"'],
    "TXT|v1-ed25519-20261212._domainkey.alpha.test": ['"v=DKIM1; k=ed25519; h=sha256; p=LjEtyDsipUPCC/QiRx1TAOxfHFjWhPaDzlpQo9LL6zY="'],
    "TXT|v1-rsa-20261212._domainkey.alpha.test": ['"v=DKIM1; k=rsa; h=sha256; p=AAAA""BBBB"'],
    "TXT|_dmarc.alpha.test": ['"v=DMARC1; p=none"'],
    "CNAME|mta-sts.alpha.test": ["mail.localhost."],
    "TXT|_mta-sts.alpha.test": ['"v=STSv1; id=1"'],
    "TXT|_smtp._tls.alpha.test": ['"v=TLSRPTv1; rua=mailto:x@y.z"'],
  };

  it("passes when everything is published (DMARC/MTA-STS/TLS-RPT may differ in policy; split TXT chunks are joined)", async () => {
    const { fetch, urls } = doh(published);
    const r = await verifyRecordsViaDoh(records, fetch);
    expect(r.checks.filter((c) => c.status !== "ok")).toEqual([]);
    expect(r.verified).toBe(true);
    expect(urls.every((u) => u.startsWith("https://cloudflare-dns.com/dns-query?name="))).toBe(true);
  });

  it("reports missing and mismatching records and does not verify", async () => {
    const { fetch } = doh({ ...published, "TXT|alpha.test": ['"v=spf1 +all"'], "MX|alpha.test": [] });
    const r = await verifyRecordsViaDoh(records, fetch);
    expect(r.verified).toBe(false);
    expect(r.checks.find((c) => c.purpose === "spf")?.status).toBe("mismatch");
    expect(r.checks.find((c) => c.purpose === "mx")?.status).toBe("missing");
  });

  it("turns lookup failures into per-record errors instead of throwing", async () => {
    const r = await verifyRecordsViaDoh(records, doh(published, 500).fetch);
    expect(r.verified).toBe(false);
    expect(r.checks.every((c) => c.status === "error")).toBe(true);
  });
});
