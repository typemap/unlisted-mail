# Threat Model

Models the design in `docs/ARCHITECTURE.md`. It was written before implementation: "Mitigation" means the planned control, and a control counts as real only after a test for it has been run. Parts of the design (OpenPGP key vault, encrypted local cache, passkeys) are not built yet; see the implementation status in `docs/ARCHITECTURE.md`.
Public self-registration was added after this model was written. Its main threats (bulk sign-ups, using new accounts to send spam, username squatting) are handled by proof of work, per-IP and global registration limits, a reserved-name list and stricter send limits for new accounts (`docs/API_MAIL.md`, Registration).
Browser sync for the Unlisted desktop browser was added later as well: the Worker stores one client-encrypted blob per user (`/api/v1/browser-sync`). See AS-16, TH-BC-12, TH-BC-13 and R-17; the key derivation and its honest limits are in `docs/SECURITY.md` (Browser sync).
References: `§n` = ARCHITECTURE section. `new` = control not yet in ARCHITECTURE; it must be added or the risk accepted. `F-nn` = finding in section 7. `Q-nn` = open question in section 8. `R-nn` = residual risk in section 6.
Rating scale: Likelihood (L) and Impact (I) are Low / Medium / High. Likelihood assumes the production deployment described in §11; dev-only threats are marked "dev".
This system does not provide anonymity. See sections 5 and 6.

## 1. Assets

| ID | Asset | Location | Priority |
|---|---|---|---|
| AS-01 | Message bodies and attachments | Stalwart (ciphertext if at-rest or E2EE); Zone A (decrypted, in memory/IndexedDB) | C |
| AS-02 | Private OpenPGP keys, vault key (VK), recovery key, vault passphrase | Browser only; wrapped bundles in Neon | C, A |
| AS-03 | Message metadata (From/To/Cc/Subject/Date/Message-ID/Received/Authentication-Results, sizes, folders, flags) | Stalwart (always plaintext to server) | C |
| AS-04 | Stalwart provisioning API key | Worker secret | C, I |
| AS-05 | Per-mailbox Stalwart credentials | Neon (AES-256-GCM under `CREDENTIAL_WRAP_KEY`) | C |
| AS-06 | `CREDENTIAL_WRAP_KEY` and other Worker secrets | Worker secret store | C |
| AS-07 | Login credentials: password hash, passkeys, TOTP secrets, recovery-code hashes | Neon | C, I |
| AS-08 | Sessions (cookie token; SHA-256 stored) | Browser cookie, Neon | C, I |
| AS-09 | Public keys (at-rest registration and recipient keys) | Neon, Stalwart | I (authenticity) |
| AS-10 | Domain, mailbox and alias configuration; DNS verification state | Neon (intent), Stalwart (truth) | I, A |
| AS-11 | Encrypted contacts, preferences | Neon | C (contacts), I |
| AS-12 | Security events, rate-limit counters | Neon | I |
| AS-13 | Application code and served JS bundle | Repo, Worker assets | I |
| AS-14 | Dev secrets: `.dev.vars`, Neon dev `DATABASE_URL`, Stalwart volumes | Local machine | C |
| AS-15 | Availability of mail receipt and the client | Stalwart, Worker, Neon | A |
| AS-16 | Browser sync blob (desktop browser settings, bookmarks, history), encrypted on the client | Neon `browser_sync` (ciphertext only); desktop browser (plaintext) | C, I |

## 2. Actors

| Actor | Capability assumed | Goal | Main controls |
|---|---|---|---|
| External attacker | Internet access, can reach Worker URL and public SMTP; no credentials | Log in, enumerate, DoS, exploit bugs | §7 auth + rate limit, §5 allowlist, §9 headers |
| Malicious email sender | Can send arbitrary MIME/HTML/attachments to any hosted address; can forge headers | XSS, tracking, phishing, malware, header spoofing, resource exhaustion | §9 sanitization + sandbox, F-07 |
| Compromised Worker secret | Holds one or more of AS-04, AS-05 (with Neon), AS-06; or can deploy code | Read/alter mail, impersonate accounts, forge sessions | §1 B→D rule, F-01, F-02, F-08 |
| Compromised Neon | Read (and possibly write) all app data; no Worker secrets | Offline crack of bundles/hashes, swap public keys, roll back state | §4, §8, F-02, F-09 |
| Compromised Stalwart host/admin | Root on host or Stalwart admin | Read all non-E2EE content, capture new mail, read headers | None for plaintext at reception (R-02); E2EE only |
| Malicious browser extension / XSS | Runs JS or reads DOM in the app origin | Steal VK/keys from memory, read decrypted mail, hijack session | §9, §7 cookie flags; residual R-07 |
| Device theft | Physical access to powered-off or locked device; or an unlocked, logged-in browser | Read cache, reuse session | §8 local cache, §7 expiry; new auto-lock |
| Local dev machine malware | Reads files and processes of the developer account | Steal `.dev.vars`, Neon dev URL, Stalwart volumes, keystrokes | Dev data synthetic only (new); residual R-14 |
| Network observer (ISP, Wi-Fi) | Passive/active on path | Metadata, TLS stripping | TLS everywhere (§1) |

