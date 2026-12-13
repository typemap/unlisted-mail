# Mail API contract

The Worker (`apps/worker`) and the web client (`apps/web`) both implement against this document; change it together with the code.
All routes are under `/api/v1`, need a session, and require CSRF headers on unsafe methods (as in auth).

## Ids
- `mailboxId`: Neon `mailboxes.id` (UUID). It is the ONLY account id the browser ever sees. Stalwart account ids never reach the browser.

## Administration (admin role)

| Method | Path | Body / result |
|---|---|---|
| GET | `/domains` | `[{id, name, status, verificationMode, catchAllEnabled, provisionStatus, createdAt}]` |
| POST | `/domains` | `{name}` → domain (idempotent by name). Creates it in Stalwart (DKIM automatic). |
| GET | `/domains/:id/dns` | `{records:[{type, host, value, ttl, purpose}], mode:"local"|"public"}` from Stalwart's zone data plus our MX/SPF/DMARC/MTA-STS/TLS-RPT |
| POST | `/domains/:id/verify` | public mode: DNS-over-HTTPS check of the records; local mode: marks simulated. Returns per-record status. |
| GET | `/mailboxes` | `[{id, address, displayName, domainId, quotaBytes, usedBytes, disabled, receiveEnabled, provisionStatus}]` (the user's own) |
| POST | `/mailboxes` | `{localPart, domainId, displayName?, quotaBytes?}` → mailbox. Provisions the account in Stalwart and mints a per-mailbox API key that is limited to JMAP (no SMTP AUTH, no IMAP); the key is stored encrypted (F-08). |
| GET | `/mailboxes/:id/usage` | `{usedBytes, quotaBytes}` |
| GET | `/aliases` | `[{id, address, mailboxId, isCatchAll, disabled}]` |
| POST | `/aliases` | `{localPart, domainId, mailboxId}`; catch-all with `localPart:"*"`, off by default |
| POST | `/domains/reconcile` | runs the reconciler and returns a drift report (no deletions) |

Disable, delete and credential reset are CLI-only: the Worker's provisioning key is create-only, so it cannot change an existing account (a key that could would be able to take over any mailbox). Per-user maximum counts (domains 10, mailboxes 50, aliases 200; env vars `MAX_DOMAINS_PER_USER`, `MAX_MAILBOXES_PER_USER`, `MAX_ALIASES_PER_USER`, defaults in `wrangler.jsonc`, invalid values fall back to the default) answer **409 `quota_exceeded`** for a NEW object; the check runs before Stalwart is called.

## Mail (JMAP gateway)

| Method | Path | Notes |
|---|---|---|
| POST | `/jmap` | Standard JMAP request (RFC 8620/8621). `accountId` values are `mailboxId`s. The Worker validates it with `validateJmapRequest`, splits it per account, forwards each part with that mailbox's key, and rewrites `accountId`s in responses back to `mailboxId`s. Method allowlist and limits: ARCHITECTURE §5 and §10 F-04 (`limit` ≤ 200 required on queries; `EmailSubmission/set` needs a literal envelope whose `mailFrom` is one of the mailbox's addresses). Errors use the JMAP error format. |
| GET | `/jmap/session` | `{accounts:{[mailboxId]:{name, isPersonal:true}}, primaryAccounts, capabilities}`, a filtered session; the browser never sees Stalwart's own. |
| POST | `/jmap/upload/:mailboxId` | raw body → `{blobId, type, size}`; size limit 25 MiB (413 above it, with or without a declared length) |
| GET | `/jmap/download/:mailboxId/:blobId/:name` | always `application/octet-stream`, `Content-Disposition: attachment`, `nosniff`, `CSP: sandbox` (F-03) |
| GET | `/jmap/events?mailboxIds=…` | SSE relay of state changes. The session is re-checked on each heartbeat (F-11). The client falls back to `*/changes` polling. At most 5 open streams per session (429 `too_many_streams`). |
| GET | `/health` | Public, static `{"status":"ok"}`. No database or Stalwart call, no version. |
| GET | `/health/details` | Admin session. `{status, version, checks:{database, stalwart}}`, 503 when a check is down. |

