# unlisted Mail desktop — design (phase 1)

Status: phase 1 implemented (December 2026). Tauri 2 chosen over a pure-Rust UI.

## Scope of phase 1 (Windows only)

- Multiple accounts over IMAP (TLS) + SMTP (submission 465/587). Password / app-password auth only (Gmail and
  Outlook OAuth2 are phase 2/3).
- Account setup from the email address: provider presets (Gmail, Outlook/Hotmail, Yahoo, iCloud, Fastmail, unlisted),
  then autoconfig (`autoconfig.<domain>`, Mozilla ISPDB), then manual host/port entry. A connection test before saving.
- Unified inbox + per-account folders (IMAP special-use: Inbox, Sent, Drafts, Archive, Junk, Trash).
- Sync: headers first (newest first, windowed), bodies on demand + prefetch of the latest N, flags two-way, IDLE on
  INBOX for push, periodic poll for other folders, CONDSTORE/QRESYNC when the server has them, UIDVALIDITY handling.
- Read (HTML sanitized in Rust, rendered in a sandboxed iframe, remote images blocked until allowed per message),
  compose / reply / reply-all / forward, attachments (open/save, attach from disk), drafts saved to the server,
  move / archive / delete / mark read / star, local full-text search, offline reading.
- Privacy: no telemetry, no remote content by default, credentials in Windows Credential Manager (never in files or
  the database), local store encrypted at rest with a key kept in Credential Manager.
- Look: the unlisted design language of `apps/web` / `packages/ui` (navy, mint mail accent, Hanken Grotesk + Geist
  Mono), custom title bar in the same frame style.

Out of phase 1: OAuth2 (Gmail/Outlook), JMAP-native unlisted accounts, macOS/Linux builds, auto-update, code signing,
PGP, calendar/contacts.

## Layout

`apps/desktop/` inside this pnpm workspace:

- `apps/desktop/src-tauri/` — Rust (Tauri 2). Crate structure inside `src/`: `accounts` (setup, autoconfig, presets,
  secrets via `keyring`), `imap` (connection pool, sync engine, IDLE), `smtp` (lettre), `mime` (mail-parser, building
  with mail-builder or lettre), `sanitize` (ammonia + remote-content rewrite), `store` (SQLite via rusqlite/sqlx with
  SQLCipher or equivalent; FTS5 for search), `commands.rs` (Tauri commands), `events.rs`.
- `apps/desktop/src/` — React + TypeScript + Vite UI, reusing `@pm/ui` tokens and fonts. Talks to Rust only through
  `src/ipc/` (typed wrappers). `src/ipc/mock.ts` implements the same API in memory so the UI runs in a plain browser
  (`pnpm --filter ./apps/desktop dev:mock`) and in tests.
- Types shared by generating TypeScript from Rust (`ts-rs` or `specta`) into `apps/desktop/src/ipc/bindings/`. Until
  generation exists, `src/ipc/types.ts` below is the contract and Rust mirrors it with serde (`camelCase`).

## IPC contract (v1)

All commands are async and return `Result<T, AppError>`; `AppError = { code: string; message: string }` with codes:
`auth_failed`, `network`, `tls`, `not_found`, `invalid_input`, `server`, `storage`, `cancelled`, `internal`.

Types:

