import type { ActiveSession, AuthContext } from "@pm/auth";
import type { FetchLike } from "@pm/mail";

export interface Env {
  DATABASE_URL?: string;
  STALWART_URL?: string;
  STALWART_PROVISIONING_API_KEY?: string;
  /** Shared secret sent as `X-PM-Gateway` to the production Stalwart reverse proxy (32+ printable ASCII). Unset in local development. */
  STALWART_GATEWAY_SECRET?: string;
  /** Optional: id of the custom mailbox role. Discovered from existing accounts when absent. */
  STALWART_MAILBOX_ROLE_ID?: string;
  /** Root key for wrapping stored secrets (base64, 32 bytes). Never used directly (F-08). */
  CREDENTIAL_WRAP_KEY?: string;
  /** Input material for HKDF-derived rate-limit keys (32+ random characters). */
  SESSION_SECRET?: string;
  /** Recipients one mailbox may submit per 24 h (integer 1..100000). Default 500. */
  SEND_DAILY_RECIPIENTS?: string;
  /** Recipients one USER may submit per 24 h over all mailboxes (integer 1..100000). Default 1000, so creating more mailboxes does not raise the budget. */
  SEND_DAILY_RECIPIENTS_PER_USER?: string;
  /** Per-user maximum number of domains (default 10), mailboxes (50) and aliases (200); invalid values fall back to the default. */
  MAX_DOMAINS_PER_USER?: string;
  MAX_MAILBOXES_PER_USER?: string;
  MAX_ALIASES_PER_USER?: string;
  /** Kill switch for public self-registration: "false" closes it; anything else (including unset) leaves it open. */
  REGISTRATION_OPEN?: string;
  /** Domain of self-registered mailboxes. Default unlistd.xyz. */
  REGISTRATION_DOMAIN?: string;
  /** Comma-separated registration domains, first = default. Falls back to REGISTRATION_DOMAIN, then unlistd.xyz. */
  REGISTRATION_DOMAINS?: string;
  /** Proof-of-work difficulty in leading zero bits, clamped to 16..26. Default 20. */
  REGISTER_POW_BITS?: string;
  /** New-account send limits. Defaults: 7 days, 10 recipients per message, 30 recipients per 24 h. */
  NEW_ACCOUNT_DAYS?: string;
  NEW_ACCOUNT_MAX_RCPT_PER_MSG?: string;
  NEW_ACCOUNT_DAILY_RCPT?: string;
  /** Permanent per-user recipients per 24 h for self-registered users (default 200) and the global ceiling over all of them (default 5000). */
  USER_DAILY_RCPT?: string;
  PUBLIC_DAILY_RCPT_GLOBAL?: string;
  /** Mailbox quota of self-registered accounts in bytes (default 262144000 = 250 MiB). */
  REGISTRATION_QUOTA_BYTES?: string;
  /** Where Argon2id runs. `local` (default, in-process) or `gateway` (the VPS gateway, via STALWART_URL + STALWART_GATEWAY_SECRET). Production uses `gateway` because the Workers free plan CPU limit is far below one Argon2id run; any other value fails closed. */
  PASSWORD_HASHER?: string;
  /** Allowed browser origin for unsafe requests. Defaults to the local Vite dev server. */
  APP_ORIGIN?: string;
}

/** Outbound dependencies of the mail routes. Defaults to the global fetch; tests inject their own. */
export interface MailDeps {
  /** fetch used for Stalwart (tests pin the dev certificate). */
  stalwartFetch?: FetchLike | undefined;
  /** fetch used for DNS-over-HTTPS lookups. */
  dohFetch?: FetchLike | undefined;
  /** Interval of the SSE heartbeat that re-validates the session (F-11). */
  sseHeartbeatMs: number;
}

export interface Variables {
  /** Injectable clock (tests). */
  clock: () => Date;
  mailDeps: MailDeps;
  auth?: AuthContext;
  session: ActiveSession;
}

export type AppEnv = { Bindings: Env; Variables: Variables };
