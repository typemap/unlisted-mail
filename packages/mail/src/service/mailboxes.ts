import { and, count, eq, inArray } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import { pgErrorCode, unwrapSecret, utf8, wrapSecret } from "@pm/auth";
import { isValidLocalPart } from "../admin.js";
import { StalwartError } from "../errors.js";
import { provisionMailbox } from "../provision.js";
import {
  DEFAULT_MAX_MAILBOXES,
  DEFAULT_QUOTA_BYTES,
  MAILBOX_JMAP_PURPOSE,
  MAX_QUOTA_BYTES,
  MIN_QUOTA_BYTES,
  MailServiceError,
  type MailContext,
} from "./context.js";

const { mailboxes, domains, credentials, aliases } = schema;

export interface MailboxView {
  id: string;
  address: string;
  displayName: string | null;
  domainId: string;
  quotaBytes: number | null;
  /** From Stalwart; null when the mail server could not be asked. */
  usedBytes: number | null;
  disabled: boolean;
  receiveEnabled: boolean;
  provisionStatus: "pending" | "active" | "failed" | "deleting";
}

type MailboxRow = typeof mailboxes.$inferSelect;

const toView = (m: MailboxRow, domainName: string, usedBytes: number | null): MailboxView => ({
  id: m.id,
  address: `${m.localPart}@${domainName}`,
  displayName: m.displayName,
  domainId: m.domainId,
  quotaBytes: m.quotaBytes,
  usedBytes,
  disabled: m.disabled,
  receiveEnabled: m.receiveEnabled,
  provisionStatus: m.provisionStatus,
});

export interface CreateMailboxInput {
  localPart: string;
  domainId: string;
  displayName?: string | undefined;
  quotaBytes?: number | undefined;
}

/** The user's own mailboxes only. Usage comes from Stalwart in one call; if that fails the list still works with null usage. */
export async function listMailboxes(ctx: MailContext, userId: string): Promise<MailboxView[]> {
  const rows = await ctx.db
    .select({ m: mailboxes, domainName: domains.name })
    .from(mailboxes)
    .innerJoin(domains, eq(domains.id, mailboxes.domainId))
    .where(eq(mailboxes.ownerUserId, userId))
    .orderBy(domains.name, mailboxes.localPart);
  const remoteIds = rows.flatMap((r) => (r.m.stalwartAccountId ? [r.m.stalwartAccountId] : []));
  let usage = new Map<string, { usedBytes: number }>();
  try {
    usage = await ctx.admin.getAccountsUsage(remoteIds);
  } catch (e) {
    if (!(e instanceof StalwartError)) throw e;
  }
  return rows.map((r) => toView(r.m, r.domainName, r.m.stalwartAccountId ? (usage.get(r.m.stalwartAccountId)?.usedBytes ?? null) : 0));
}

/** Ownership is part of the query: another user's mailbox is indistinguishable from a missing one. */
export async function findOwnedMailbox(db: Db, userId: string, mailboxId: string) {
  const [row] = await db
    .select({ m: mailboxes, domainName: domains.name })
    .from(mailboxes)
    .innerJoin(domains, eq(domains.id, mailboxes.domainId))
    .where(and(eq(mailboxes.id, mailboxId), eq(mailboxes.ownerUserId, userId)))
    .limit(1);
  return row;
}

export async function getMailboxUsage(ctx: MailContext, userId: string, mailboxId: string): Promise<{ usedBytes: number; quotaBytes: number | null }> {
  const found = await findOwnedMailbox(ctx.db, userId, mailboxId);
  if (!found) throw new MailServiceError("not_found", "Mailbox not found");
  const { m } = found;
  if (!m.stalwartAccountId || m.provisionStatus !== "active") {
    throw new MailServiceError("conflict", "The mailbox is not provisioned");
  }
  try {
    const usage = await ctx.admin.getAccountUsage(m.stalwartAccountId);
    return { usedBytes: usage.usedBytes, quotaBytes: usage.quotaBytes ?? m.quotaBytes };
  } catch (e) {
    if (e instanceof StalwartError) throw new MailServiceError("upstream_unavailable", "The mail server is unavailable");
    throw e;
  }
}

async function markFailed(db: Db, mailboxId: string, stalwartAccountId?: string): Promise<void> {
  // Never downgrades an active mailbox (a concurrent request may have finished first).
  await db
    .update(mailboxes)
    .set({ provisionStatus: "failed", ...(stalwartAccountId ? { stalwartAccountId } : {}) })
    .where(and(eq(mailboxes.id, mailboxId), inArray(mailboxes.provisionStatus, ["pending", "failed"])))
    .catch(() => undefined);
}