## 3. Trust boundaries

| Boundary | Crosses | Trusted side assumptions | Data crossing |
|---|---|---|---|
| A→B | Browser to Worker (HTTPS, session cookie) | Browser is untrusted from B's view; B is untrusted for key material from A's view | API JSON, JMAP via gateway, ciphertext bundles, public keys |
| B→C | Worker to Neon (TLS) | C untrusted for content (§1) | App rows only (§3, §4) |
| B→D | Worker to Stalwart (HTTPS JMAP + management) | D trusted for availability and metadata, not for plaintext confidentiality at reception | Management calls, per-mailbox JMAP, blobs |
| D↔internet | SMTP in/out | All peers untrusted | Raw RFC 5322 mail |
| Within A | App origin vs mail content, extensions, other local software | Mail content is hostile | Rendered HTML, attachments |

## 4. Threats per boundary (STRIDE)

S spoofing, T tampering, R repudiation, I information disclosure, D denial of service, E elevation of privilege.

### 4.1 A→B (browser to Worker)

| ID | STRIDE | Threat | L | I | Mitigation (ref) |
|---|---|---|---|---|---|
| TH-AB-01 | S | Credential stuffing or brute force on login | H | H | Rate limit per account and per IP hash, Argon2id, 2FA (§7); progressive delay instead of hard lockout (F-10) |
| TH-AB-02 | S | User enumeration via login/recovery responses or timing | M | L | Uniform responses, dummy hash on unknown user (new) |
| TH-AB-03 | S | Session token theft or replay | M | H | `__Host-` HttpOnly Secure cookie, hashed storage, rotation, per-device revocation (§7); anomaly event on UA-family change (new) |
| TH-AB-04 | T | CSRF on state-changing routes | M | H | SameSite=Strict, Origin check, custom header (§7) |
| TH-AB-05 | T | Mass assignment / unvalidated input | M | M | zod schemas in `packages/validation`, reject unknown keys (§2; strict mode new) |
| TH-AB-06 | I | Cross-mailbox access (IDOR) through API or JMAP gateway | M | H | Ownership check on every id, opaque ids, cross-account refs rejected (§5); deny-by-default authz middleware and per-route test (new) |
| TH-AB-07 | I | Stored XSS through attachment download served from app origin | M | H | "Download only" in §9 is UI-level; server-side headers required (F-03) |
| TH-AB-08 | I | Secrets or mail content in error responses and logs | M | H | Logging policy in `docs/SECURITY.md` §5 (new) |
| TH-AB-09 | I | Hostile JS delivered by compromised Worker or build supply chain | L | H | CSP `default-src 'self'` (§9); lockfile, audit, no third-party scripts (new). Not fully mitigable: R-01 |
| TH-AB-10 | D | CPU exhaustion via unauthenticated password hashing | H | M | Rate limit before hashing, bounded Argon2 cost (F-10) |
| TH-AB-11 | D | Oversized or fan-out JMAP requests, upload floods | M | M | Size limits (§5); method-call count and `limit` caps (F-04) |
| TH-AB-12 | E | Non-admin reaches admin routes (`domains/*`, `reconcile`) | M | H | Role check per route (§7 admin-only model; middleware new) |
| TH-AB-13 | E | SSE stream remains open after session revocation | M | M | Re-validate session per heartbeat (F-11) |
| TH-AB-14 | R | Security-relevant actions not attributable | L | M | `security_events` (§4); events for login, 2FA, revoke, key change, domain change |
| TH-AB-15 | T | Account recovery flow used to bypass 2FA or reset the vault | L | H | Recovery codes single-use hashed (§7); recovery never touches vault (§8) |