Sending: the UI marks a message "sent" only after `EmailSubmission/set` succeeds. The client puts an idempotency key in `Email/set` as the `keywords` entry `$pm-idem-<uuid>`, and the Worker keeps a 10-minute dedupe so a repeated submission with the same key is rejected.

Unified inbox: the client queries each mailbox (one JMAP request with one `Email/query` per account) and merges the results by `receivedAt`.

## Gateway rules

**Allowed Email objects.** `Email/set` create/update and `EmailSubmission/set` `onSuccessUpdateEmail` accept only an allowlist of properties. Create: `mailboxIds, keywords, receivedAt, sentAt, from, to, cc, bcc, replyTo, sender, subject, inReplyTo, references, messageId, bodyValues, bodyStructure, textBody, htmlBody, attachments`; body parts: `partId, blobId, type, name, disposition, cid, charset, language, location, subParts` (depth at most 8). Update: `keywords`, `mailboxIds` and their patch paths. Any `header:*` or `headers` property, at the top level or inside any body part, is refused with **403 `header_property_forbidden`**. Anything else unknown is **400 `invalid_arguments`**. **`Email/import` is not a gateway method** (the client does not use it): it is refused with 400 `method_not_allowed`, so nothing can be imported from an uploaded blob. **No control characters:** every string of an `Email/set` create/update object (values AND object keys: subject, address names, keywords, mailbox ids, body part fields, ...) is refused with 400 `invalid_arguments` if it contains a C0 control (U+0000-U+001F, including TAB, CR, LF), DEL, U+0085, U+2028 or U+2029; the only exception is the text of a body value (`bodyValues.<id>.value`), which may contain TAB, CR and LF. `messageId`, `references` and `inReplyTo` items must be msg-ids in the JMAP form `id-left@id-right` (no angle brackets): printable ASCII, no whitespace, no `<` `>`, exactly one `@`, at most 250 characters.

**Addresses.** Every `email` in `from, sender, to, cc, bcc, replyTo` (Email/set) and in an EmailSubmission `envelope` (`mailFrom`, `rcptTo`) must be EXACTLY a strict addr-spec: ASCII only, one `@`, local part a dot-atom (RFC 5322 atext and dots; no leading, trailing or double dot; at most 64 characters), domain LDH labels separated by dots (punycode `xn--` is plain LDH; labels 1..63, no leading or trailing hyphen), at most 254 characters in total, and no space, `<>`, quote, parenthesis, comma, semicolon, colon or backslash. Nothing is trimmed or normalised: any other input is **400 `invalid_arguments`**. Allowed senders are compared case-insensitively. The raw `From` line of the stored message must be `<addr>`, `name <addr>`, `"name" <addr>` or `=?charset?q?..?= <addr>` with exactly one `<...>` and the addr an allowed sender, otherwise `forbiddenFrom`; the same holds for `Sender`. The raw scan also treats U+0085, U+2028 and U+2029 as malformed.

**Body part strings.** `type` must be exactly `type/subtype` (RFC 2045 tokens, no parameters, no `;`); `disposition` must be `inline`, `attachment` or null; `charset` a token of at most 40 characters; `cid` and `location` contain no whitespace, `<`, `>` or control characters; each `language` item is a language tag (`en`, `it-IT`). Anything else is 400 `invalid_arguments`.

**Creation ids** are unique per request (across calls, methods and accounts): reuse is **400 `duplicate_creation_id`**.

**Two-phase submission.** A request with `EmailSubmission/set` (create) is forwarded in segments: first everything before the submission; then, for every email to be submitted, the gateway reads the message Stalwart STORED (`header:From:asAddresses:all`, `header:Sender:asAddresses:all`) and requires exactly one From, at most one Sender, and every address in the mailbox's allowed senders (the mailbox address plus its ACTIVE aliases; pending aliases are not senders; `Identity/get` lists only these). Only then the submission is forwarded, with `#creationId` resolved to the real id. The gateway ALSO downloads the raw header block of the stored message (up to the first empty line, at most 256 KiB) and scans it with its own simple scanner, independent of the server parser: no bare CR, no bare LF, no NUL or other C0 control except TAB, no orphan continuation line, exactly one line named `From` (case-insensitive, whitespace before the colon allowed) and at most one named `Sender`. A From/Sender violation answers `forbiddenFrom`; a malformed header block (or an unreadable blob id) answers `invalidProperties`. This check runs immediately before the submission is forwarded, also for a real email id (one not created in this request), which must still carry the idempotency keyword the claim was taken for. If the check fails the submission is not forwarded, the draft is left, and the call answers 200 with `notCreated: {<key>: {type: "forbiddenFrom"}}` (or `invalidProperties` with `properties:["emailId"]` when the email does not exist). The response keeps the request's call order and callIds (one `methodResponses` array). Back-references and creation ids that point into an earlier segment are resolved by the gateway.

