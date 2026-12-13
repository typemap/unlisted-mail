# Security Requirements

Companion to `docs/THREAT_MODEL.md` (finding ids `F-nn`, threat ids `TH-*`) and `docs/ARCHITECTURE.md` (`§n`). Code comments refer to the requirement ids below (`AU-nn`, `RN-nn`, ...).
These are design requirements, not claims. Several of them cover parts that are not built yet (the OpenPGP key vault, encrypted local cache, passkeys; see the implementation status in `docs/ARCHITECTURE.md`). A control counts as working only once a test for it has been run. Values marked "default" are the shipped defaults.
This system does not provide anonymity.

## 1. Security principles

| # | Principle |
|---|---|
| P1 | Private keys stay under client control; the server never holds usable private keys or the vault passphrase (ARCH §1, §8). |
| P2 | Standard audited libraries only; no custom primitives; known-answer test vectors for every crypto path. |
| P3 | Never present different security states as equivalent; never downgrade silently. |
| P4 | The server is trusted only for what it must be: Neon holds no plaintext content; the Worker holds no private keys; Stalwart sees plaintext at SMTP reception (ARCH §1). |
| P5 | All incoming mail is hostile input. |
| P6 | Deny by default: every route needs authn and authz, except the explicitly public ones (health, login, registration, recovery); every mailbox id is checked against the session user. |
| P7 | Minimize retained metadata; no analytics, no third-party scripts; no persistent IP history. |
| P8 | Fail closed on auth, rate-limit and authorization errors. |
| P9 | If a protection cannot be guaranteed, document it and do not show an indicator for it. |
| P10 | No security claim without a test that was run. |

## 2. Message security states and UI representation

| State | Meaning | Server saw plaintext | Still readable by the server | UI label (text, not colour alone) |
|---|---|---|---|---|
| 1. Transport only | Delivered, possibly over TLS between servers; stored as received (or no encrypted-at-rest for this mailbox) | Yes, and stores it | Everything | "Not encrypted at rest" plus TLS note only when the topmost hop shows TLS |
| 2. Encrypted at rest | Body and attachments encrypted by Stalwart with the mailbox public key on delivery | Yes, during reception, spam filter and Sieve | From, To, Cc, Subject, Date, Message-ID, Received, Authentication-Results | "Stored encrypted. The server saw this message when it arrived. Subject and addresses are not encrypted." |
| 3. End-to-end (OpenPGP) | Encrypted by the sender's client to the recipient key | No | Same headers, unless protected headers hide the subject (F-15) | "End-to-end encrypted" plus signature result |
| Unknown | State cannot be established or verified (key mismatch, parse failure, registered key not verified, Q-06 not cleared) | n/a | n/a | "Encryption status unknown"; never shown as state 2 or 3 |

UI rules:

| ID | Rule |
|---|---|
| UI-01 | Each state has a distinct icon, label and accessible name. State 1 is never drawn with a lock or a success colour. States 2 and 3 never share an icon or label. |
| UI-02 | The state is computed in the client from the fetched message (OpenPGP packet structure, decryption and signature results, at-rest format) and the verified registered key. Server-provided flags are not trusted (F-16). |
| UI-03 | State 2 is not offered anywhere until Q-03 and Q-06 are verified on the running Stalwart. Until then the label is "Not verified". |
| UI-04 | Drafts show "Draft: stored on the server in plaintext" until client-side draft encryption exists (F-05). After it exists: "Draft: body encrypted, subject and recipients not". |
| UI-05 | Composer shows the outgoing state per recipient. Missing or invalid recipient key: the composer says so and requires an explicit choice (send unencrypted, or cancel). No automatic fallback. |
| UI-06 | Recipient key fingerprints are shown and can be verified. A changed key triggers a warning that blocks sending until acknowledged. |
| UI-07 | E2EE signatures: "Valid, key verified by you", "Valid, key not verified" and "Invalid or unknown key" are separate results. |
| UI-08 | SPF, DKIM, DMARC are shown as received and are distinct from encryption state. Only the topmost `Authentication-Results` from our own `authserv-id` is used (F-07). Absent means "unknown". |
| UI-09 | "Sent" is shown only after Stalwart accepts the submission (ARCH §5). |
| UI-10 | The user-facing text never says "secure", "private" or "anonymous" without naming the state and what remains visible. |

## 3. Key management and recovery

