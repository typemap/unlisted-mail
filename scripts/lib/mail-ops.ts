// Local admin operations the Worker is deliberately not allowed to do (its provisioning key is create-only): applying aliases and the
// catch-all, auditing/revoking provisioner API keys, and repairing a mailbox that has an account but no stored key.
// Each function takes an explicit context (Neon + admin Stalwart client + wrap keyring) so it can run from the CLI
// and from integration tests. Output goes through `ctx.log`; nothing here ever logs a secret.
import { and, eq, inArray } from "drizzle-orm";
import { utf8, wrapSecret, type WrapKeyring } from "@pm/auth";
import { schema, type Db } from "@pm/database";
import { StalwartError } from "../../packages/mail/src/errors.js";
import { MAILBOX_JMAP_PURPOSE } from "../../packages/mail/src/service/context.js";
import { mintOwnApiKey, randomPassword } from "../../packages/mail/src/provision.js";
import type { AdminStalwart, RemoteApiKey } from "./stalwart-admin.js";

const { domains, mailboxes, aliases, credentials } = schema;

export interface OpsContext {
  readonly db: Db;
  readonly stalwart: AdminStalwart;
  /** Needed by `repairMailbox` only (wraps the new mailbox key). */
  readonly keyring?: WrapKeyring;
  readonly log: (line: string) => void;
}

/** Operator-facing failure; the message is safe to print. */
export class OpsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpsError";
  }
}

/** Short, non-sensitive reason for a Stalwart failure (JMAP error type only). */
export function reason(e: unknown): string {
  if (e instanceof StalwartError) return e.jmapType ? `${e.code}: ${e.jmapType}` : e.code;
  if (e instanceof OpsError) return e.message;
  return e instanceof Error ? e.name : "unknown error";
}

// ---------------------------------------------------------------------------------------------------------------
// 1. aliases-apply

export interface ApplyOptions {
  dryRun: boolean;
  /** Also retry aliases that were marked `failed` earlier. */
  retryFailed?: boolean;
  /** Restrict to aliases of these domain names (default: all domains). */
  onlyDomains?: readonly string[];
}

export interface ApplyResult {
  applied: string[];
  alreadyPresent: string[];
  keptDisabled: string[];
  failed: { address: string; reason: string }[];
  skipped: { address: string; reason: string }[];
}