/**
 * Neon intent (pending, idempotency key) -> Stalwart account + the mailbox's own JMAP-only key -> the key is
 * wrapped under an AAD bound to its credential row (F-08) and stored together with `active` in ONE atomic batch.
 * Idempotent: an active mailbox is returned as is; a pending/failed one is retried.
 */
export async function createMailbox(ctx: MailContext, userId: string, input: CreateMailboxInput): Promise<{ mailbox: MailboxView; created: boolean }> {
  const localPart = input.localPart.trim().toLowerCase();
  if (!isValidLocalPart(localPart)) throw new MailServiceError("invalid_input", "Invalid mailbox name");
  const quotaBytes = input.quotaBytes ?? DEFAULT_QUOTA_BYTES;
  if (!Number.isSafeInteger(quotaBytes) || quotaBytes < MIN_QUOTA_BYTES || quotaBytes > MAX_QUOTA_BYTES) {
    throw new MailServiceError("invalid_input", "Quota out of range");
  }
  const displayName = input.displayName?.trim() || null;
  if (displayName !== null && (displayName.length > 100 || /\p{C}/u.test(displayName))) {
    throw new MailServiceError("invalid_input", "Invalid display name");
  }

  const [domain] = await ctx.db.select().from(domains).where(eq(domains.id, input.domainId)).limit(1);
  if (!domain) throw new MailServiceError("not_found", "Domain not found");
  if (domain.provisionStatus !== "active" || !domain.stalwartId) throw new MailServiceError("domain_not_active", "The domain is not provisioned");

  const find = () =>
    ctx.db
      .select()
      .from(mailboxes)
      .where(and(eq(mailboxes.localPart, localPart), eq(mailboxes.domainId, domain.id)))
      .limit(1);
  let [row] = await find();
  let created = false;
  if (!row) {
    const [n] = await ctx.db.select({ n: count() }).from(mailboxes).where(eq(mailboxes.ownerUserId, userId));
    if ((n?.n ?? 0) >= (ctx.maxMailboxesPerUser ?? DEFAULT_MAX_MAILBOXES)) throw new MailServiceError("quota_exceeded", "Mailbox limit reached");
    try {
      const inserted = await ctx.db
        .insert(mailboxes)
        .values({
          ownerUserId: userId,
          domainId: domain.id,
          localPart,
          displayName,
          quotaBytes,
          idempotencyKey: `mailbox:${domain.id}:${localPart}`,
        })
        .returning();
      row = inserted[0];
      created = row !== undefined;
    } catch (e) {
      if (pgErrorCode(e) !== "23505") throw e;
      [row] = await find();
    }
  }
  if (!row) throw new MailServiceError("upstream_unavailable", "Mailbox could not be recorded");
  if (row.ownerUserId !== userId) throw new MailServiceError("conflict", "That address is already taken");
  if (row.provisionStatus === "active") {
    const used = row.stalwartAccountId ? await ctx.admin.getAccountsUsage([row.stalwartAccountId]).catch(() => undefined) : undefined;
    return { mailbox: toView(row, domain.name, used?.get(row.stalwartAccountId ?? "")?.usedBytes ?? null), created: false };
  }

  const done = await provision(ctx, userId, row, domain.name);
  return { mailbox: toView(done, domain.name, 0), created };
}