```ts
type AccountId = string; type FolderId = string; type MessageId = string; // opaque, stable locally
interface Account { id: AccountId; email: string; displayName: string; provider: "gmail"|"outlook"|"yahoo"|"icloud"|"fastmail"|"unlisted"|"custom"; color: string; status: "ok"|"syncing"|"offline"|"auth_error"|"error"; lastSyncAt: string|null }
interface ServerConfig { imapHost: string; imapPort: number; imapSecurity: "tls"|"starttls"; smtpHost: string; smtpPort: number; smtpSecurity: "tls"|"starttls"; username: string }
interface DiscoveredConfig { config: ServerConfig; source: "preset"|"autoconfig"|"ispdb"|"guess"; note?: string /* e.g. "Gmail needs an app password" */ }
interface Folder { id: FolderId; accountId: AccountId; name: string; path: string; role: "inbox"|"sent"|"drafts"|"archive"|"junk"|"trash"|null; unread: number; total: number }
interface Address { name: string|null; email: string }
interface MessageSummary { id: MessageId; accountId: AccountId; folderId: FolderId; threadId: string; from: Address[]; to: Address[]; subject: string; snippet: string; date: string; unread: boolean; starred: boolean; hasAttachments: boolean }
interface Attachment { id: string; filename: string; mimeType: string; size: number; inline: boolean }
interface MessageDetail extends MessageSummary { cc: Address[]; bcc: Address[]; replyTo: Address[]; messageIdHeader: string|null; html: string|null /* sanitized */; text: string|null; remoteContentBlocked: number; attachments: Attachment[] }
interface Draft { id?: MessageId; accountId: AccountId; to: Address[]; cc: Address[]; bcc: Address[]; subject: string; html: string|null; text: string; inReplyTo?: MessageId; forwardOf?: MessageId; attachments: { path: string }[] }
interface Page<T> { items: T[]; nextCursor: string|null }
type MailboxRef = { kind: "unified"; role: "inbox"|"sent"|"drafts"|"archive"|"junk"|"trash"|"starred"|"unread" } | { kind: "folder"; folderId: FolderId };
```

Commands:

| Command | Args | Returns |
|---|---|---|
| `discover_config` | `{ email }` | `DiscoveredConfig` |
| `test_connection` | `{ email, password, config }` | `void` |
| `add_account` | `{ email, displayName, password, config }` | `Account` (starts initial sync) |
| `remove_account` | `{ accountId }` | `void` (deletes local data and stored secret) |
| `list_accounts` | — | `Account[]` |
| `list_folders` | `{ accountId? }` | `Folder[]` |
| `list_messages` | `{ mailbox: MailboxRef, cursor?, limit }` | `Page<MessageSummary>` (newest first, from local store) |
| `get_message` | `{ id }` | `MessageDetail` (fetches body if missing) |
| `load_remote_content` | `{ id }` | `MessageDetail` (html with remote images allowed for this message only) |
| `set_flags` | `{ ids, unread?, starred? }` | `void` (optimistic local update, then server) |
| `move_messages` | `{ ids, to: { role } \| { folderId } }` | `void` |
| `delete_messages` | `{ ids }` | `void` (to Trash; permanent if already in Trash) |
| `search` | `{ query, accountId?, cursor?, limit }` | `Page<MessageSummary>` (local FTS) |
| `save_draft` | `{ draft }` | `MessageId` |
| `send` | `{ draft }` | `void` (SMTP, then append to Sent if the server does not) |
| `save_attachment` | `{ messageId, attachmentId, path }` | `void` |
| `open_attachment` | `{ messageId, attachmentId }` | `void` (temp file, OS default app) |
| `sync_now` | `{ accountId? }` | `void` |

Events (Rust → UI): `account_status` `{ accountId, status, error? }`, `sync_progress` `{ accountId, folderId, done, total }`,
`messages_changed` `{ accountId, folderIds }`, `new_mail` `{ accountId, count }` (also a Windows notification).

## Security rules

- Passwords only in Windows Credential Manager (`keyring`), never logged, never sent to the UI after setup.
- TLS everywhere (rustls with platform roots); no plaintext IMAP/SMTP option in phase 1.
- HTML sanitized in Rust before it reaches the UI; the UI renders it in an iframe with `sandbox` (no scripts, no
  same-origin) and a strict CSP; remote images replaced with placeholders until `load_remote_content`.
- Tauri: minimal capabilities (no shell, no arbitrary fs from the UI; file paths only through dialog-picked paths),
  strict app CSP, `withGlobalTauri` off.
- No network calls except to the configured mail servers and autoconfig lookups (which the setup screen discloses).

## Contract amendments (v1.1)

- Wiring: Vite binds `127.0.0.1:1420` (`devUrl`), `frontendDist` = `../dist`. The main window is created in Rust
  (`"create": false` in `tauri.conf.json`) so navigation can be guarded.
- App CSP: `img-src 'self' data: blob: https:`, `frame-src 'self' about: data: blob:`; the sandboxed mail frame
  carries its own stricter CSP (https images only after consent).