**Errors.** `description` texts from Stalwart are never passed on: method errors and per-object SetErrors carry a known `type` and a fixed text per type (unknown types become `serverFail`).

**Limits (defaults).**

| Limit | Value | Answer |
|---|---|---|
| Recipients per request, per mailbox (all submissions together) | 50 | 400 `too_many_recipients` |
| Recipients per mailbox per 24 h (fixed window, stored in Neon `rate_limits`, scope `send:budget`; env var `SEND_DAILY_RECIPIENTS`, 1..100000) | 500 | 429 `send_budget_exceeded` + `Retry-After`, nothing forwarded. A submission Stalwart refuses gives its recipients back. |
| Recipients per USER per 24 h over all mailboxes (scope `send:user`, key = user id; env var `SEND_DAILY_RECIPIENTS_PER_USER`, 1..100000), in addition to the per-mailbox budget | 1000 | 429 `send_budget_exceeded` + `Retry-After`, nothing forwarded; refunded like the mailbox budget |
| Domains per user (env var `MAX_DOMAINS_PER_USER`), checked before Stalwart is called; a repeat of an existing domain is still 200 | 10 | 409 `quota_exceeded` |
| Mailboxes per user (`MAX_MAILBOXES_PER_USER`), same rule | 50 | 409 `quota_exceeded` |
| Aliases per user, over the user's mailboxes (`MAX_ALIASES_PER_USER`), same rule | 200 | 409 `quota_exceeded` |
| Admin `POST` routes (`/domains`, `/domains/reconcile`, `/domains/:id/verify`, `/mailboxes`, `/aliases`) per session per minute | 30 | 429 `rate_limited` + `Retry-After` |
| `POST /jmap` per session per minute | 120 | 429 problem+json `rate_limited` + `Retry-After` |
| `POST /jmap/upload/*` per session per minute | 20 | 429 `rate_limited` + `Retry-After` |
| Uploads in flight per session (per isolate) | 2 | 429 `too_many_uploads` |
| Open SSE streams per session (per isolate) | 5 | 429 `too_many_streams` |
| Upload size | 25 MiB | 413 |
| Calls per request / objects per set / query limit | 16 / 100 / 200 | as before |

Downloads: a blob id that is dot-only or contains `..` answers 404 and is never sent upstream; a file name with dots-only, `..` or separators is replaced by `download` in the upstream URL (the browser still gets its own sanitised name in `Content-Disposition`).

Login, second factor and `totp/confirm` reserve an attempt atomically BEFORE hashing (one `INSERT .. ON CONFLICT DO UPDATE`; a success clears or refunds it). There is no concurrency cap on Argon2 itself (the hash is synchronous, so such a cap could never trigger); the bound on hashing work is that reservation, per IP and per account.

## Registration (public)

All under `/api/v1`. Public routes; POSTs need the same CSRF headers as login (`Origin`, `X-Requested-With: private-mail`) and `Content-Type: application/json`. Errors use `{error:{code,message}}`.

| Route | Answer |
|---|---|
| `GET /auth/register/config` | `{open, domain, domains: string[], username:{min,max,pattern}, password:{minLength}, pow:{algorithm:"sha256-leading-zero-bits"}}` (`open` is false when `REGISTRATION_OPEN=false`; `domains` lists every registration domain, `domain` is the default = `domains[0]`) |
| `GET /auth/register/username?u=&d=` | `{available, reason?: "taken"\|"reserved"\|"invalid"}`; optional `d` is a domain from `domains` (default `domain`), any other value answers `{available:false, reason:"invalid"}`; 30 per minute per IP |
| `POST /auth/register/challenge` | `{challenge, difficulty, expiresAt}`; 10 per minute per IP; 403 `registration_closed` when closed |
| `POST /auth/register` | body `{username, password, acceptTerms: true, challenge, counter, domain?}` (`domain` must be one of `domains`, default `domain`) -> 201 `{user:{id,login,role:"user"}, mailbox:{id,address}, recoveryPhrase: string[12]}` and the session cookie |
| `POST /auth/recover` | body `{login, recoveryPhrase, newPassword}` -> 200 `{recoveryPhrase: string[12]}` (the NEW phrase); revokes all sessions |