### 4.2 B→C (Worker to Neon)

| ID | STRIDE | Threat | L | I | Mitigation (ref) |
|---|---|---|---|---|---|
| TH-BC-01 | T | SQL injection | L | H | Parameterized Drizzle only (§1) |
| TH-BC-02 | I | Neon dump exposes wrapped mailbox credentials and TOTP secrets | M | H | AES-256-GCM under `CREDENTIAL_WRAP_KEY` (§4); AAD, per-purpose subkeys, key id (F-08). Useless without Worker secret |
| TH-BC-03 | I | Neon dump enables offline guessing of vault passphrase wraps | M | H | Argon2 S2K (§8); minimum parameters and passphrase floor (F-09) |
| TH-BC-04 | T | Neon write access swaps a user's public key | M | H | None in v1 (F-02) |
| TH-BC-05 | T | Neon write access rolls back a key bundle or session state | L | M | Monotonic bundle version checked client-side (F-09) |
| TH-BC-06 | E | Missing user scoping in a query leaks another user's rows | M | H | FKs with cascade (§4); repository layer takes `userId` from session only (new); Postgres RLS evaluation (new) |
| TH-BC-07 | I | Neon sees metadata (addresses, domains, timestamps, ciphertext sizes) | H | M | Minimization (§4, no IP history); accepted, see section 5 |
| TH-BC-08 | D | Neon outage or failure | M | M | Fail closed for auth and rate limiting (new); DB-failure test (`docs/SECURITY.md` §8, SEC-R2) |
| TH-BC-09 | R | Neon admin edits `security_events` | L | M | Accepted (R-13) |
| TH-BC-10 | I | IP-hash counters reversible by brute force (IPv4 space is small) | M | L | Keyed HMAC with rotating Worker secret, short TTL (F-10) |
| TH-BC-11 | I | Dev Neon project holds non-synthetic data | M | M | Synthetic data only in dev (new) |
| TH-BC-12 | I | Neon dump exposes browser sync blobs; offline guessing of the account password against them (the address is in `users.login`) | M | M | Client-side XChaCha20-Poly1305 under an Argon2id key from password and address; key never sent (`docs/SECURITY.md` BS-01). Strength is bounded by the password; accepted (R-17) |
| TH-BC-13 | T | Neon write access replaces or rolls back a sync blob | L | M | AEAD rejects modified ciphertext; rollback to an older genuine blob is not detected by the server (the revision is server-controlled); client-side detection is the browser's job |

### 4.3 B→D (Worker to Stalwart)

| ID | STRIDE | Threat | L | I | Mitigation (ref) |
|---|---|---|---|---|---|
| TH-BD-01 | E | Provisioning key can reset passwords or mint keys for any account, which is equivalent to impersonation | M | H | Claim in §1 is unverified (F-01); restrict permission modes, expiry, IP allow-list (Q-01) |
| TH-BD-02 | E | Gateway allowlist bypass: `x:*`, extra `using` capabilities, `Mailbox/set` sharing properties, back-references | M | H | Method allowlist, `x:*` rejected, cross-account refs rejected (§5); argument-level validation (F-04) |
| TH-BD-03 | I | Per-mailbox credential theft yields full JMAP/IMAP access to that account | M | H | §5 [SPIKE] scoped credential; encrypted storage (§4); production exposure of IMAP/submission (F-12) |
| TH-BD-04 | T | Registered at-rest public key replaced, so new mail is encrypted to an attacker | M | H | None in v1 (F-02) |
| TH-BD-05 | T | Plaintext window before the at-rest key is registered | H | M | None in v1 (F-06) |
| TH-BD-06 | I | At-rest protection undermined by plaintext derived data (preview, FTS index, Bayes tokens, snippets) | M | H | None in v1; `SearchSnippet/get` is on the allowlist (F-05, Q-06, Q-19) |
| TH-BD-07 | S | Worker talks to a spoofed Stalwart (TLS validation relaxed in dev leaks to prod) | L | H | Dev TLS spike (§6); config guard test that production config has no plaintext auth (F-13) |
| TH-BD-08 | I | SSRF through user-controlled blob ids, paths or domain-verification lookups | L | M | Fixed `STALWART_URL` origin, ids validated as opaque tokens, DNS lookups to a fixed resolver only (new) |
| TH-BD-09 | T | Duplicate or replayed sends | M | M | Client idempotency key + short-lived dedupe (§5) |
| TH-BD-10 | T | Sender identity abuse in `EmailSubmission/set` (envelope not owned by the mailbox) | M | M | Validate `identityId`/`mailFrom` against owned mailbox and aliases (F-04) |
| TH-BD-11 | T | Reconciler overwrites or deletes mail-side objects | L | H | Never deletes without admin action (§3) |
| TH-BD-12 | D | Stalwart unavailable; auth failures from attacker traffic cause bans of the Worker egress IP | M | M | Backoff and polling fallback (§5); verify ban behaviour (Q-15) |
| TH-BD-13 | E | Stalwart setup port 8080 (no brute-force protection) reachable | L (dev) / M (prod) | H | Not published in dev (§6); prod must bind to loopback or be closed (F-12) |
| TH-BD-14 | E | `STALWART_RECOVERY_ADMIN` left set after bootstrap (can impersonate any account) | M | H | Removed after bootstrap (§6); startup/CI check that the variable is absent (new) |
| TH-BD-15 | I | Stalwart logs/webhooks record subjects and addresses | M | M | Log configuration review (Q-07) |