| Secret | Generated | Stored | Recoverable via | Loss consequence |
|---|---|---|---|---|
| Vault passphrase | User | Nowhere (only as Argon2-S2K-derived wrap of VK in Neon) | Recovery key | With recovery key: reset by re-wrapping VK. Without it: see below |
| Recovery key | Browser at setup, shown once | User's own storage (print/password manager). Server holds only the wrap | Vault passphrase | Same |
| Vault key (VK) | Browser, 256-bit random | Wrapped twice in `encrypted_key_bundles` (ARCH §8) | One of the two wraps | If both wraps are unopenable: private keys are unrecoverable |
| Mailbox private key | Browser (Curve25519) | Encrypted under VK | VK | Encrypted-at-rest and E2EE mail for that mailbox is permanently unreadable |
| Cache key | Browser | Wrapped by VK | Regenerated; cache can be rebuilt from the server | Cache rebuilt; no mail lost |
| Login password, TOTP, passkeys, login recovery codes | User / browser | Hashes or encrypted secrets in Neon (§7) | Login recovery codes, admin CLI | Account access lost until recovery; vault and keys are unaffected |

Requirements:

| ID | Requirement |
|---|---|
| KM-01 | Losing both the vault passphrase and the recovery key means all mail encrypted to those keys is permanently unreadable. There is no escrow, no admin reset, no server-side backdoor. This text is shown at setup and in settings. |
| KM-02 | Setup requires the user to confirm the recovery key was saved (re-enter a segment). Setup cannot complete without it. |
| KM-03 | Login password and vault are independent. A login password change or a login recovery never touches keys. Keys are never silently regenerated. |
| KM-04 | Vault passphrase change re-wraps VK only. Suspected passphrase or recovery-key compromise requires a "rotate VK" operation and, if private keys may have leaked, key rotation (F-09, R-12). |
| KM-05 | Rotation: the new key becomes active for new mail; old keys stay as retired for decryption. At-rest registration in Stalwart is updated and re-verified (Q-03). |
| KM-06 | The client pins its own key fingerprints and compares them with the registered at-rest key after unlock; mismatch blocks sending and alerts (F-02). |
| KM-07 | Minimum Argon2 S2K parameters and passphrase floor are fixed once Q-09 is answered (default: passphrase at least 12 characters or a generated passphrase option; strength meter shown). |
| KM-08 | Private keys, VK, vault passphrase and recovery key never reach the Worker or Neon in plaintext, and never enter localStorage. Lock clears VK, decrypted keys and decrypted message state. |
| KM-09 | Encrypted key backup export and private key import are supported; exports are encrypted with the vault passphrase or recovery key. Public key import/export is plain armored. |
| KM-10 | Key bundles carry a version; the client stores the highest seen and rejects lower ones. |
| KM-11 | Crypto code ships with known-answer tests (section 8) and no custom primitives. The open design points in `docs/THREAT_MODEL.md` §9 need an independent cryptographic review before implementation. |

### Browser sync (desktop browser)

The Unlisted desktop browser can, if the user opts in, store its settings, bookmarks and history on the user's mail account (`/api/v1/browser-sync`, `docs/API_MAIL.md`). The server's part is storage only:

| ID | Requirement |
|---|---|
| BS-01 | The browser encrypts before upload with XChaCha20-Poly1305. The key is derived on the client with Argon2id from the account password and the account address; the key is never sent to the server. The server stores the ciphertext as an opaque `bytea`, one row per user, and never decodes, parses or inspects it. |
| BS-02 | The route checks only the session, CSRF, the per-user rate limit (60 per minute, fail closed), strict base64 and the size (4 MiB decoded). Writes are an atomic compare-and-set on a revision number. |
| BS-03 | Nothing about the blob is logged: no content, no size, no revision tied to a user. |
| BS-04 | Account deletion deletes the blob (`ON DELETE CASCADE`). Password change, reset and recovery do not: the new password derives a different key, so the client finds a blob it cannot decrypt and must handle it (re-upload or discard); the server cannot help, by design. |

What this protects, stated honestly: a leaked database dump or backup, and an operator who only reads stored data, see ciphertext and its size and update time, nothing more. It does **not** protect against a compromised or malicious server: the password reaches the Worker at every login (it is hashed there or on the gateway), so an operator running modified code could capture it and derive the sync key from the password and the address. The key also depends on the account password, so a weak password weakens the encryption (Argon2id slows guessing, it does not prevent it). See `docs/THREAT_MODEL.md` R-17.

## 4. Authentication, sessions, CSRF, rate limiting

