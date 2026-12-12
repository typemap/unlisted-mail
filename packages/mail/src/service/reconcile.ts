// Reconciler (ARCH §3): compares Neon intent with Stalwart and reports drift. It repairs only the safe case of a missing
// Neon mapping (a Stalwart object that exists under the expected name but whose id was never recorded). It never deletes,
// never updates Stalwart, and never touches credentials. Also reports the provisioner's API keys (report only).
import { and, eq } from "drizzle-orm";
import { schema } from "@pm/database";
import { StalwartError } from "../errors.js";
import type { ApiKeyAudit, StalwartAccountInfo, StalwartDomainInfo } from "../admin.js";
import { MailServiceError, type MailContext } from "./context.js";

const { domains, mailboxes, aliases, credentials } = schema;

export type DriftKind =
  | "domain_not_provisioned"
  | "domain_missing_in_stalwart"
  | "domain_id_mismatch"
  | "domain_catch_all_mismatch"
  | "domain_unmanaged"
  | "mailbox_not_provisioned"
  | "mailbox_missing_in_stalwart"
  | "mailbox_id_mismatch"
  | "mailbox_credential_missing"
  | "mailbox_needs_cli_repair"
  | "account_unmanaged"
  | "alias_pending_cli_apply"
  | "alias_missing_in_stalwart"
  | "alias_catch_all_not_applied";

export interface DriftItem {
  kind: DriftKind;
  /** `info` is not drift (a Stalwart object we do not manage); `warning` and `error` are. */
  severity: "info" | "warning" | "error";
  entity: "domain" | "mailbox" | "alias" | "account";
  /** Human-readable name (domain name or address). Never an id of a secret. */
  name: string;
  detail: string;
}

export interface RepairItem {
  entity: "domain" | "mailbox";
  name: string;
  action: "recorded_stalwart_id";
}

export interface KeyAuditReport {
  status: "ok" | "unavailable";
  reason?: "forbidden" | "error";
  keys: { id: string; description: string | null; expiresAt: string | null }[];
  /** Keys that are not the single expected, expiring provisioning key. Report only: nothing is destroyed here. */
  unexpected: { id: string; description: string | null; expiresAt: string | null; why: string }[];
}

export interface ReconcileReport {
  checkedAt: string;
  /** True when there are no warnings or errors (unmanaged Stalwart objects are only informational). */
  inSync: boolean;
  counts: { domains: number; mailboxes: number; aliases: number };
  drift: DriftItem[];
  repaired: RepairItem[];
  keyAudit: KeyAuditReport;
}

const EXPECTED_KEY_PREFIX = "Worker provisioning key";

function auditKeys(audit: ApiKeyAudit): KeyAuditReport {
  if (audit.status === "unavailable") return { status: "unavailable", reason: audit.reason, keys: [], unexpected: [] };
  const unexpected: KeyAuditReport["unexpected"] = [];
  let expectedSeen = 0;
  for (const k of audit.keys) {
    const isExpected = (k.description ?? "").startsWith(EXPECTED_KEY_PREFIX);
    if (!isExpected) unexpected.push({ ...k, why: "not a known provisioning key" });
    else if (++expectedSeen > 1) unexpected.push({ ...k, why: "more than one provisioning key" });
    else if (k.expiresAt === null) unexpected.push({ ...k, why: "provisioning key without an expiry" });
  }
  return { status: "ok", keys: audit.keys, unexpected };
}