### 4.4 D↔internet (SMTP) and malicious mail content

| ID | STRIDE | Threat | L | I | Mitigation (ref) |
|---|---|---|---|---|---|
| TH-DI-01 | S | Forged sender / display-name spoofing / lookalike domains | H | M | SPF/DKIM/DMARC display and heuristics (§9); header trust rules (F-07) |
| TH-DI-02 | S | Forged `Authentication-Results` header in inbound mail | M | M | F-07 |
| TH-DI-03 | I | Remote content / tracking pixels / CSS exfiltration | H | M | Block by default, consent, iframe CSP (§9); CSS handling (F-14) |
| TH-DI-04 | E | HTML/SVG/JS payload (XSS, mXSS) | H | H | DOMPurify allowlist, sandboxed iframe without `allow-scripts`/`allow-same-origin`, CSP (§9) |
| TH-DI-05 | E | Malicious attachment executed or opened automatically | M | H | Never auto-open, type/size validation (§9); no AV scanning in scope (Q-20) |
| TH-DI-06 | D | MIME bombs, deep nesting, huge messages, mail flood, catch-all spam | H | M | Size limits (§5), quotas (§4); parser limits in client (new) |
| TH-DI-07 | I | Plaintext seen by server at reception, spam filter, Sieve | H | H | Not mitigable for non-E2EE mail (R-02); documented (§8) |
| TH-DI-08 | I | Headers permanently readable by server and anyone with the server (R-03) | H | M | Accepted; protected headers for E2EE (F-15) |
| TH-DI-09 | T | STARTTLS downgrade between MTAs | M | M | Accepted in dev; MTA-STS/DANE for production (new) |
| TH-DI-10 | T | CRLF/header injection through compose fields | L | H | JMAP structured fields; address and subject validation, reject control characters (new) |
| TH-DI-11 | E | Open relay / unauthenticated submission | L | H | Stalwart authenticated submission only; dev relay to mailsink (§6) |
| TH-DI-12 | I | Accidental real outbound delivery from dev | M | H | Relay route to mailsink, egress test (§6 [SPIKE], Q-13) |
| TH-DI-13 | S | Message claimed as encrypted is not (UI state spoofing via crafted MIME) | M | M | State derived client-side from parsed structure, not from server flags (F-16) |

### 4.5 Within Zone A (device, XSS, extensions)

| ID | STRIDE | Threat | L | I | Mitigation (ref) |
|---|---|---|---|---|---|
| TH-A-01 | I | XSS in app origin steals VK, private keys, decrypted mail | L | H | Strict CSP, no inline script, sanitized sandboxed rendering (§9); non-extractable `CryptoKey` for cache key where possible (new) |
| TH-A-02 | I | Malicious extension reads DOM/memory | M | H | Not mitigable (R-07); lock timeout reduces window (new) |
| TH-A-03 | I | Powered-off device theft | M | M | Encrypted IndexedDB; VK never persisted (§8) |
| TH-A-04 | I | Unlocked device theft or shared device | M | H | Idle/absolute session expiry (§7); auto-lock clears VK (§8, timer new); lock on tab close |
| TH-A-05 | I | Decrypted data lands in localStorage, service-worker cache or HTTP cache | M | H | Nothing decrypted in localStorage (§8); `Cache-Control: no-store` on `/api/*`, no service-worker mail caching (new) |
| TH-A-06 | I | Weak vault passphrase | M | H | Strength floor and generated-passphrase option (F-09) |
| TH-A-07 | I | Local dev malware reads `.dev.vars` and Stalwart volumes | M | M | Gitignored files, synthetic data (new); R-14 |
| TH-A-08 | D | User loses vault passphrase and recovery key | M | H | Documented, shown at setup (§8); confirm-on-setup step (new). Permanent loss by design |