Values marked "default" are the shipped defaults; the rest come from ARCH §7.

| ID | Requirement |
|---|---|
| AU-01 | Admins are created only with `pnpm admin:create` against Neon; no route creates or promotes an admin. Public self-registration creates role `user` only and is guarded by proof of work, per-IP and global limits and a reserved-name list; it can be closed with `REGISTRATION_OPEN=false` (`docs/API_MAIL.md`, Registration). |
| AU-02 | Password hashing: Argon2id from an audited library that runs in Workers (`@noble/hashes`; m=32 MiB, t=3, p=1); never below the OWASP Password Storage Cheat Sheet minimum, which is enforced as a floor. PBKDF2 is capped at 100k iterations in Workers and is not used. Production may compute the hash on the VPS gateway (`PASSWORD_HASHER=gateway`); that path fails closed. |
| AU-03 | Login path does equal work for unknown users (dummy hash) and returns identical errors and similar timing (TH-AB-02). |
| AU-04 | Second factors: TOTP (RFC 6238), passkeys (audited WebAuthn server library). TOTP secrets are encrypted at rest with a purpose-specific subkey (F-08). |
| AU-05 | Recovery codes: 10 random codes with at least 64 bits of entropy each, stored hashed, single use, shown once, regeneration invalidates the old set. Using one is logged as a security event. |
| AU-06 | Session token: 256-bit random from `crypto.getRandomValues`; only the SHA-256 is stored. Cookie `__Host-` prefix, `HttpOnly; Secure; SameSite=Strict; Path=/`, no `Domain`. |
| AU-07 | Expiry: idle and absolute timeouts, both enforced server-side (default: 30 minutes idle for the client lock, 12 hours idle and 7 days absolute for the session). Rotation on login, privilege change (2FA enrolment, password change) and periodically. |
| AU-08 | Per-device session list and revocation. Revocation takes effect on the next request and closes open SSE streams within one heartbeat (F-11). |
| AU-09 | CSRF: SameSite=Strict, `Origin` check against the configured origin, and a required custom header on every unsafe method. No GET with side effects. No CORS allowance for other origins. |
| AU-10 | Rate limits (defaults): login 5 failures per account per 15 minutes with progressive delay (no hard lockout, F-10), 20 per IP hash per 15 minutes; 2FA and recovery code attempts 5 per 15 minutes; limits applied before hashing. Counters use an HMAC of the IP under a rotating Worker secret, with minutes-scale TTL. Counter store failure denies the request. |
| AU-11 | Authorization: one middleware enforces authenticated user and role per route; handlers receive `userId` only from the session. Mailbox, alias, key and contact ids are checked for ownership in the query (`WHERE user_id = ?`). Admin-only routes (`domains/*`, reconcile) check role. |
| AU-12 | Input validation: zod schemas for every body, query and parameter; unknown keys rejected; request body size limits; email addresses and domains validated against an allowlist of characters, no control characters. |
| AU-13 | Responses on `/api/*` carry `Cache-Control: no-store`. Full header set on every response: CSP, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy` (deny by default), `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Strict-Transport-Security` in production. |
| AU-14 | Security events recorded for login success/failure, 2FA change, recovery code use, session revoke, key bundle change, domain/mailbox/alias change. They contain no IP address and no content. |
| AU-15 | The JMAP gateway enforces F-04: method allowlist, argument schemas, fixed `using`, no `x:*`, no cross-account references, call and `limit` caps, envelope validation, size limits. |
| AU-16 | The Worker fetches only the configured Stalwart origin and fixed DNS resolver (TH-BD-08). No user-supplied URL is fetched. |
| AU-17 | Secrets: names documented, values only in `.dev.vars` / `.env.local` (gitignored) or the platform secret store. `STALWART_RECOVERY_ADMIN` is removed after bootstrap and CI checks for it (TH-BD-14). |

## 5. Logging policy

Applies to the Worker, the web app (console and error reporting), tests, CI, and the Stalwart configuration.

| Never log (anywhere) | Why |
|---|---|
| Message bodies, attachments, snippets, previews | Content |
| Subjects, From/To/Cc addresses, Message-ID | Metadata; not needed for diagnosis |
| Passwords, passphrases, recovery keys, recovery codes, TOTP codes or secrets | Credentials |
| Private keys, VK, cache key, wrapped bundles | Key material |
| Browser sync blobs, their size or revision | Encrypted user data; size and timing are metadata |
| Session tokens, cookies, `Authorization` headers, API keys, mailbox credentials, `CREDENTIAL_WRAP_KEY` | Secrets |
| Full request or response bodies of `/api/*` and JMAP | May contain all of the above |
| IP addresses (raw), full user-agent strings | No IP history is kept |
| `DATABASE_URL` and any connection string | Secret |
| Stack traces returned to clients | Information disclosure |

| May log | Condition |
|---|---|
| Request id, route template, HTTP status, duration | No query string values |
| Error code from `packages/shared` and internal error class | No message text containing user data |
| Opaque ids (user, mailbox, session id hashes) | Not the session token |
| Security event type and timestamp | Stored in `security_events`, not console |
| JMAP method names and counts | No arguments |

Requirements:

| ID | Requirement |
|---|---|
| LG-01 | One logging module with an allowlist of fields; no direct `console.log` of objects in Worker code (lint rule). |
| LG-02 | Cloudflare Workers observability/logpush stays off unless content-free (R-10, section 5 of the threat model). |
| LG-03 | Stalwart log level and webhooks are reviewed for subjects and addresses (Q-07). |
| LG-04 | Security tests send canary strings (a known password, subject, body, token) through auth, compose and JMAP flows and assert the canaries appear in no captured log output. |
| LG-05 | Error responses use stable error codes; no internal messages or stack traces. |

## 6. Email rendering rules

| ID | Rule |
|---|---|
| RN-01 | Sanitize with DOMPurify using a strict allowlist; remove scripts, event handlers, `javascript:` and `data:` URLs (except inline images from the message itself), forms, `iframe`, `object`, `embed`, `base`, `meta`, `link`. |
| RN-02 | Render in an `iframe` with `srcdoc` and `sandbox` that does not include `allow-scripts` or `allow-same-origin`. Add `allow-popups` only if tested (F-14). Frame has its own restrictive CSP `<meta>`. |
| RN-03 | Remote images, fonts, CSS and other resources are blocked by default by the frame CSP and by sanitizer rewriting. Loading requires explicit user consent with a privacy warning, per message (or per sender, if added later). Consent re-renders with a changed CSP. |
| RN-04 | CSS: strip `url()`, `@import`, `expression`, `position: fixed/sticky`, and anything that can overlay the app UI. Do not rely on the sanitizer alone for remote-content blocking. |
| RN-05 | Links are rewritten to an interstitial that shows the real destination and requires confirmation; `rel="noopener noreferrer"`; never prefetched; display text versus href mismatch is flagged. |
| RN-06 | Attachments: validate type by extension and sniffed content, enforce size limits, never auto-open or preview executable or script-capable types. HTML and SVG attachments are download-only. |
| RN-07 | Attachment and blob downloads are served by the Worker with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox` and a forced `application/octet-stream` unless on a small allowlist (F-03). |
| RN-08 | Plain-text messages are rendered as text, escaped; URLs are linkified only through the RN-05 path. |
| RN-09 | Phishing indicators: display-name versus address mismatch, lookalike/IDN domains (punycode shown), reply-to mismatch, failed SPF/DKIM/DMARC. Indicators are advisory and do not claim safety when absent. |
| RN-10 | Parser limits: maximum MIME depth, part count and HTML size; exceeding them shows a safe fallback (plain text or download). |
| RN-11 | App CSP: `default-src 'self'`, no inline script, strict `frame-src`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`, `frame-ancestors 'none'`. |
| RN-12 | No decrypted content in localStorage, service-worker caches or HTTP caches (TH-A-05). |

## 7. Dependency policy

| ID | Requirement |
|---|---|
| DP-01 | Crypto only from audited libraries: OpenPGP.js, Web Crypto, one Argon2id implementation, one WebAuthn server library, one TOTP implementation (RFC 6238). No hand-written primitives or protocol code. |
| DP-02 | Each new dependency needs a one-line justification (what, why, alternative considered). No unnecessary dependencies. |
| DP-03 | Lockfile committed; installs use the frozen lockfile in CI; exact or caret-pinned versions reviewed on update. |
| DP-04 | `pnpm audit` runs before every release. HIGH and CRITICAL advisories in runtime dependencies block the release unless a written exception with a due date is recorded. |
| DP-05 | No third-party scripts, fonts, analytics or CDN assets at runtime. |
| DP-06 | Install scripts of new packages are reviewed; unneeded postinstall scripts disabled. |
| DP-07 | Docker images pinned to a version tag (digest in production); the Stalwart image tag `v1` is revisited when the version is confirmed (Q-03). |
| DP-08 | Known-answer tests exist for each crypto dependency (section 8, SEC-K). |

## 8. Security test checklist

This is the target checklist. Many locations are planned paths that do not exist yet; the security tests that do exist live in `tests/security`, `tests/integration` and next to the code (`*.sec.test.ts`, `*.test.ts`). Unit tests of crypto live in `packages/crypto` alongside code; the security-relevant ones are mirrored or referenced under `tests/security`.

Functional areas:

| Area | Test id | Location | What it must prove |
|---|---|---|---|
| Administrator authentication | SEC-A1 | `tests/integration/auth.admin.test.ts`, `tests/e2e/login.spec.ts` | Password + TOTP/passkey login works; no route creates or promotes an admin, and self-registration yields role `user` only |
| Invalid login attempts | SEC-A2 | `tests/security/login-abuse.test.ts` | Rate limit and progressive delay, uniform errors, no enumeration, limits apply before hashing, fail closed on store failure |
| Session expiration | SEC-A3 | `tests/integration/session.expiry.test.ts` | Idle and absolute expiry enforced server-side |
| Session revocation | SEC-A4 | `tests/integration/session.revoke.test.ts` | Revoked session rejected on next request; SSE closes |
| Mailbox provisioning | SEC-P1 | `tests/integration/provision.mailbox.test.ts` | Idempotent; provisioning key never returned to browser; account has delivery disabled until key registered (F-06) |
| Alias provisioning | SEC-P2 | `tests/integration/provision.alias.test.ts` | Ownership and uniqueness enforced |
| Local SMTP delivery | SEC-M1 | `tests/integration/smtp.delivery.test.ts` | External-origin message delivered via 2525; outbound to external address lands only in mailsink (Q-13) |
| JMAP synchronization | SEC-J1 | `tests/integration/jmap.sync.test.ts` | Gateway allowlist works for permitted methods |
| Message composition / reply / forwarding | SEC-C1 | `tests/e2e/compose.spec.ts` | Header injection (CRLF) rejected; state indicator correct per recipient (UI-05) |
| Draft persistence | SEC-D1 | `tests/security/drafts.test.ts` | Draft body is not plaintext on server once F-05 fix exists; until then UI-04 label shown |
| Attachment handling | SEC-AT1 | `tests/security/attachments.test.ts` | Type/size limits; download headers per RN-07; HTML/SVG never rendered inline from app origin |
| Encryption and decryption | SEC-K1..K4 | `tests/security/crypto.vectors.test.ts`, `packages/crypto/*.test.ts` | Known-answer vectors: Argon2id (RFC 9106), AES-GCM (NIST/Wycheproof), TOTP (RFC 6238), OpenPGP round trip and RFC 9580 / OpenPGP.js interop vectors; wrap/unwrap of VK with both secrets; AAD mismatch fails |
| Incorrect encryption keys | SEC-K5 | `tests/security/crypto.wrongkey.test.ts` | Wrong key or wrong passphrase gives a clean failure, no partial plaintext; UI shows "unknown" |
| Key recovery | SEC-K6 | `tests/e2e/key-recovery.spec.ts` | Recovery key restores access; losing both is shown as unrecoverable; login password reset leaves keys untouched |
| Cross-mailbox access attempts | SEC-X1 | `tests/security/cross-mailbox.test.ts` | User A cannot read, send, download, stream or reference user B's mailbox via any route, JMAP back-reference or blob id |
| Malicious email HTML | SEC-H1 | `tests/security/html-sanitization.test.ts`, `tests/e2e/malicious-html.spec.ts` | Payload corpus (script, handlers, mXSS, SVG, CSS `url()`, meta refresh, forms) does not execute or fetch; remote content blocked until consent |
| XSS prevention | SEC-H2 | `tests/e2e/xss.spec.ts` | CSP violations absent; canary in subject/name/attachment filename is escaped everywhere |
| Duplicate sending | SEC-S1 | `tests/integration/send.idempotency.test.ts` | Same idempotency key sends once |
| Server disconnection / network recovery | SEC-R1 | `tests/integration/stalwart.down.test.ts`, `tests/e2e/network.spec.ts` | No data loss; no plaintext or secrets in error output; reconnect and polling fallback |
| Database failures | SEC-R2 | `tests/integration/db.failure.test.ts` | Auth and rate limiting fail closed; no leak in errors |
| Browser refresh during composition | SEC-D2 | `tests/e2e/compose.refresh.spec.ts` | Local draft recovery uses encrypted storage; nothing decrypted in localStorage |
| Mobile, large inbox, empty inbox, keyboard, rapid navigation | n/a | `apps/web/e2e/*` | Not security-specific; locked state clears on rapid navigation (SEC-L1 below) |

Additional security tests from the threat model:

| Test id | Location | What it must prove | Ref |
|---|---|---|---|
| SEC-L1 | `tests/e2e/lock.spec.ts` | Locking clears VK, keys and decrypted state; IndexedDB unreadable without VK | TH-A-03, TH-A-04 |
| SEC-L2 | `tests/security/log-canary.test.ts` | Canary strings appear in no log output | LG-04 |
| SEC-G1 | `tests/security/jmap-gateway.test.ts` | `x:*`, extra `using`, `shareWith`, cross-account refs, oversized or too many calls, foreign envelope are rejected | F-04 |
| SEC-G2 | `tests/security/headers.test.ts` | Required headers on every response; `/api/*` is `no-store`; no wildcard CORS | AU-09, AU-13 |
| SEC-G3 | `tests/security/csrf.test.ts` | Missing/wrong Origin or custom header rejected on unsafe methods | AU-09 |
| SEC-G4 | `tests/security/authz-matrix.test.ts` | Every registered route is either public-listed or rejects unauthenticated and non-admin calls (route table is enumerated, not hand-listed) | AU-11 |
| SEC-Z1 | `tests/security/key-pinning.test.ts` | Substituted registered at-rest key or recipient key change is detected and blocks send | F-02 |
| SEC-Z2 | `tests/integration/at-rest.test.ts` | Message delivered after key registration is encrypted in the Stalwart store; derived data (preview, index) contains no body text | F-05, Q-06 |
| SEC-Z3 | `tests/security/auth-results.test.ts` | Forged inbound `Authentication-Results` is ignored | F-07 |
| SEC-Z4 | `tests/security/config.test.ts` | Production config has no plaintext auth and no `STALWART_RECOVERY_ADMIN`; port 8080 not published | F-13, TH-BD-14 |
| SEC-Z5 | `tests/security/state-derivation.test.ts` | Server-supplied flags cannot change the displayed security state | F-16 |
| SEC-Z6 | `tests/security/wrap-key.test.ts` | Ciphertext swapped between rows or types fails to decrypt | F-08 |
| SEC-Z7 | `tests/security/sse-revocation.test.ts` | SSE closes after session revocation | F-11 |
| SEC-Z8 | `tests/security/sql.test.ts` | Injection strings in every string input are inert; no string-built SQL (lint) | TH-BC-01 |
| SEC-Z9 | `tests/security/dependencies.test.ts` or CI step | `pnpm audit` result recorded per release | DP-04 |

## 9. Vulnerability handling

| Severity | Definition | Examples | Handling |
|---|---|---|---|
| CRITICAL | Remote or cross-user compromise of mail content, keys or accounts without user action; secrets exposed | Auth bypass, cross-mailbox read, plaintext private key stored, secret in repo | Blocks the release. Stop related work, fix, add a regression test, re-review |
| HIGH | Serious weakness needing some precondition (component compromise, user action) | Stored XSS, public-key substitution, impersonation-capable credential | Must be fixed, or have an explicit written exception with a due date, before the next release |
| MEDIUM | Limited impact or hard to exploit; defense-in-depth gap | Missing rate limit detail, log field leak | Fix in the current or next release; tracked |
| LOW | Hardening, documentation | Cookie naming in dev | Fix when convenient; tracked |

Process:

| Step | Rule |
|---|---|
| Intake | Each finding is tracked with severity, location, description, fix and state. Exploit details stay private until a fix is released. |
| Rating | Likelihood and impact per `docs/THREAT_MODEL.md`; the higher severity wins when uncertain. |
| Release gate | Any open CRITICAL blocks release. Open HIGH needs the exception above. The `pnpm audit` result and the section 8 checklist are reviewed before every release. |
| Fix | Fix with a regression test that was run; a second person reviews it. A fix is not "done" on the author's word alone. |
| Disclosure | Report vulnerabilities by opening a private security advisory on GitHub. Do not open public issues with exploit details. |
| Secrets exposure | Treat as compromised: rotate the secret, review `security_events` and access logs, and record the incident. Never paste the secret into notes. |
| Crypto uncertainty | Get an independent review instead of deciding alone (open points in `docs/THREAT_MODEL.md` §9). |