export async function reconcile(ctx: MailContext): Promise<ReconcileReport> {
  let remoteDomains: StalwartDomainInfo[];
  let remoteAccounts: StalwartAccountInfo[];
  let audit: ApiKeyAudit;
  try {
    [remoteDomains, remoteAccounts, audit] = await Promise.all([ctx.admin.listDomains(), ctx.admin.listAccounts(), ctx.admin.auditOwnApiKeys()]);
  } catch (e) {
    if (e instanceof StalwartError) throw new MailServiceError("upstream_unavailable", "The mail server is unavailable");
    throw e;
  }

  const [nDomains, nMailboxes, nAliases, nCreds] = await Promise.all([
    ctx.db.select().from(domains),
    ctx.db.select().from(mailboxes),
    ctx.db.select().from(aliases),
    ctx.db.select({ mailboxId: credentials.mailboxId }).from(credentials).where(eq(credentials.type, "mailbox_jmap")),
  ]);
  const withKey = new Set(nCreds.flatMap((c) => (c.mailboxId ? [c.mailboxId] : [])));
  const drift: DriftItem[] = [];
  const repaired: RepairItem[] = [];
  const add = (item: DriftItem): void => void drift.push(item);

  // Domains ---------------------------------------------------------------------------------------------------
  const remoteDomainById = new Map(remoteDomains.map((d) => [d.id, d]));
  const remoteDomainByName = new Map(remoteDomains.map((d) => [d.name, d]));
  const domainRemote = new Map<string, StalwartDomainInfo>(); // neon domain id -> stalwart domain
  const claimedDomains = new Set<string>();
  for (const d of nDomains) {
    const byId = d.stalwartId ? remoteDomainById.get(d.stalwartId) : undefined;
    const byName = remoteDomainByName.get(d.name);
    if (byId && byId.name !== d.name) {
      add({ kind: "domain_id_mismatch", severity: "error", entity: "domain", name: d.name, detail: "The recorded Stalwart id belongs to a different domain" });
      continue;
    }
    let remote = byId;
    if (!remote && byName) {
      if (d.stalwartId) {
        add({ kind: "domain_id_mismatch", severity: "error", entity: "domain", name: d.name, detail: "The recorded Stalwart id no longer exists, but a domain with this name does" });
        continue;
      }
      // Safe repair: the domain exists under the expected name and no id was recorded.
      await ctx.db
        .update(domains)
        .set({ stalwartId: byName.id, provisionStatus: "active", status: d.verificationMode === "local" ? "active" : d.status })
        .where(and(eq(domains.id, d.id), eq(domains.provisionStatus, d.provisionStatus)));
      repaired.push({ entity: "domain", name: d.name, action: "recorded_stalwart_id" });
      remote = byName;
    }
    if (!remote) {
      if (d.provisionStatus === "active") {
        add({ kind: "domain_missing_in_stalwart", severity: "error", entity: "domain", name: d.name, detail: "Marked active in Neon but absent from Stalwart" });
      } else {
        add({ kind: "domain_not_provisioned", severity: "warning", entity: "domain", name: d.name, detail: `Provisioning is ${d.provisionStatus}; create the domain again to retry` });
      }
      continue;
    }
    domainRemote.set(d.id, remote);
    claimedDomains.add(remote.id);
    if (d.catchAllEnabled !== (remote.catchAllAddress !== null)) {
      add({ kind: "domain_catch_all_mismatch", severity: "warning", entity: "domain", name: d.name, detail: "Catch-all differs between Neon and Stalwart" });
    }
  }
  for (const r of remoteDomains) {
    if (!claimedDomains.has(r.id)) add({ kind: "domain_unmanaged", severity: "info", entity: "domain", name: r.name, detail: "Exists in Stalwart only" });
  }

  // Mailboxes -------------------------------------------------------------------------------------------------
  const domainName = new Map(nDomains.map((d) => [d.id, d.name]));
  const remoteAccountById = new Map(remoteAccounts.map((a) => [a.id, a]));
  const claimedAccounts = new Set<string>();
  const accountOfMailbox = new Map<string, StalwartAccountInfo>();
  for (const m of nMailboxes) {
    const address = `${m.localPart}@${domainName.get(m.domainId) ?? "?"}`;
    const remoteDomain = domainRemote.get(m.domainId);
    const byId = m.stalwartAccountId ? remoteAccountById.get(m.stalwartAccountId) : undefined;
    const byName = remoteDomain ? remoteAccounts.find((a) => a.name === m.localPart && a.domainId === remoteDomain.id) : undefined;
    let remote = byId;
    if (byId && remoteDomain && (byId.name !== m.localPart || byId.domainId !== remoteDomain.id)) {
      add({ kind: "mailbox_id_mismatch", severity: "error", entity: "mailbox", name: address, detail: "The recorded Stalwart id belongs to a different account" });
      continue;
    }
    if (!remote && byName) {
      if (m.stalwartAccountId) {
        add({ kind: "mailbox_id_mismatch", severity: "error", entity: "mailbox", name: address, detail: "The recorded Stalwart id no longer exists, but an account with this name does" });
        continue;
      }
      // Safe repair: record the missing id only. Status and credentials are not touched.
      await ctx.db.update(mailboxes).set({ stalwartAccountId: byName.id }).where(and(eq(mailboxes.id, m.id), eq(mailboxes.provisionStatus, m.provisionStatus)));
      repaired.push({ entity: "mailbox", name: address, action: "recorded_stalwart_id" });
      remote = byName;
    }
    if (!remote) {
      if (m.provisionStatus === "active") {
        add({ kind: "mailbox_missing_in_stalwart", severity: "error", entity: "mailbox", name: address, detail: "Marked active in Neon but absent from Stalwart" });
      } else {
        add({ kind: "mailbox_not_provisioned", severity: "warning", entity: "mailbox", name: address, detail: `Provisioning is ${m.provisionStatus}; create the mailbox again to retry` });
      }
      continue;
    }
    claimedAccounts.add(remote.id);
    accountOfMailbox.set(m.id, remote);
    if (!withKey.has(m.id)) {
      add(
        m.provisionStatus === "active"
          ? { kind: "mailbox_credential_missing", severity: "error", entity: "mailbox", name: address, detail: "Active but no JMAP key is stored" }
          : { kind: "mailbox_needs_cli_repair", severity: "warning", entity: "mailbox", name: address, detail: "The account exists without a stored key; repair it with the admin CLI (pnpm admin:repair-mailbox)" },
      );
    }
  }
  for (const a of remoteAccounts) {
    if (claimedAccounts.has(a.id) || a.kind !== "User") continue;
    add({ kind: "account_unmanaged", severity: "info", entity: "account", name: a.address ?? a.name, detail: "Exists in Stalwart only" });
  }

  // Aliases ---------------------------------------------------------------------------------------------------
  for (const al of nAliases) {
    if (al.isCatchAll) {
      if (al.provisionStatus !== "active" || al.disabled) {
        add({ kind: "alias_catch_all_not_applied", severity: "info", entity: "alias", name: al.address, detail: "Catch-all is off (default) until enabled from the admin CLI" });
      }
      continue;
    }
    if (al.provisionStatus !== "active") {
      add({ kind: "alias_pending_cli_apply", severity: "info", entity: "alias", name: al.address, detail: "Waiting for the admin CLI to apply it in Stalwart (pnpm admin:aliases-apply)" });
      continue;
    }
    const remote = accountOfMailbox.get(al.targetMailboxId);
    const local = al.address.slice(0, al.address.indexOf("@"));
    const remoteDomain = domainRemote.get(al.domainId);
    const present = remote && remoteDomain ? remote.aliases.some((x) => x.name === local && x.domainId === remoteDomain.id) : false;
    if (!present) add({ kind: "alias_missing_in_stalwart", severity: "error", entity: "alias", name: al.address, detail: "Marked active in Neon but not on the Stalwart account" });
  }

  return {
    checkedAt: ctx.now().toISOString(),
    inSync: !drift.some((d) => d.severity !== "info"),
    counts: { domains: nDomains.length, mailboxes: nMailboxes.length, aliases: nAliases.length },
    drift,
    repaired,
    keyAudit: auditKeys(audit),
  };
}
