// Username rules. The pattern is part of the frozen API contract (GET /auth/register/config).
export const REGISTRATION_DOMAIN_DEFAULT = "unlistd.xyz";
export const USERNAME_MIN = 3;
export const USERNAME_MAX = 32;
export const USERNAME_PATTERN_SOURCE = "^[a-z0-9](?:[a-z0-9]|[._-](?=[a-z0-9])){1,30}[a-z0-9]$";
const USERNAME_PATTERN = new RegExp(USERNAME_PATTERN_SOURCE);

/** Compared after removing separators, so `post.master` and `no-reply` are caught as well. */
export const RESERVED_USERNAMES: ReadonlySet<string> = new Set(
  [
    "admin", "administrator", "root", "postmaster", "hostmaster", "webmaster", "abuse", "security", "noreply", "donotreply",
    "support", "info", "mail", "mailer", "maildaemon", "mailerdaemon", "daemon", "contact", "help", "helpdesk", "billing",
    "privacy", "legal", "compliance", "sales", "marketing", "press", "media", "jobs", "careers", "team", "staff", "system",
    "sysadmin", "owner", "office", "hello", "hi", "service", "services", "status", "api", "www", "web", "ftp", "smtp", "imap",
    "pop", "pop3", "ns", "ns1", "ns2", "dns", "dmarc", "dkim", "spf", "spam", "nobody", "null", "undefined", "test", "testing",
    "unlistd", "unlisted", "login", "signin", "signup", "register", "account", "accounts", "recover", "recovery", "password",
    "terms", "tos", "feedback", "newsletter", "notifications", "notification", "alerts", "alert", "bounce", "bounces",
    "mailbox", "user", "users", "official", "ceo", "cto", "cfo", "founder", "moderator", "mod",
  ].map((n) => n.replace(/[._-]/g, "")),
);

/** Any name that CONTAINS one of these (after separators are stripped) is reserved: look-alikes such as admin1 or support-team. */
export const RESERVED_SUBSTRINGS: readonly string[] = ["admin", "support", "security", "abuse", "postmaster", "unlistd", "official", "billing", "noreply", "staff", "team"];

/** RFC 2142 role mailboxes plus a few related names, reserved as exact (separator-stripped) names. */
const RFC_2142_NAMES: readonly string[] = ["info", "marketing", "sales", "support", "abuse", "noc", "security", "postmaster", "hostmaster", "usenet", "news", "webmaster", "www", "uucp", "ftp", "ssl", "cert"];
for (const n of RFC_2142_NAMES) (RESERVED_USERNAMES as Set<string>).add(n);

export type UsernameCheck = { ok: true; username: string } | { ok: false; reason: "invalid" | "reserved" };

/** Lower-cases (comparison is case-insensitive) and validates; whitespace is not trimmed, it is invalid. */
export function checkUsername(raw: string): UsernameCheck {
  const username = raw.toLowerCase();
  if (username.length < USERNAME_MIN || username.length > USERNAME_MAX || !USERNAME_PATTERN.test(username)) return { ok: false, reason: "invalid" };
  const squashed = username.replace(/[._-]/g, "");
  if (RESERVED_USERNAMES.has(squashed) || RESERVED_SUBSTRINGS.some((word) => squashed.includes(word))) return { ok: false, reason: "reserved" };
  return { ok: true, username };
}
