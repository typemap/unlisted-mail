// Public self-registration, mail side. Order of work (the Worker route has already validated the body and the proof of work):
//   limits reserve -> Argon2 (password + phrase) -> user row (role user) -> mailbox through the normal mailbox service
//   (owner = the new user; the domain stays owned by the admin) -> done. Nothing half-created: a failed provisioning removes the
//   user row; if the mail server already created the account, the user is disabled instead and an ops line is logged.
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import {
  LoginTakenError,
  REGISTRATION_DOMAIN_DEFAULT,
  assertPublicPasswordPolicy,
  createRegisteredUser,
  deleteRegisteredUser,
  disableUser,
  generatePhrase,
  hashPassword,
  hashPhrase,
  recordSecurityEvent,
  reserveRegistrationSlot,
  type RegisteredUser,
} from "@pm/auth";
import { DEFAULT_REGISTRATION_QUOTA_BYTES, MailServiceError, type MailContext } from "./context.js";
import { createMailbox } from "./mailboxes.js";

const { users, mailboxes, domains, aliases } = schema;

export type RegistrationErrorCode = "username_taken" | "username_reserved" | "upstream_unavailable" | "registration_unavailable" | "rate_limited" | "invalid_domain";

export class RegistrationError extends Error {
  constructor(
    readonly code: RegistrationErrorCode,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "RegistrationError";
  }
}

export const registrationDomainOf = (ctx: Pick<MailContext, "registrationDomain">): string => (ctx.registrationDomain ?? REGISTRATION_DOMAIN_DEFAULT).toLowerCase();

/** the accepted registration domains, lower-case; the first is the default. */
export const registrationDomainsOf = (ctx: Pick<MailContext, "registrationDomain" | "registrationDomains">): string[] =>
  ctx.registrationDomains && ctx.registrationDomains.length > 0 ? ctx.registrationDomains.map((d) => d.toLowerCase()) : [registrationDomainOf(ctx)];

export type Availability = { available: true } | { available: false; reason: "taken" | "reserved" };

/** `taken`: a user with that login exists. `reserved`: a mailbox or alias with that address exists without a user (admin-made). */
export async function checkAvailability(db: Db, domain: string, username: string): Promise<Availability> {
  const login = `${username}@${domain}`;
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.login, login)).limit(1);
  if (user) return { available: false, reason: "taken" };
  const [box] = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .innerJoin(domains, eq(domains.id, mailboxes.domainId))
    .where(and(eq(mailboxes.localPart, username), eq(domains.name, domain)))
    .limit(1);
  if (box) return { available: false, reason: "reserved" };
  const [alias] = await db.select({ id: aliases.id }).from(aliases).where(eq(aliases.address, login)).limit(1);
  if (alias) return { available: false, reason: "reserved" };
  return { available: true };
}

export interface RegisterAccountInput {
  /** Already validated and lower-cased (checkUsername). */
  username: string;
  password: string;
  ip: string | null;
  /** one of the registration domains; defaults to the first. Anything else is rejected (invalid_domain). */
  domain?: string | undefined;
}

export interface RegisteredAccount {
  user: RegisteredUser;
  mailbox: { id: string; address: string };
  recoveryPhrase: string[];
}

export async function registerAccount(ctx: MailContext, input: RegisterAccountInput): Promise<RegisteredAccount> {
  const { db } = ctx;
  const allowed = registrationDomainsOf(ctx);
  const domainName = (input.domain ?? allowed[0] ?? registrationDomainOf(ctx)).toLowerCase();
  if (!allowed.includes(domainName)) throw new RegistrationError("invalid_domain", "That domain is not available for registration");
  const [domain] = await db.select().from(domains).where(eq(domains.name, domainName)).limit(1);
  if (!domain || domain.provisionStatus !== "active" || !domain.stalwartId) {
    throw new RegistrationError("registration_unavailable", "Registration is not available");
  }
  const availability = await checkAvailability(db, domainName, input.username);
  if (!availability.available) {
    throw new RegistrationError(availability.reason === "taken" ? "username_taken" : "username_reserved", "That username is not available");
  }

  assertPublicPasswordPolicy(input.password); // the route maps PasswordPolicyError to weak_password; checked before any slot is taken
  const slot = await reserveRegistrationSlot(ctx, input.ip);
  if (!slot.ok) throw new RegistrationError("rate_limited", "Too many registrations. Try again later.", slot.retryAfterSeconds);

  const phrase = generatePhrase();
  let passwordHash: string;
  let phraseHash: string;
  try {
    [passwordHash, phraseHash] = await Promise.all([hashPassword(input.password, undefined, ctx.hasher), hashPhrase(phrase.join(" "), ctx.hasher)]);
  } catch (e) {
    await slot.release().catch(() => undefined); // hashing is unavailable (remote hasher down): give the slot back, nothing was created
    throw e;
  }

  const login = `${input.username}@${domainName}`;
  let user: RegisteredUser;
  try {
    user = await createRegisteredUser(db, { login, passwordHash, phraseHash, now: ctx.now() });
  } catch (e) {
    await slot.release().catch(() => undefined);
    if (e instanceof LoginTakenError) throw new RegistrationError("username_taken", "That username is not available");
    throw e;
  }

  let created: { id: string; address: string };
  try {
    const { mailbox } = await createMailbox(ctx, user.id, {
      localPart: input.username,
      domainId: domain.id,
      quotaBytes: ctx.registrationQuotaBytes ?? DEFAULT_REGISTRATION_QUOTA_BYTES,
    });
    created = { id: mailbox.id, address: mailbox.address };
  } catch (e) {
    const taken = e instanceof MailServiceError && e.code === "conflict";
    const kept = await abandonRegistration(ctx, user.id);
    if (!kept) await slot.release().catch(() => undefined);
    if (taken) throw new RegistrationError("username_taken", "That username is not available");
    throw new RegistrationError("upstream_unavailable", "The mailbox could not be created. Try again later.");
  }
  // The account works at this point; a failing audit write must not disable it or fail the registration.
  await recordSecurityEvent(db, "account_registered", user.id).catch(() => console.error(`[registration] security event write failed (user ${user.id})`));
  return { user, mailbox: created, recoveryPhrase: phrase };
}

/**
 * Undoes a registration whose mailbox failed. Returns true when the rows were KEPT because the mail server may already hold
 * an account for them (disabled + ops line, for repair); false when everything was removed.
 */
async function abandonRegistration(ctx: MailContext, userId: string): Promise<boolean> {
  const { db } = ctx;
  try {
    const rows = await db.select({ stalwartAccountId: mailboxes.stalwartAccountId }).from(mailboxes).where(eq(mailboxes.ownerUserId, userId));
    if (rows.some((r) => r.stalwartAccountId !== null)) {
      await disableUser(db, userId, ctx.now());
      await recordSecurityEvent(db, "registration_repair_needed", userId).catch(() => undefined);
      console.error(`[registration] repair needed: mail account exists but registration did not finish (user ${userId})`);
      return true;
    }
    await deleteRegisteredUser(db, userId);
    return false;
  } catch {
    // Neither step could run: leave the (unusable, password-protected) rows and tell operations.
    console.error(`[registration] cleanup failed, manual repair needed (user ${userId})`);
    return true;
  }
}