**Proof of work.** `challenge = base64url(payload) "." base64url(HMAC-SHA256)`; the payload carries a random nonce, an IP tag, the expiry (5 min) and the difficulty. The client finds a decimal `counter` so that `SHA-256(challenge + ":" + counter)` (UTF-8 of the ASCII string) has at least `difficulty` leading zero bits (`REGISTER_POW_BITS`, 16..26, default 20, plus 1 bit for every 20% of the global daily registration cap already used, at most 26; the final value is inside the signed payload). A challenge is bound to the IP that asked for it and works once.

**Username.** 3-32 characters matching `pattern`, compared case-insensitively (send lower-case). The login is `<username>@<domain>`. Reserved: a fixed list (admin, postmaster, abuse, root, ...), compared without separators, any name that CONTAINS admin, support, security, abuse, postmaster, unlistd, official, billing, noreply, staff or team, the RFC 2142 names (info, marketing, sales, noc, news, usenet, hostmaster, webmaster, www, uucp, ftp, ...), and any address that already has a mailbox or alias.

**Registration errors.** 403 `registration_closed` · 400 `invalid_domain` (domain not in the list) · 400 `invalid_request` (malformed body) · 400 `invalid_username` · 409 `username_reserved` · 409 `username_taken` · 400 `terms_required` · 400 `weak_password` (12+ characters and not on the bundled common-password list; also applies to the `/auth/recover` new password) · 503 `ip_unavailable` (challenge, register and recover when `CF-Connecting-IP` is missing or invalid; the request is not counted in a shared bucket and an ops line is logged) · 400 `pow_invalid` / `pow_expired` / `pow_reused` · 429 `rate_limited` with `Retry-After` (3 per IP and 300 overall per 24 h) · 502 `upstream_unavailable` (the mailbox could not be created; nothing is left behind) · 503 `registration_unavailable` (the domain is not provisioned).

**Order.** validate body -> proof of work (verify, then consume) -> limits -> Argon2 (password and phrase) -> user row (`role: "user"`) -> mailbox on the registration domain (`REGISTRATION_QUOTA_BYTES`, default 250 MiB, owner = the new user; the domain stays admin-owned) -> session. If the mail server created the account but the database step failed, the user is disabled, an operator log line is written and the account is repaired with the admin CLI.

**Recovery phrase.** 12 words from the BIP-39 English list, chosen with the crypto RNG, shown once; only an Argon2id hash of the normalized phrase (lower-case, single spaces) is stored. `/auth/recover` reserves attempts before hashing, with the login policy (per IP, per account and IP, account-wide), and answers every mismatch with the same 401 `invalid_recovery`. 429 `rate_limited` carries `Retry-After`. A successful recovery sets the new password, revokes every session, rotates the phrase and writes a security event.

**New-account limits.** For `NEW_ACCOUNT_DAYS` (7) after registration, an `EmailSubmission/set` is refused with 400 `new_account_recipient_limit` when a message has more than `NEW_ACCOUNT_MAX_RCPT_PER_MSG` (10) recipients, and the daily recipient budget is capped at `NEW_ACCOUNT_DAILY_RCPT` (30) per 24 h (user and mailbox budgets). Afterwards role `user` keeps a permanent ceiling of `USER_DAILY_RCPT` (200) recipients per 24 h (user and mailbox budgets), and all role `user` accounts together are capped at `PUBLIC_DAILY_RCPT_GLOBAL` (5000) recipients per 24 h; a refused or failed submission gives its recipients back to every budget. A user row that is missing, or a role `user` without a registration time, is treated as a new account. Administrators keep the normal limits.

**Client IP keys.** All per-IP limits (login, recovery, registration, challenge, username check) key on the IPv4 address, or on the /64 prefix of an IPv6 address (`2001:db8:1:2::/64`); an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) counts as that IPv4.

