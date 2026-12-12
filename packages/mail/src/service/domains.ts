import { count, eq } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import { pgErrorCode } from "@pm/auth";
import { isValidDomainName } from "../admin.js";
import { buildDomainDnsRecords, verificationModeFor, verifyRecordsViaDoh, type DnsRecord, type RecordCheck } from "../dns.js";
import { StalwartError } from "../errors.js";
import type { FetchLike } from "../http.js";
import { DEFAULT_MAX_DOMAINS, MailServiceError, type MailContext } from "./context.js";

const { domains } = schema;

type DomainRow = typeof domains.$inferSelect;

export interface DomainView {
  id: string;
  name: string;
  status: "pending" | "active" | "disabled";
  verificationMode: "local" | "public";
  catchAllEnabled: boolean;
  provisionStatus: "pending" | "active" | "failed" | "deleting";
  createdAt: string;
}

export const toDomainView = (r: DomainRow): DomainView => ({
  id: r.id,
  name: r.name,
  status: r.status,
  verificationMode: r.verificationMode,
  catchAllEnabled: r.catchAllEnabled,
  provisionStatus: r.provisionStatus,
  createdAt: r.createdAt.toISOString(),
});

export function normalizeDomainName(raw: string): string {
  const name = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!isValidDomainName(name)) throw new MailServiceError("invalid_input", "Invalid domain name");
  return name;
}

export async function listDomains(db: Db): Promise<DomainView[]> {
  const rows = await db.select().from(domains).orderBy(domains.name);
  return rows.map(toDomainView);
}

export async function findDomain(db: Db, id: string): Promise<DomainRow | undefined> {
  const [row] = await db.select().from(domains).where(eq(domains.id, id)).limit(1);
  return row;
}

async function failDomain(db: Db, id: string): Promise<void> {
  // Best effort: the original error is what the caller needs to see.
  await db.update(domains).set({ provisionStatus: "failed" }).where(eq(domains.id, id)).catch(() => undefined);
}

/**
 * Neon intent row (pending, idempotency key) -> Stalwart -> active/failed. Idempotent by name: a repeat returns the
 * existing domain, retrying the Stalwart step when an earlier attempt failed or was interrupted.
 */
export async function createDomain(ctx: MailContext, userId: string, rawName: string): Promise<{ domain: DomainView; created: boolean }> {
  const name = normalizeDomainName(rawName);
  const [existing] = await ctx.db.select().from(domains).where(eq(domains.name, name)).limit(1);
  let row = existing;
  let created = false;
  if (!row) {
    const [n] = await ctx.db.select({ n: count() }).from(domains).where(eq(domains.createdByUserId, userId));
    if ((n?.n ?? 0) >= (ctx.maxDomainsPerUser ?? DEFAULT_MAX_DOMAINS)) throw new MailServiceError("quota_exceeded", "Domain limit reached");
    try {
      const inserted = await ctx.db
        .insert(domains)
        .values({ name, verificationMode: verificationModeFor(name), idempotencyKey: `domain:${name}`, createdByUserId: userId })
        .returning();
      row = inserted[0];
      created = row !== undefined;
    } catch (e) {
      if (pgErrorCode(e) !== "23505") throw e;
      [row] = await ctx.db.select().from(domains).where(eq(domains.name, name)).limit(1); // lost a race: converge
    }
  }
  if (!row) throw new MailServiceError("upstream_unavailable", "Domain could not be recorded");
  if (row.provisionStatus === "active" && row.stalwartId) return { domain: toDomainView(row), created: false };

  try {
    const remote = await ctx.admin.createDomain(name);
    const [updated] = await ctx.db
      .update(domains)
      .set({ stalwartId: remote.id, provisionStatus: "active", status: row.verificationMode === "local" ? "active" : "pending" })
      .where(eq(domains.id, row.id))
      .returning();
    if (!updated) throw new MailServiceError("upstream_unavailable", "Domain could not be recorded");
    return { domain: toDomainView(updated), created };
  } catch (e) {
    if (e instanceof MailServiceError) throw e;
    await failDomain(ctx.db, row.id);
    if (e instanceof StalwartError) {
      // Ops log: our own error code/message only (no request data, no secrets).
      console.error(`[domains] createDomain failed: ${e.code}: ${e.message}`);
      throw new MailServiceError(e.code === "invalid_input" ? "invalid_input" : "upstream_unavailable", "The mail server could not create the domain");
    }
    throw e;
  }
}

export interface DomainDns {
  mode: "local" | "public";
  records: DnsRecord[];
  /** False while Stalwart is still generating the DKIM keys; poll again shortly. */
  complete: boolean;
}

async function loadDnsRecords(ctx: MailContext, domain: DomainRow): Promise<{ records: DnsRecord[]; complete: boolean }> {
  if (!domain.stalwartId || domain.provisionStatus !== "active") {
    throw new MailServiceError("domain_not_active", "The domain is not provisioned yet");
  }
  try {
    return buildDomainDnsRecords(domain.name, await ctx.admin.getDomainDnsZone(domain.stalwartId));
  } catch (e) {
    if (e instanceof StalwartError) throw new MailServiceError("upstream_unavailable", "The mail server is unavailable");
    throw e;
  }
}

export async function getDomainDns(ctx: MailContext, domain: DomainRow): Promise<DomainDns> {
  const { records, complete } = await loadDnsRecords(ctx, domain);
  return { mode: domain.verificationMode, records, complete };
}

export interface VerifyView {
  mode: "local" | "public";
  /** True for local-mode domains: nothing was looked up, the result is a simulation and proves nothing about real DNS. */
  simulated: boolean;
  verified: boolean;
  records: (Omit<RecordCheck, "status"> & { status: RecordCheck["status"] | "simulated" })[];
}

export async function verifyDomain(ctx: MailContext, domain: DomainRow, doh: FetchLike): Promise<VerifyView> {
  const { records } = await loadDnsRecords(ctx, domain);
  if (domain.verificationMode === "local") {
    // Reserved names (.test etc.) never resolve publicly. Say so explicitly instead of pretending a lookup happened.
    await ctx.db.update(domains).set({ status: "active" }).where(eq(domains.id, domain.id));
    return {
      mode: "local",
      simulated: true,
      verified: true,
      records: records.map((r) => ({ type: r.type, host: r.host, purpose: r.purpose, status: "simulated" as const, expected: r.value, found: [] })),
    };
  }
  const result = await verifyRecordsViaDoh(records, doh);
  if (result.verified && domain.status !== "active") {
    await ctx.db.update(domains).set({ status: "active" }).where(eq(domains.id, domain.id));
  }
  return { mode: "public", simulated: false, verified: result.verified, records: result.checks };
}