- Capabilities (main window): `core:event:default`, window minimize/toggle-maximize/close/is-maximized/start-dragging,
  `dialog:allow-open|save`, `opener:allow-open-url` scoped to the five provider help hosts. No shell, no notification
  plugin in JS (the new-mail toast is raised from Rust; counts only, never sender/subject).
- New commands: `update_account { accountId, displayName?, password?, config? } -> Account` (tests the connection when
  password/config change, then restarts the account worker); `list_thread { threadId } -> MessageSummary[]` (oldest
  first; References root / Message-ID, fallback `subj:<account>:<normalized subject>` for replies without headers; no
  X-GM-THRID yet); `delete_draft { id } -> void`; `open_external { url } -> void` (re-validates http/https/mailto).
- `MessageDetail.remoteContentAllowed: boolean`, persisted per message after `load_remote_content`.
- `Draft.attachments[]` items are `{ path }` or `{ messageId, attachmentId }`; with `forwardOf` set, the original's
  non-inline attachments are copied automatically (de-duplicated against explicit entries).
- Links: sanitizer keeps `href` (http/https/mailto/tel), adds `rel="noopener noreferrer" target="_blank"`. The webview
  denies every external navigation / new window and emits `link_requested { url }`; the UI confirms and calls
  `open_external`.
- Message and folder ids are never reused (AUTOINCREMENT) but a UIDVALIDITY reset re-creates messages with new ids.
- Local store: whole-database AEAD snapshot (XChaCha20-Poly1305), key in Windows Credential Manager. This is NOT
  SQLCipher: the database lives in RAM while the app runs and is written encrypted (debounced, ~3 s) and at exit.

## Contract amendments (v1.2) — unlisted accounts over the API

