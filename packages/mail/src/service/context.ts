// Shared context and typed errors of the DB-backed mail services (domains, mailboxes, aliases, gateway, reconciler).
// Nothing here knows about HTTP: the Worker routes (and the local seed script) call these functions.
import type { AuthContext } from "@pm/auth";
import type { StalwartAdminClient } from "../admin.js";
import type { FetchLike } from "../http.js";

export interface MailContext extends AuthContext {
  /** Create/read-only provisioning client (the Worker's key is create-only by design). */
  readonly admin: StalwartAdminClient;
  /** Base URL of Stalwart (`STALWART_URL`). */
  readonly stalwartUrl: string;
  /** Outbound fetch (injectable; tests pin the dev certificate). */
  readonly fetch?: FetchLike | undefined;
  /** Recipients one mailbox may submit per 24 h (`SEND_DAILY_RECIPIENTS`). Defaults to 500. */
  readonly dailySendRecipients?: number | undefined;
  /** Recipients one user may submit per 24 h over all mailboxes (`SEND_DAILY_RECIPIENTS_PER_USER`). Defaults to 1000. */
  readonly dailySendRecipientsPerUser?: number | undefined;
  /** Per-user maximum number of domains / mailboxes / aliases. Defaults: 10 / 50 / 200. */
  readonly maxDomainsPerUser?: number | undefined;
  readonly maxMailboxesPerUser?: number | undefined;
  readonly maxAliasesPerUser?: number | undefined;
  /** Limits for accounts younger than `days` since self-registration. Unset: no new-account throttle. */
  readonly newAccount?: { readonly days: number; readonly maxRecipientsPerMessage: number; readonly dailyRecipients: number } | undefined;
  /** Permanent per-user ceiling (recipients per 24 h) for role `user`. Defaults to 200. */
  readonly userDailyRecipients?: number | undefined;
  /** Global ceiling (recipients per 24 h) over all role `user` accounts. Defaults to 5000. */
  readonly publicDailyRecipientsGlobal?: number | undefined;
  /** Mailbox quota of self-registered accounts in bytes. Defaults to 250 MiB. */
  readonly registrationQuotaBytes?: number | undefined;
  /** Domain that self-registered users get their mailbox on (default unlistd.xyz). */
  readonly registrationDomain?: string | undefined;
  /** Every domain self-registration accepts (first = default). When absent, only `registrationDomain`. */
  readonly registrationDomains?: readonly string[] | undefined;
}

export const DEFAULT_MAX_DOMAINS = 10;
export const DEFAULT_MAX_MAILBOXES = 50;
export const DEFAULT_MAX_ALIASES = 200;

export type MailErrorCode =
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "domain_not_active"
  | "needs_repair"
  | "upstream_unavailable"
  | "provision_failed"
  | "key_unavailable"
  | "quota_exceeded";

/** Safe to expose: the message never carries secrets, SQL or upstream bodies. */
export class MailServiceError extends Error {
  readonly code: MailErrorCode;
  constructor(code: MailErrorCode, message: string) {
    super(message);
    this.name = "MailServiceError";
    this.code = code;
  }
}

export const MAILBOX_JMAP_PURPOSE = "mailbox_jmap";
export const DEFAULT_QUOTA_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_REGISTRATION_QUOTA_BYTES = 250 * 1024 * 1024;
export const MIN_QUOTA_BYTES = 1024 * 1024;
export const MAX_QUOTA_BYTES = 100 * 1024 * 1024 * 1024;

export const ADDRESS_SEPARATOR = "@";