## 5. Metadata visibility

"Prod" columns describe the planned production topology (§10). Y = can read; C = ciphertext only; P = partial (see note); N = cannot read.

| Item | SMTP peers | Cloudflare (Worker path) | Neon | Stalwart host/admin | Passive network observer |
|---|---|---|---|---|---|
| Body, state 1 (transport only) | Y | Y (JMAP responses transit the Worker) | N | Y | N if TLS, Y if no TLS |
| Body, state 2 (at rest) | Y at delivery | C | N | Y at reception; C afterwards; admin can reconfigure to capture new mail | N if TLS |
| Body, state 3 (E2EE) | C | C | N | C | N if TLS |
| Drafts (`$draft`) | N | Y | N | Y (never encrypted at rest, F-05) | N if TLS |
| From/To/Cc/Date/Message-ID | Y | Y | N | Y | P (SNI/IP only; SMTP envelope Y without TLS) |
| Subject | Y | Y | N | Y | N if TLS |
| Attachment names and types | Y | state 1 only | N | state 1 only; C otherwise (inside body) | N if TLS |
| Message size, count, timing | Y | Y | N | Y | P (size/timing) |
| Folder names, flags, keywords | N | Y | N | Y | N |
| Header search terms | N | Y (JMAP request) | N | Y | N |
| Body search terms (client-side, §8) | N | N | N | N | N |
| User IP, user agent, request times | N | Y | P (salted IP hash with TTL; UA family; day-granular last seen) | P (Worker egress IP; client IP not seen, verify Q-05) | Y (IP, SNI, timing) |
| Existence of domains, mailboxes, aliases | P (public DNS, exchanged addresses) | Y | Y | Y | P |
| Contacts | N | C | C (with size) | N | N |
| Browser sync blob | N | C (with size) | C (with size, revision, update time) | N | N |
| Public keys | Y (public) | Y | Y | Y | N |
| Private keys, VK, vault passphrase | N | C (wrapped bundle only) | C (wrapped bundle) | N | N |

Notes:
- Cloudflare terminates TLS for the Worker, so it sees API traffic in the clear. Workers observability/log features must stay off or content-free (`docs/SECURITY.md` §5).
- A compromised or malicious Worker deployment can serve hostile JS that captures the vault passphrase (R-01). The "N/C" entries for private keys hold only while the served client is honest.
- In dev, nothing leaves the machine except Worker-to-Neon dev traffic.

## 6. Residual risks