unlisted accounts do NOT use IMAP/SMTP (the hosted Stalwart keeps IMAP closed, and direct SMTP would bypass the
API's send guards and new-account limits). The desktop app signs in to the same HTTPS API as the web client
(`https://unlistd.xyz/mail/api/v1`, see `docs/API_MAIL.md`, `apps/worker/src/routes/*`, and the browser JMAP client in
`apps/web/src/mail/jmap/` as reference) and syncs over JMAP through `/jmap`, `/jmap/session`, `/jmap/upload/:mailboxId`,
`/jmap/download/...`, `/jmap/events` (SSE push).

- `DiscoveredConfig` gains `accountType: "imap" | "unlisted"`. For `@unlistd.xyz` addresses: `accountType: "unlisted"`,
  `source: "preset"`, empty IMAP/SMTP config, note "Sign in with your unlisted password".
- New command `add_unlisted_account { email, password, totpCode?, displayName? }` → `Account`. Errors: `auth_failed`,
  `totp_required` (password ok, 2FA code needed: the UI asks for the 6-digit code or a recovery code and calls again with
  `totpCode`), `totp_invalid`, `rate_limited` (with `retryAfterSeconds` in the message or a field), `network`, `server`.
  New AppError codes: `totp_required`, `totp_invalid`, `rate_limited`.
- Session: the API session cookie (`__Host-pm_session`) is stored in Windows Credential Manager, never the password.
  When the API answers 401, the account goes to `auth_error`; `update_account { accountId, password, totpCode? }`
  re-signs in (same `totp_required` flow). `remove_account` also calls `POST /auth/logout`.
- Requests send `Origin: https://unlistd.xyz` and `X-Requested-With: private-mail` (the API's CSRF rules), plus a
  `User-Agent: unlisted-mail-desktop/<version>`. TLS with platform roots; host fixed to `unlistd.xyz` (no user-editable
  API host in phase 1).
- Sync maps JMAP Mailbox/Email/Thread into the same local store and the same commands/events as IMAP accounts
  (`list_messages`, `get_message`, flags, move, delete, drafts, send via the API's EmailSubmission path, `list_thread`
  by JMAP threadId, attachments via upload/download). Push via `/jmap/events`, fallback `Email/changes` polling.
  Respect the API's errors (send limits → `server` with the API message).

### Implementation notes (v1.2)

- `AppError` gains an optional `retryAfterSeconds: number`, present only on `rate_limited` (taken from the API's
  `Retry-After` header; the message also says "Try again in ..."). Other 429s (send budget, JMAP rate limit) are
  `server` errors whose message carries the API text, e.g. `send_budget_exceeded: Daily sending limit reached ...`.
- Commands: `add_unlisted_account { email, password, totpCode?, displayName? }`; `update_account` takes an extra
  `totpCode?` (unlisted accounts: `password` re-signs in, `config` is ignored); `list_thread` stays `{ threadId }`.
  `totpCode` is a 6-digit TOTP or a recovery code (anything else is sent as `recoveryCode`). When a code was sent and
  the API answers `invalid_credentials`, the error is `totp_invalid` (the API does not distinguish a wrong code from a
  wrong password at that step).
- `Account.provider === "unlisted"` for these accounts. `openExternal` accepts any http(s) link, including
  `https://unlistd.xyz/register`.
- Message `threadId` for unlisted accounts is `jmap:<accountId>:<jmapThreadId>`; `list_thread` first pulls missing
  members of the conversation from the server (Thread/get), best effort.
- Sync: Mailbox/get + Mailbox/changes, first window of 2000 newest emails via Email/query, then Email/changes from the
  stored state strings (`cannotCalculateChanges` => full resync). Poll 30 s without push, 120 s with `/jmap/events`
  open (reconnect with backoff up to 60 s). Bodies of the 50 newest INBOX messages are prefetched; inline (`cid`)
  images up to 1 MiB are downloaded with the body so they render like on IMAP accounts.
- Local store schema is version 2 (adds `accounts.kind/sync_json`, `folders.remote_id`, `messages.remote_id`,
  `attachments.blob_id`, `outbox.remote_id`); version 1 snapshots migrate in place.
- Debug/test builds only: `UNLISTED_API_BASE` (https, or http on loopback) and `UNLISTED_API_ORIGIN` override the API
  endpoint and the `Origin` header. Release builds ignore both and always use `https://unlistd.xyz/mail/api/v1`.

## Contract amendments (v1.3) — OAuth sign-in for Gmail and Outlook

Gmail (and Outlook) sign in through the provider's own page in the system browser, not with passwords.

- Flow: OAuth 2.0 authorization code + PKCE (S256), "installed app" loopback redirect `http://127.0.0.1:<random port>/`
  served by a one-shot listener in Rust (state checked, 5-minute timeout, the browser gets a small "You can close this
  tab" page in the unlisted style). The browser is the system default (never a webview).
- Google: auth `https://accounts.google.com/o/oauth2/v2/auth`, token `https://oauth2.googleapis.com/token`,
  scopes `https://mail.google.com/ openid email profile`, `access_type=offline`, `prompt=consent` on first sign-in.
  IMAP `imap.gmail.com:993` and SMTP `smtp.gmail.com:465` with SASL `XOAUTH2`.
- Microsoft (same code path, enabled when a client id exists): auth/token on
  `https://login.microsoftonline.com/consumers/oauth2/v2.0/…` (and `common` for work accounts), scopes
  `https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access openid email`;
  IMAP `outlook.office365.com:993`, SMTP `smtp-mail.outlook.com:587` STARTTLS, `XOAUTH2`.
- Client ids are compiled in from a gitignored local file (never committed, never in the public repo). Desktop OAuth
  client secrets are not confidential by design, but they still stay out of git.
- Refresh token in Windows Credential Manager; access tokens only in memory, refreshed before expiry. Refresh failure
  (`invalid_grant`) → account `auth_error`.
- `DiscoveredConfig` gains `oauth: "google" | "microsoft" | null` (provider supports OAuth AND a client id is compiled in).
- New commands: `add_oauth_account { provider: "google" | "microsoft", loginHint?, displayName? }` → `Account` (opens the
  browser, waits for the redirect, verifies the signed-in address, initial sync); `cancel_oauth` → `void`;
  `reauth_oauth { accountId }` → `Account`. The account email comes from the ID token / userinfo, not from the UI.
- New AppError codes: `oauth_cancelled`, `oauth_denied` (user refused consent), `oauth_unavailable` (no client id).
- `Account.auth: "password" | "oauth" | "session"` (session = unlisted API).