**Recovery limits.** A successful recovery does not refund the per-IP reservation, and an account can be recovered successfully at most 3 times per 24 h (429 `rate_limited`).

**Role `user`.** Can use `/auth/*`, `/sessions`, `/devices`, `/browser-sync`, `/jmap*` for the own mailbox. All of `domains`, `mailboxes` and `aliases` stay admin-only (403 `forbidden`).

Variables (`wrangler.jsonc`, top level and `env.production`): `REGISTRATION_OPEN`, `REGISTRATION_DOMAIN`, `REGISTRATION_DOMAINS` (comma separated, lower-cased, first = default; falls back to `REGISTRATION_DOMAIN`, then `unlistd.xyz`; every listed domain also needs an active row in the `domains` table, otherwise register answers 503 `registration_unavailable`), `REGISTER_POW_BITS`, `NEW_ACCOUNT_DAYS`, `NEW_ACCOUNT_MAX_RCPT_PER_MSG`, `NEW_ACCOUNT_DAILY_RCPT`, `USER_DAILY_RCPT`, `PUBLIC_DAILY_RCPT_GLOBAL`, `REGISTRATION_QUOTA_BYTES`.

## Browser sync (opt-in, end-to-end encrypted)

Storage for the Unlisted desktop browser's settings, bookmarks and history. The browser encrypts everything before upload; the server stores one opaque blob per user and never decodes, parses or inspects it (see `docs/SECURITY.md`, Browser sync, for the key derivation and its limits).

All under `/api/v1`, all need a session (`__Host-pm_session`); `PUT` and `DELETE` need the CSRF headers (`Origin` in `APP_ORIGIN`, `X-Requested-With: private-mail`). Errors use `{error:{code,message}}`.

| Route | Answer |
|---|---|
| `GET /browser-sync` | 200 `{revision, updatedAt, data}`: `revision` integer >= 1, `updatedAt` ISO 8601 UTC, `data` standard base64 with padding and no line breaks. 404 `not_found` when nothing is stored. |
| `PUT /browser-sync` | body `{baseRevision, data}` (`baseRevision` integer >= 0, `data` standard base64 with padding; no other keys) -> 200 `{revision, updatedAt}` with `revision = baseRevision + 1`. `baseRevision: 0` means "create, nothing stored yet". |
| `DELETE /browser-sync` | 204, also when nothing was stored (idempotent). |

**Compare-and-set.** The write is one SQL statement: `baseRevision: 0` inserts revision 1 only if the user has no row (`INSERT .. ON CONFLICT DO NOTHING`); any other value updates only if the stored revision still equals it (`UPDATE .. WHERE revision = baseRevision`). If it does not match (or `0` while a row exists, or `n > 0` while none exists), nothing is written and the answer is 409 `{error:{code:"conflict",message}, revision}` with the current revision at top level (0 when nothing is stored). Of several concurrent writers on the same base exactly one wins. The client then GETs, merges and retries with the new revision.

**Errors.** 400 `invalid_request` (not JSON, wrong types, unknown keys, `baseRevision` outside 0..2147483646, `data` empty or not strict standard base64: only `A-Z a-z 0-9 + /`, length a multiple of 4, at most two trailing `=`; url-safe alphabet and whitespace are refused) · 413 `payload_too_large` (decoded blob over 4 MiB = 4194304 bytes, or a request body over the route's limit of 4/3 of that plus 64 KiB) · 409 `conflict` · 401 `unauthenticated` · 403 `csrf_origin` / `csrf_header` · 429 `rate_limited` with `Retry-After` (60 requests per minute per USER, all methods and all of the user's sessions together) · 503 `service_unavailable` when the counter store is down (fail closed).

**Lifecycle.** Table `browser_sync` (migration `0005_browser_sync`): `user_id` primary key referencing `users` with `ON DELETE CASCADE`, `revision`, `data bytea`, `updated_at`. Deleting the account deletes the blob. Password change, password reset and `/auth/recover` leave it untouched: after a reset the old key no longer matches, and the client handles a blob it cannot decrypt (typically by offering to overwrite it). Nothing about the blob (content or size) is logged.