| ID | Risk | Why it stays | Handling |
|---|---|---|---|
| R-01 | Compromised Worker, build or deploy account serves hostile JS and captures passphrase/keys | Browser E2EE relies on the server for its own code. No subresource or signed-bundle verification exists in a plain web app | Accept; reduce with CSP, lockfile, minimal deps, 2FA on Cloudflare/GitHub accounts |
| R-02 | Stalwart sees plaintext during SMTP reception; spam filter and Sieve read it before encryption | Inherent to server-side at-rest encryption | Accept; UI states it; use E2EE when needed |
| R-03 | Headers, addresses, dates, Message-ID, Received and Authentication-Results are never encrypted at rest | Stalwart design | Accept |
| R-04 | Drafts are plaintext at rest | Stalwart never encrypts `$draft` | Open until F-05 is implemented |
| R-05 | Traffic analysis and correlation; no anonymity | Mail is addressed, not anonymous | Accept; no anonymity claim anywhere |
| R-06 | Opportunistic TLS between MTAs can be downgraded or absent | SMTP design | Accept; MTA-STS/DANE in production phase |
| R-07 | Malicious extension or XSS on an unlocked device | Same-origin JS and DOM are readable | Accept; short auto-lock |
| R-08 | Loss of vault passphrase and recovery key means permanent loss of encrypted mail | No escrow by design | Accept; explicit at setup |
| R-09 | No forward secrecy for stored mail: a stolen private key decrypts all mail encrypted to it | Long-lived OpenPGP keys | Accept; rotation limits future exposure only |
| R-10 | Cloudflare sees API traffic including state-1 mail | TLS termination | Accept; state-1 label |
| R-11 | Keys and plaintext in JS memory cannot be reliably zeroized | Language/runtime | Accept |
| R-12 | Neon point-in-time history keeps old key-bundle wraps, so a passphrase change does not revoke them | Backups | Mitigate with VK rotation (F-09) |
| R-13 | The operator is trusted: one person holds Cloudflare, Neon, Stalwart host and repo accounts | Single-admin deployment | Accept; 2FA on all provider accounts |
| R-14 | Local dev machine malware | Out of project control | Accept; synthetic data only |
| R-15 | Phishing and spoofing are only flagged by heuristics | Not decidable by software | Accept |
| R-16 | Mail received before key registration, or before at-rest is verified working, is stored in plaintext and is not re-encrypted | Stalwart encrypts on append only | Mitigate with F-06 |
| R-17 | Browser sync is end-to-end encrypted only against a passive server: the key is derived from the account password and address, and the password reaches the Worker (and the hashing gateway) at every login, so a compromised or malicious server running modified code can capture it and decrypt the blob. A database dump allows offline password guessing against the blob | Password-derived key chosen so that sync needs no extra secret | Accept; stated in `docs/SECURITY.md` (Browser sync). Protects against database leaks and a passive operator, not a compromised server |

## 7. Findings against ARCHITECTURE v1

No CRITICAL finding. HIGH findings must be resolved in the architecture before code depends on the affected section; the resolutions are in `docs/ARCHITECTURE.md` §10.

