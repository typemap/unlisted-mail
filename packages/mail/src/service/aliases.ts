// Aliases. The Worker's provisioning key is create-only by design: Stalwart accepts aliases when an account is created
// but changing an existing account needs `sysAccountUpdate`, which the Worker does not hold. So an alias is recorded
// here as intent (`provision_status = pending`) and takes effect once the local admin CLI applies it. Catch-all aliases
// are additionally created disabled ("off by default"); turning one on is also a CLI action.
import { and, count, eq } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import { pgErrorCode } from "@pm/auth";
import { isValidLocalPart } from "../admin.js";
import { DEFAULT_MAX_ALIASES, MailServiceError, type MailContext } from "./context.js";
import { findOwnedMailbox } from "./mailboxes.js";

const { aliases, mailboxes, domains } = schema;

export interface AliasView {
  id: string;
  address: string;
  mailboxId: string;
  isCatchAll: boolean;
  disabled: boolean;
  /** `pending` until the admin CLI has applied the alias in Stalwart. Only `active` aliases deliver or may be used to send. */
  provisionStatus: "pending" | "active" | "failed" | "deleting";
}

type AliasRow = typeof aliases.$inferSelect;

const toView = (a: AliasRow): AliasView => ({
  id: a.id,
  address: a.address,
  mailboxId: a.targetMailboxId,
  isCatchAll: a.isCatchAll,
  disabled: a.disabled,
  provisionStatus: a.provisionStatus,
});

/** Aliases that point at the user's own mailboxes. */
export async function listAliases(db: Db, userId: string): Promise<AliasView[]> {
  const rows = await db
    .select({ a: aliases })
    .from(aliases)
    .innerJoin(mailboxes, eq(mailboxes.id, aliases.targetMailboxId))
    .where(eq(mailboxes.ownerUserId, userId))
    .orderBy(aliases.address);
  return rows.map((r) => toView(r.a));
}

export interface CreateAliasInput {
  /** Local part, or `*` for the domain's catch-all. */
  localPart: string;
  domainId: string;
  mailboxId: string;
}

export async function createAlias(ctx: MailContext, userId: string, input: CreateAliasInput): Promise<{ alias: AliasView; created: boolean }> {
  const localPart = input.localPart.trim().toLowerCase();
  const isCatchAll = localPart === "*";
  if (!isCatchAll && !isValidLocalPart(localPart)) throw new MailServiceError("invalid_input", "Invalid alias name");

  const target = await findOwnedMailbox(ctx.db, userId, input.mailboxId);
  if (!target) throw new MailServiceError("not_found", "Mailbox not found");
  if (target.m.provisionStatus !== "active") throw new MailServiceError("conflict", "The mailbox is not provisioned");

  const [domain] = await ctx.db.select().from(domains).where(eq(domains.id, input.domainId)).limit(1);
  if (!domain) throw new MailServiceError("not_found", "Domain not found");
  if (domain.provisionStatus !== "active") throw new MailServiceError("domain_not_active", "The domain is not provisioned");

  const address = `${localPart}@${domain.name}`;
  if (!isCatchAll) {
    const [clash] = await ctx.db
      .select({ id: mailboxes.id })
      .from(mailboxes)
      .where(and(eq(mailboxes.localPart, localPart), eq(mailboxes.domainId, domain.id)))
      .limit(1);
    if (clash) throw new MailServiceError("conflict", "That address is already a mailbox");
  }

  const find = () => ctx.db.select().from(aliases).where(eq(aliases.address, address)).limit(1);
  let [existing] = await find();
  if (!existing) {
    const [n] = await ctx.db
      .select({ n: count() })
      .from(aliases)
      .innerJoin(mailboxes, eq(aliases.targetMailboxId, mailboxes.id))
      .where(eq(mailboxes.ownerUserId, userId));
    if ((n?.n ?? 0) >= (ctx.maxAliasesPerUser ?? DEFAULT_MAX_ALIASES)) throw new MailServiceError("quota_exceeded", "Alias limit reached");
    try {
      const inserted = await ctx.db
        .insert(aliases)
        .values({
          domainId: domain.id,
          address,
          targetMailboxId: target.m.id,
          isCatchAll,
          disabled: isCatchAll,
          idempotencyKey: `alias:${address}`,
        })
        .returning();
      if (inserted[0]) return { alias: toView(inserted[0]), created: true };
    } catch (e) {
      if (pgErrorCode(e) !== "23505") throw e;
    }
    [existing] = await find();
  }
  if (!existing) throw new MailServiceError("conflict", "That alias already exists");
  if (existing.targetMailboxId !== target.m.id) {
    // Either the same address on another mailbox, or a second catch-all for the domain.
    throw new MailServiceError("conflict", "That alias already exists");
  }
  return { alias: toView(existing), created: false };
}