export async function applyAliases(ctx: OpsContext, opts: ApplyOptions): Promise<ApplyResult> {
  const { db, stalwart } = ctx;
  const statuses = opts.retryFailed ? (["pending", "failed"] as const) : (["pending"] as const);
  const rows = await db
    .select({ a: aliases, d: domains })
    .from(aliases)
    .innerJoin(domains, eq(domains.id, aliases.domainId))
    .where(
      opts.onlyDomains && opts.onlyDomains.length > 0
        ? and(inArray(aliases.provisionStatus, [...statuses]), inArray(domains.name, opts.onlyDomains.map((n) => n.toLowerCase())))
        : inArray(aliases.provisionStatus, [...statuses]),
    )
    .orderBy(aliases.address);
  const result: ApplyResult = { applied: [], alreadyPresent: [], keptDisabled: [], failed: [], skipped: [] };
  const mark = async (id: string, set: Partial<typeof aliases.$inferInsert>): Promise<void> => {
    if (!opts.dryRun) await db.update(aliases).set(set).where(eq(aliases.id, id));
  };
  if (rows.length === 0) ctx.log("No pending aliases.");

  for (const { a, d } of rows) {
    const skip = (why: string): void => {
      result.skipped.push({ address: a.address, reason: why });
      ctx.log(`skip   ${a.address}: ${why}`);
    };
    const fail = async (why: string): Promise<void> => {
      result.failed.push({ address: a.address, reason: why });
      ctx.log(`FAILED ${a.address}: ${why}${opts.dryRun ? " (dry run)" : ""}`);
      await mark(a.id, { provisionStatus: "failed" });
    };

    const [target] = await db.select({ m: mailboxes, domainName: domains.name }).from(mailboxes).innerJoin(domains, eq(domains.id, mailboxes.domainId)).where(eq(mailboxes.id, a.targetMailboxId)).limit(1);
    if (!target || target.m.provisionStatus !== "active" || !target.m.stalwartAccountId) {
      skip("target mailbox is not active yet");
      continue;
    }
    if (d.provisionStatus !== "active" || !d.stalwartId) {
      skip("domain is not active yet");
      continue;
    }
    const targetAddress = `${target.m.localPart}@${target.domainName}`;

    try {
      if (a.isCatchAll) {
        if (!d.catchAllEnabled) {
          // Catch-all stays off until `pnpm admin:catch-all <domain> on`. Recorded as applied-but-disabled.
          result.keptDisabled.push(a.address);
          ctx.log(`off    ${a.address}: catch-all is disabled for ${d.name} (enable with admin:catch-all)${opts.dryRun ? " (dry run)" : ""}`);
          await mark(a.id, { provisionStatus: "active", disabled: true });
          continue;
        }
        if (!opts.dryRun) await stalwart.setDomainCatchAll(d.stalwartId, targetAddress);
        result.applied.push(a.address);
        ctx.log(`${opts.dryRun ? "would apply" : "applied"} ${a.address} -> ${targetAddress}`);
        await mark(a.id, { provisionStatus: "active", disabled: false });
        continue;
      }

      const local = a.address.slice(0, a.address.indexOf("@"));
      if (opts.dryRun) {
        result.applied.push(a.address);
        ctx.log(`would apply ${a.address} -> ${targetAddress}`);
        continue;
      }
      const outcome = await stalwart.addAlias(target.m.stalwartAccountId, { name: local, domainId: d.stalwartId, enabled: !a.disabled });
      (outcome === "present" ? result.alreadyPresent : result.applied).push(a.address);
      ctx.log(`${outcome === "present" ? "present" : "applied"} ${a.address} -> ${targetAddress}`);
      await mark(a.id, { provisionStatus: "active" });
    } catch (e) {
      await fail(reason(e));
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// 2. catch-all

export async function setCatchAll(ctx: OpsContext, domainName: string, mode: "on" | "off"): Promise<void> {
  const { db, stalwart } = ctx;
  const name = domainName.trim().toLowerCase();
  const [domain] = await db.select().from(domains).where(eq(domains.name, name)).limit(1);
  if (!domain) throw new OpsError(`Unknown domain: ${name}`);
  if (domain.provisionStatus !== "active" || !domain.stalwartId) throw new OpsError(`Domain ${name} is not provisioned`);

  const [row] = await db
    .select({ a: aliases, m: mailboxes, mDomain: domains.name })
    .from(aliases)
    .innerJoin(mailboxes, eq(mailboxes.id, aliases.targetMailboxId))
    .innerJoin(domains, eq(domains.id, mailboxes.domainId))
    .where(and(eq(aliases.domainId, domain.id), eq(aliases.isCatchAll, true)))
    .limit(1);

  if (mode === "on") {
    if (!row) throw new OpsError(`${name} has no catch-all alias. Create \`*\` for a mailbox first (POST /aliases).`);
    if (row.m.provisionStatus !== "active" || !row.m.stalwartAccountId) throw new OpsError("The catch-all target mailbox is not active");
    const target = `${row.m.localPart}@${row.mDomain}`;
    await stalwart.setDomainCatchAll(domain.stalwartId, target);
    await db.update(domains).set({ catchAllEnabled: true }).where(eq(domains.id, domain.id));
    await db.update(aliases).set({ disabled: false, provisionStatus: "active" }).where(eq(aliases.id, row.a.id));
    ctx.log(`Catch-all ON for ${name}: unknown addresses now deliver to ${target}.`);
    return;
  }
  await stalwart.setDomainCatchAll(domain.stalwartId, null);
  await db.update(domains).set({ catchAllEnabled: false }).where(eq(domains.id, domain.id));
  if (row) await db.update(aliases).set({ disabled: true }).where(eq(aliases.id, row.a.id));
  ctx.log(`Catch-all OFF for ${name}.`);
}

// ---------------------------------------------------------------------------------------------------------------
// 3. key audit

export interface KeyAuditOptions {
  /** Account name of the provisioner (default `provisioner`). */
  provisionerName?: string;
  /** Id of the current provisioning key as recorded by bootstrap (`STALWART_PROVISIONING_API_KEY_ID`). */
  currentKeyId?: string | undefined;
  revokeUnexpected: boolean;
}

export interface AuditedKey extends RemoteApiKey {
  flags: string[];
  current: boolean;
}

export interface KeyAuditResult {
  accountId: string;
  keys: AuditedKey[];
  /** Keys that are not the current one. */
  unexpected: AuditedKey[];
  revoked: string[];
  /** How the current key was identified. */
  identifiedBy: "id" | "description" | "none";
}

const PROVISION_KEY_PREFIX = "Worker provisioning key";

export async function auditKeys(ctx: OpsContext, opts: KeyAuditOptions): Promise<KeyAuditResult> {
  const { stalwart } = ctx;
  const name = opts.provisionerName ?? "provisioner";
  const candidates = (await stalwart.listAccounts()).filter((a) => a.name === name);
  if (candidates.length !== 1) throw new OpsError(`Expected exactly one account named "${name}", found ${candidates.length}`);
  const account = candidates[0] as { id: string };
  const keys = await stalwart.listApiKeys(account.id);

  // Identify the current key by id; without an id fall back to the description, but only when it is unambiguous.
  let identifiedBy: KeyAuditResult["identifiedBy"] = "none";
  let currentId: string | undefined;
  if (opts.currentKeyId) {
    identifiedBy = "id";
    currentId = keys.find((k) => k.id === opts.currentKeyId)?.id;
  } else {
    const byDescription = keys.filter((k) => (k.description ?? "").startsWith(PROVISION_KEY_PREFIX));
    if (byDescription.length === 1) {
      identifiedBy = "description";
      currentId = (byDescription[0] as RemoteApiKey).id;
    }
  }

  const audited: AuditedKey[] = keys.map((k) => {
    const current = k.id === currentId;
    const flags: string[] = [];
    if (!current) flags.push("not the current provisioning key");
    if (k.expiresAt === null) flags.push("no expiry");
    if (k.allowedIps.length === 0) flags.push("no IP restriction");
    return { ...k, current, flags };
  });
  if (keys.length > 1) ctx.log(`WARNING: ${keys.length} API keys on the provisioner account (expected 1).`);

  ctx.log(`Provisioner "${name}" API keys: ${keys.length}`);
  for (const k of audited) {
    ctx.log(
      [
        `- ${k.id}${k.current ? " (current)" : ""}`,
        `  description: ${k.description ?? "-"}`,
        `  created:     ${k.createdAt ?? "-"}`,
        `  expires:     ${k.expiresAt ?? "never"}`,
        `  allowedIps:  ${k.allowedIps.length > 0 ? k.allowedIps.join(", ") : "none"}`,
        ...(k.flags.length > 0 ? [`  FLAGS:       ${k.flags.join("; ")}`] : []),
      ].join("\n"),
    );
  }
  ctx.log(`Current key identified by: ${identifiedBy}`);
  if (identifiedBy === "none") ctx.log("Could not identify the current key (no STALWART_PROVISIONING_API_KEY_ID recorded and no unique description match).");
  else if (currentId === undefined) ctx.log("WARNING: the recorded current key id is not among the account's keys.");

  const unexpected = audited.filter((k) => !k.current);
  const revoked: string[] = [];
  if (opts.revokeUnexpected) {
    if (currentId === undefined) {
      throw new OpsError("Refusing to revoke: the current provisioning key cannot be identified (run `pnpm infra:bootstrap` to record its id).");
    }
    if (unexpected.length === 0) ctx.log("Nothing to revoke.");
    else {
      await stalwart.destroyApiKeys(account.id, unexpected.map((k) => k.id));
      revoked.push(...unexpected.map((k) => k.id));
      ctx.log(`Revoked ${revoked.length} unexpected key(s): ${revoked.join(", ")}`);
    }
  } else if (unexpected.length > 0) {
    ctx.log("Run with --revoke-unexpected to destroy the keys that are not the current one.");
  }
  return { accountId: account.id, keys: audited, unexpected, revoked, identifiedBy };
}

// ---------------------------------------------------------------------------------------------------------------
// 4. repair-mailbox

export interface RepairOptions {
  /** Repair even when a key is stored and the mailbox is active (rotates the key). */
  force?: boolean;
}

export async function repairMailbox(ctx: OpsContext, address: string, opts: RepairOptions = {}): Promise<void> {
  const { db, stalwart, keyring } = ctx;
  if (!keyring) throw new OpsError("A credential wrap keyring is required to repair a mailbox");
  const at = address.lastIndexOf("@");
  if (at < 1) throw new OpsError("Expected a full mailbox address, for example me@example.com");
  const localPart = address.slice(0, at).trim().toLowerCase();
  const domainName = address.slice(at + 1).trim().toLowerCase();

  const [found] = await db
    .select({ m: mailboxes, d: domains })
    .from(mailboxes)
    .innerJoin(domains, eq(domains.id, mailboxes.domainId))
    .where(and(eq(mailboxes.localPart, localPart), eq(domains.name, domainName)))
    .limit(1);
  if (!found) throw new OpsError(`Unknown mailbox: ${localPart}@${domainName}`);
  const { m, d } = found;
  if (!d.stalwartId) throw new OpsError(`Domain ${domainName} is not provisioned`);

  const [stored] = await db.select({ id: credentials.id }).from(credentials).where(and(eq(credentials.mailboxId, m.id), eq(credentials.type, "mailbox_jmap"))).limit(1);
  const needsRepair = m.provisionStatus === "failed" || m.provisionStatus === "pending" || stored === undefined;
  if (!needsRepair && !opts.force) {
    throw new OpsError("The mailbox is active and has a stored key; nothing to repair (use --force to rotate the key).");
  }

  const accountId =
    m.stalwartAccountId ?? (await stalwart.listAccounts()).find((a) => a.name === m.localPart && a.domainId === d.stalwartId)?.id;
  if (!accountId) throw new OpsError("No account exists in Stalwart for this mailbox; create it again through the app instead.");
  if (!(await stalwart.getAccount(accountId))) throw new OpsError("The recorded Stalwart account no longer exists.");

  const oldKeys = (await stalwart.listApiKeys(accountId)).map((k) => k.id);

  // The password exists only in this function: set, used once to mint the mailbox's own key, then dropped.
  let apiKey: string;
  {
    const password = randomPassword();
    await stalwart.setAccountPassword(accountId, password);
    try {
      apiKey = await mintOwnApiKey(stalwart, `${localPart}@${domainName}`, password, accountId, undefined);
    } catch (e) {
      throw new OpsError(`Password was reset but the key could not be minted (${reason(e)}); run the command again.`);
    }
  }

  const credentialId = crypto.randomUUID();
  const wrapped = await wrapSecret(keyring,{ table: "credentials", rowId: credentialId, purpose: MAILBOX_JMAP_PURPOSE }, utf8(apiKey));
  await db.batch([
    db.delete(credentials).where(and(eq(credentials.mailboxId, m.id), eq(credentials.type, "mailbox_jmap"))),
    db.insert(credentials).values({
      id: credentialId,
      userId: m.ownerUserId,
      mailboxId: m.id,
      type: "mailbox_jmap",
      label: "Worker JMAP key",
      ciphertext: wrapped.ciphertext,
      nonce: wrapped.nonce,
      keyId: wrapped.keyId,
    }),
    db.update(mailboxes).set({ stalwartAccountId: accountId, provisionStatus: "active", receiveEnabled: true }).where(eq(mailboxes.id, m.id)),
  ]);

  // Only after the new key is safely stored: destroy everything that existed before.
  await stalwart.destroyApiKeys(accountId, oldKeys);
  ctx.log(`Repaired ${localPart}@${domainName}: new JMAP key stored, ${oldKeys.length} older key(s) destroyed, mailbox active.`);
}