| ID | Sev | Section | Finding | Fix |
|---|---|---|---|---|
| F-01 | HIGH | §1 B→D, §5 | "No impersonation-capable credential in the Worker" is not shown. The provisioning key must create accounts and set credentials or mint per-account keys; if it can do that for existing accounts it can take over any mailbox, which is impersonation in effect. | Restate the rule honestly. Use API-key permission modes to allow create-only operations; deny update of credentials, API keys and `encryptionAtRest`; set `expiresAt` and `allowedIps`. If the key cannot be narrowed (Q-01), do provisioning from the local admin CLI instead of the Worker in production. Reconciler alerts on any credential change not initiated by the app. |
| F-02 | HIGH | §3, §8 | Public-key authenticity is unprotected. Neon or Worker can substitute the key registered in Stalwart (new mail then goes to an attacker) or the recipient key the composer uses. | Client pins its own mailbox fingerprints inside the vault. After each unlock the client fetches the registered at-rest key and compares; mismatch blocks sending and shows an alert. Public keys are stored as self-certified OpenPGP keys and the client verifies the self-signature. Recipient keys use TOFU with fingerprint display and a change warning. Open design point (section 9). |
| F-03 | HIGH | §5 blobs, §9 | `/download/:mailboxId/:blobId` proxies attacker-controlled content type from the app origin. HTML/SVG served inline is stored XSS with the session cookie. "Download only" is stated for the UI, not enforced server-side. | Worker forces `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and `Content-Type: application/octet-stream` unless on a small allowlist (images for inline display are fetched by JS as blobs). Consider a separate cookieless origin for downloads. Add a test in `tests/security`. |
| F-05 | HIGH | §5, §8 | Plaintext derived from message bodies may remain on the server. Stalwart may store `preview`, full-text index, Bayes tokens or snippets at reception from plaintext; `SearchSnippet/get` is allowlisted although body snippets cannot work over ciphertext. If so, the "encrypted at rest" state is misleading, and the indicator must not be shown until this is documented and resolved. Drafts are never encrypted at rest (known, §8) and keep the body in plaintext. | Gate: no "encrypted at rest" label until Q-06 and Q-19 are verified by inspecting the Stalwart store. Remove `SearchSnippet/get` from the allowlist unless it is header-only. Drafts: encrypt client-side to the user's own key before `Email/set` so the stored body is ciphertext; disclose that the subject and recipients stay plaintext. |
| F-04 | MEDIUM | §5 | Gateway rules are method-level only. Gaps: `using` capability list (management capability must be rejected), `Mailbox/set` sharing properties (`shareWith`) that can grant another principal access, `EmailSubmission` envelope not checked against owned addresses, no cap on method calls per request or `limit` on queries, unspecified handling of `#` back-references. | Per-method argument schemas in `packages/validation`; fixed `using` allowlist (`core`, `mail`, `submission`); strip or reject `shareWith`/ACL properties; validate `identityId` and envelope against owned mailbox/aliases; cap calls and `limit`; reject back-references across accounts; reject unknown keys. |
| F-06 | MEDIUM | §8 | Mail arriving between mailbox creation and at-rest key registration is stored in plaintext and never re-encrypted. | Create the account with delivery disabled (or domain route inactive) until the public key is registered and verified; show "encryption pending" state; reconciler flags mailboxes without a registered key. |
| F-07 | MEDIUM | §9 | Authentication-Results is taken as input without a trust rule. An inbound message can carry a forged header. | Trust only the topmost `Authentication-Results` whose `authserv-id` equals the configured server hostname; ignore all others; verify Stalwart strips or ignores inbound copies (Q-04). Show "unknown" when absent. |
| F-08 | MEDIUM | §4 | One `CREDENTIAL_WRAP_KEY` protects both mailbox credentials and TOTP secrets; no key id, no AAD, no rotation procedure. Ciphertext rows could be swapped between users or types. | Derive per-purpose subkeys with HKDF; AAD = row id + credential type + user id; store a key id with each ciphertext; document rotation (re-encrypt all rows). Open design point (section 9). |
| F-09 | MEDIUM | §8 | (a) A Neon or Worker compromise allows offline guessing of the passphrase wrap; minimum Argon2 parameters and a passphrase floor are not specified. (b) A passphrase change re-wraps VK only, so an older leaked wrap plus the old passphrase still opens VK. (c) Server could roll back a bundle to an older version. | Specify minimum Argon2 S2K parameters and a passphrase length/strength floor. Offer "rotate VK" (re-encrypt key packets and cache key) and "rotate keys" after suspected compromise. Client stores the highest bundle version seen and rejects lower. Open design point (section 9). |
| F-10 | MEDIUM | §7 | Rate limiting details missing: hard lockout makes the single admin account trivially DoS-able; Argon2 runs before limits apply; IP hash with a static salt is reversible for IPv4; store and failure mode unspecified. | Apply per-IP-hash limits before hashing; per-account progressive delay, not lockout; IP hash as HMAC with a rotating Worker secret and TTL of minutes; constant-work login path for unknown users; fail closed if the counter store is down. |
| F-11 | MEDIUM | §5 | SSE relay is not tied to session lifetime; a revoked session keeps streaming. | Validate the session on every heartbeat (<= 30 s) and on each forwarded event batch; close on revocation or expiry. No credentials in query strings. |
| F-12 | MEDIUM | §5, §6, §10 | Per-mailbox credential (password fallback) also authenticates IMAP/submission when Stalwart is internet-facing, without 2FA; port 8080 has no brute-force protection. | Production: disable IMAP/POP for provisioned accounts unless needed; restrict listeners; scoped key with `allowedIps` where feasible (Q-12); bind 8080 to loopback or close it after bootstrap; enable Stalwart auth rate limiting. |
| F-16 | MEDIUM | §8 | The architecture does not say how the UI decides the security state of a message. If the Worker or a server flag decides it, a compromised Worker can lie. | Derive state client-side from the message as fetched (OpenPGP structure and signature result, at-rest format) plus the verified registered key (F-02). Unknown or unverifiable state renders as "unknown", never as state 2. See `docs/SECURITY.md` §2. |
| F-13 | LOW | §6 | Dev fallback `allowPlainTextAuth` could leak into production configuration. | Separate dev/prod Stalwart config files; CI test asserting the production config rejects plaintext auth and has no `STALWART_RECOVERY_ADMIN`. |
| F-14 | LOW | §9 | Link rewriting "to open externally" needs scripts or `allow-popups`, neither specified; `srcdoc` iframes inherit the parent CSP, which may break the consent flow for remote images; email CSS can still request remote resources or leak via `url()`/`@import`. | Parent rewrites hrefs to an interstitial route (no script in the frame), `rel="noopener noreferrer"`, `allow-popups` only if tested. Re-render with a new CSP `<meta>` after consent. Strip `url()`, `@import`, `expression`, `position: fixed` in CSS; do not rely on the sanitizer alone for remote-content blocking. |
| F-15 | LOW | §8 | For E2EE messages the subject and recipient headers remain plaintext. | Use OpenPGP protected headers: a generic outer subject and the real subject inside the encrypted part. Document that addresses stay visible. |
| F-17 | LOW | §7 | `__Host-` cookie with `Secure` on `http://localhost` is not accepted by all browsers (Safari/WebKit historically differs). | Test Chromium, Firefox and WebKit in Playwright (Q-10); fall back to an unprefixed dev cookie name only in dev, never in production. |

