import type { Context } from "hono";
import { REGISTRATION_DOMAIN_DEFAULT } from "@pm/auth";
import { DEFAULT_REGISTRATION_QUOTA_BYTES, MAX_QUOTA_BYTES, MIN_QUOTA_BYTES, DEFAULT_MAX_ALIASES, DEFAULT_MAX_DOMAINS, DEFAULT_MAX_MAILBOXES, StalwartAdminClient, isValidDomainName, type MailContext } from "@pm/mail";
import { getAuth } from "../auth/context.js";
import type { AppEnv, Env } from "../env.js";
import { ApiError } from "../errors.js";
import { isUsableGatewaySecret, withGatewayHeader } from "./gateway-fetch.js";

/** A positive integer up to 10000, otherwise the default (never "unlimited"). */
function cap(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : fallback;
}

/** New-account throttle: invalid values fall back to the defaults (never "unlimited"). */
export function newAccountLimits(env: Pick<Env, "NEW_ACCOUNT_DAYS" | "NEW_ACCOUNT_MAX_RCPT_PER_MSG" | "NEW_ACCOUNT_DAILY_RCPT">): { days: number; maxRecipientsPerMessage: number; dailyRecipients: number } {
  return {
    days: cap(env.NEW_ACCOUNT_DAYS, 7),
    maxRecipientsPerMessage: cap(env.NEW_ACCOUNT_MAX_RCPT_PER_MSG, 10),
    dailyRecipients: cap(env.NEW_ACCOUNT_DAILY_RCPT, 30),
  };
}

/** Quota in bytes of self-registered mailboxes; invalid or out-of-range values fall back to 250 MiB. */
export function registrationQuotaBytes(env: Pick<Env, "REGISTRATION_QUOTA_BYTES">): number {
  const raw = env.REGISTRATION_QUOTA_BYTES?.trim();
  const n = raw !== undefined && /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n >= MIN_QUOTA_BYTES && n <= MAX_QUOTA_BYTES ? n : DEFAULT_REGISTRATION_QUOTA_BYTES;
}

/** The domain of self-registered mailboxes (REGISTRATION_DOMAIN, default unlistd.xyz), lower-case. */
export function registrationDomain(env: Pick<Env, "REGISTRATION_DOMAIN">): string {
  const v = env.REGISTRATION_DOMAIN?.trim().toLowerCase();
  return v && isValidDomainName(v) ? v : REGISTRATION_DOMAIN_DEFAULT;
}

/**
 * Per-request mail context: the auth context plus the Stalwart provisioning client. Fails with a generic 503 when
 * Stalwart is not configured (never says which binding is missing).
 */
export async function getMail(c: Context<AppEnv>): Promise<MailContext> {
  const auth = await getAuth(c);
  const { STALWART_URL, STALWART_PROVISIONING_API_KEY, STALWART_MAILBOX_ROLE_ID, SEND_DAILY_RECIPIENTS, SEND_DAILY_RECIPIENTS_PER_USER, MAX_DOMAINS_PER_USER, MAX_MAILBOXES_PER_USER, MAX_ALIASES_PER_USER } = c.env;
  if (!STALWART_URL || !STALWART_PROVISIONING_API_KEY) throw new ApiError(503, "mail_unavailable", "Mail is not available");
  const { STALWART_GATEWAY_SECRET } = c.env;
  if (STALWART_GATEWAY_SECRET !== undefined && STALWART_GATEWAY_SECRET !== "" && !isUsableGatewaySecret(STALWART_GATEWAY_SECRET)) {
    throw new ApiError(503, "mail_unavailable", "Mail is not available"); // misconfigured secret: fail closed, never name it
  }
  const stalwartFetch = withGatewayHeader(c.get("mailDeps").stalwartFetch, STALWART_GATEWAY_SECRET);
  const admin = new StalwartAdminClient({
    baseUrl: STALWART_URL,
    apiKey: STALWART_PROVISIONING_API_KEY,
    ...(stalwartFetch ? { fetch: stalwartFetch } : {}),
    ...(STALWART_MAILBOX_ROLE_ID ? { mailboxRoleId: STALWART_MAILBOX_ROLE_ID } : {}),
  });
  // Daily recipient budget per mailbox: a positive integer, otherwise the default (never "unlimited").
  const daily = Number(SEND_DAILY_RECIPIENTS);
  const dailySendRecipients = Number.isInteger(daily) && daily >= 1 && daily <= 100_000 ? daily : undefined;
  const perUser = Number(SEND_DAILY_RECIPIENTS_PER_USER);
  const dailySendRecipientsPerUser = Number.isInteger(perUser) && perUser >= 1 && perUser <= 100_000 ? perUser : undefined;
  return {
    ...auth,
    admin,
    stalwartUrl: STALWART_URL,
    fetch: stalwartFetch,
    dailySendRecipients,
    dailySendRecipientsPerUser,
    maxDomainsPerUser: cap(MAX_DOMAINS_PER_USER, DEFAULT_MAX_DOMAINS),
    maxMailboxesPerUser: cap(MAX_MAILBOXES_PER_USER, DEFAULT_MAX_MAILBOXES),
    maxAliasesPerUser: cap(MAX_ALIASES_PER_USER, DEFAULT_MAX_ALIASES),
    newAccount: newAccountLimits(c.env),
    userDailyRecipients: cap(c.env.USER_DAILY_RCPT, 200),
    publicDailyRecipientsGlobal: cap(c.env.PUBLIC_DAILY_RCPT_GLOBAL, 5000),
    registrationQuotaBytes: registrationQuotaBytes(c.env),
    registrationDomain: registrationDomain(c.env),
  };
}