async function provision(ctx: MailContext, userId: string, row: MailboxRow, domainName: string): Promise<MailboxRow> {
  let result;
  try {
    result = await provisionMailbox(ctx.admin, { localPart: row.localPart, domain: domainName, quotaBytes: row.quotaBytes ?? DEFAULT_QUOTA_BYTES });
  } catch (e) {
    if (e instanceof StalwartError) {
      // Ops log: our own error code/message and JMAP error type only (no request data, no secrets).
      console.error(`[mailboxes] provision failed: ${e.code}: ${e.message}${e.jmapType ? ` (${e.jmapType})` : ""}${e.status ? ` http ${e.status}` : ""}`);
      await markFailed(ctx.db, row.id, e.accountId);
      if (e.code === "mint_failed") {
        throw new MailServiceError("provision_failed", "The mailbox was created but its access key could not be issued; repair it with the admin CLI");
      }
      throw new MailServiceError(e.code === "invalid_input" ? "invalid_input" : "upstream_unavailable", "The mail server could not create the mailbox");
    }
    throw e;
  }
  if (result.status === "exists") {
    // The Worker cannot read or reset credentials (create-only key), so it cannot adopt an account it did not mint a key for.
    await markFailed(ctx.db, row.id, result.stalwartAccountId);
    throw new MailServiceError("needs_repair", "The account already exists on the mail server without a stored key; repair it with the admin CLI");
  }

  const credentialId = crypto.randomUUID();
  const wrapped = await wrapSecret(ctx.keyring, { table: "credentials", rowId: credentialId, purpose: MAILBOX_JMAP_PURPOSE }, utf8(result.apiKey));
  try {
    const [, updated] = await ctx.db.batch([
      ctx.db.insert(credentials).values({
        id: credentialId,
        userId,
        mailboxId: row.id,
        type: "mailbox_jmap",
        label: "Worker JMAP key",
        ciphertext: wrapped.ciphertext,
        nonce: wrapped.nonce,
        keyId: wrapped.keyId,
      }),
      ctx.db
        .update(mailboxes)
        // Stalwart accepts mail for the account from creation on; the window before an at-rest key is registered is an accepted trade-off.
        .set({ stalwartAccountId: result.stalwartAccountId, provisionStatus: "active", receiveEnabled: true })
        .where(eq(mailboxes.id, row.id))
        .returning(),
    ]);
    const final = updated[0];
    if (!final) throw new MailServiceError("provision_failed", "The mailbox could not be activated");
    return final;
  } catch (e) {
    // The account exists in Stalwart but its key was not stored: flag it for CLI repair, never lose track of the id.
    await markFailed(ctx.db, row.id, result.stalwartAccountId);
    if (e instanceof MailServiceError) throw e;
    throw new MailServiceError("provision_failed", "The mailbox was created but its key could not be stored; repair it with the admin CLI");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Gateway support

export interface GatewayMailbox {
  id: string;
  stalwartAccountId: string;
  address: string;
  /** The mailbox address plus its active, enabled aliases. */
  fromAddresses: string[];
}

/** Active, enabled mailboxes of the user with the addresses they may send from. */
export async function loadGatewayMailboxes(db: Db, userId: string): Promise<GatewayMailbox[]> {
  const rows = await db
    .select({ m: mailboxes, domainName: domains.name })
    .from(mailboxes)
    .innerJoin(domains, eq(domains.id, mailboxes.domainId))
    .where(and(eq(mailboxes.ownerUserId, userId), eq(mailboxes.provisionStatus, "active"), eq(mailboxes.disabled, false)));
  const usable = rows.filter((r) => r.m.stalwartAccountId !== null);
  if (usable.length === 0) return [];
  const aliasRows = await db
    .select({ address: aliases.address, target: aliases.targetMailboxId })
    .from(aliases)
    .where(
      and(
        inArray(
          aliases.targetMailboxId,
          usable.map((r) => r.m.id),
        ),
        eq(aliases.provisionStatus, "active"),
        eq(aliases.disabled, false),
        eq(aliases.isCatchAll, false),
      ),
    );
  return usable.map((r) => {
    const address = `${r.m.localPart}@${r.domainName}`;
    return {
      id: r.m.id,
      stalwartAccountId: r.m.stalwartAccountId as string,
      address,
      fromAddresses: [address, ...aliasRows.filter((a) => a.target === r.m.id).map((a) => a.address)],
    };
  });
}

/** Decrypts the mailbox's stored JMAP key. The plaintext lives only in the caller's scope; it is never logged. */
export async function unwrapMailboxKey(ctx: MailContext, mailboxId: string): Promise<string> {
  const [cred] = await ctx.db
    .select()
    .from(credentials)
    .where(and(eq(credentials.mailboxId, mailboxId), eq(credentials.type, "mailbox_jmap")))
    .limit(1);
  if (!cred || !cred.ciphertext || !cred.nonce || !cred.keyId) throw new MailServiceError("key_unavailable", "No mailbox key is stored");
  try {
    const plain = await unwrapSecret(
      ctx.keyring,
      { table: "credentials", rowId: cred.id, purpose: MAILBOX_JMAP_PURPOSE },
      { ciphertext: cred.ciphertext, nonce: cred.nonce, keyId: cred.keyId },
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new MailServiceError("key_unavailable", "The mailbox key could not be decrypted");
  }
}