## 8. Open questions to verify

Verify against the running Stalwart or the named library and update the matching finding. Answers for the Stalwart questions are in `docs/spikes/STALWART_SPIKE.md`.

| ID | Question | Affects |
|---|---|---|
| Q-01 | What permission granularity do API keys have? Can a provisioning key be limited to create-only and be denied credential, API-key and `encryptionAtRest` changes? Does an account-level key exist that cannot touch other accounts? | F-01, §5 |
| Q-02 | Can a per-account credential change its own at-rest settings? Can registration be locked after setup? | F-02 |
| Q-03 | At-rest format and algorithms (PGP/S-MIME, key types supported, Curve25519?), one key per account, rotation behaviour, behaviour for mail already stored, behaviour of `Email/import` and `Email/set` without `encryptOnAppend`. | §8 |
| Q-04 | Does Stalwart remove or ignore inbound `Authentication-Results`? What is its `authserv-id`? | F-07 |
| Q-05 | Which client IP/hostname appears in `Received` for submissions made through the Worker? | Metadata table |
| Q-06 | With at-rest enabled, are `preview`, FTS index, thread data or snippets stored in plaintext? | F-05 |
| Q-07 | Do Stalwart logs, metrics, tracing or webhooks include subjects or addresses at default and configured levels? | TH-BD-15 |
| Q-08 | Argon2id library in Workers: bundle size, CPU time under Worker limits, safe parameters. | F-10, §7 |
| Q-09 | OpenPGP.js (installed version): Argon2 S2K support, parameter limits, memory use on mobile browsers; behaviour when decrypting with a wrong key; AEAD defaults. | F-09, §8 |
| Q-10 | `__Host-` cookie behaviour on `localhost` in Chromium, Firefox, WebKit. | F-17 |
| Q-11 | Can `wrangler dev` (workerd) trust a self-signed Stalwart certificate? | §6, F-13 |
| Q-12 | Can IMAP/POP/submission be disabled per account or listener? Is `allowedIps` usable given variable Worker egress IPs? | F-12 |
| Q-13 | Egress test: a message to an external address lands only in mailsink; no port-25 traffic leaves the host. | TH-DI-12 |
| Q-14 | EventSource per account: authentication method and whether any credential appears in a URL. | F-11 |
| Q-15 | Does Stalwart auth-failure banning apply to the Worker's source address, and can an attacker trigger it? | TH-BD-12 |
| Q-16 | Client-encrypted drafts: does `$draft` plus a PGP-encrypted body round-trip through JMAP and other clients? | F-05 |
| Q-17 | Sandbox iframe with `srcdoc`: CSP inheritance, link handling, consent re-render. | F-14 |
| Q-18 | WebAuthn server library on Workers; RP ID handling on `localhost`; passkey plus vault interaction (a passkey does not unlock the vault in v1). | §7 |
| Q-19 | Do spam filter or Bayes training store content-derived tokens or message copies? Can it be disabled for encrypted accounts? | F-05 |
| Q-20 | Attachment malware scanning: out of scope for v1. | TH-DI-05 |

## 9. Open crypto design questions

These need an independent cryptographic review before they are implemented.

1. Key hierarchy: VK, per-mailbox key packets under VK, cache key wrapped by VK (derivation, domain separation, AES-GCM AAD binding records to their ids/versions).
2. Argon2 S2K parameters and the two-wrap design (passphrase and recovery key); VK rotation and compromise response (F-09, R-12).
3. Public-key authenticity and pinning for own and recipient keys (F-02), including key rotation with Stalwart's single registered key (Q-03).
4. `CREDENTIAL_WRAP_KEY` scheme: subkeys, AAD, key id, rotation (F-08).
5. Client-side encrypted drafts and protected headers (F-05, F-15).
6. Signature trust model for E2EE messages (unknown key versus verified key) in the UI.
