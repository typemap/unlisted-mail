# Architecture

This is the design document the code was built from. §10 resolves the findings of the threat model (`docs/THREAT_MODEL.md` §7) and overrides earlier sections where they conflict; §11 describes the production topology. Items marked [SPIKE] were open questions about Stalwart; the answers are in `docs/spikes/STALWART_SPIKE.md`.

Implementation status. Built: the Worker API (auth, sessions, TOTP and recovery codes, public self-registration with proof of work and a recovery phrase, domains, mailboxes, aliases, the JMAP gateway with send guards), the web client (reading, composing, sanitized HTML rendering), the local Docker stack and the production gateway. Not built yet: passkeys (schema only), the client-side OpenPGP key pair, vault and encrypted local cache of §8 (the `public_keys` and `encrypted_key_bundles` tables exist but are unused), at-rest key registration, client-side draft encryption, and a scheduled reconciler (reconcile runs on demand through `POST /api/v1/domains/reconcile`). The client detects OpenPGP messages and shows them as received; it cannot decrypt them.

## 1. Components and trust boundaries

```text
┌──────────────── Browser (TRUST ZONE A: user device) ────────────────┐
│ React app · OpenPGP.js · Web Crypto · encrypted IndexedDB cache      │
│ Holds: private keys (decrypted only in memory while unlocked)        │
└───────────────┬──────────────────────────────────────────────────────┘
                │ HTTPS (local: http://localhost) · session cookie
┌───────────────▼──── Cloudflare Worker (ZONE B: application server) ──┐
│ Hono API /api/v1/* · authn/authz · scoped JMAP gateway · reconciler   │
│ Holds secrets: Stalwart provisioning API key, credential-wrapping key │
│ Never holds: user private keys, plaintext of encrypted-at-rest mail   │
└───────┬─────────────────────────────────────┬────────────────────────┘
        │ TLS, Neon serverless driver          │ HTTPS (JMAP + management JMAP)
┌───────▼──────── Neon (ZONE C) ───────┐ ┌─────▼────── Stalwart (ZONE D) ─────────┐
│ App data only: users, domains,       │ │ SMTP / submission / IMAP / JMAP         │
│ mailboxes (intent + status), hashes, │ │ Source of truth for mail and mail-side  │
│ encrypted key bundles, public keys   │ │ objects (domains, accounts, aliases)    │
│ Untrusted for content                │ │ Sees plaintext during SMTP reception    │
└──────────────────────────────────────┘ └─────────────────────────────────────────┘
```

| Boundary | Rule |
|---|---|
| A→B | Every request authenticated by session cookie; state-changing requests need CSRF check. Browser never receives Stalwart credentials. |
| B→C | Parameterized Drizzle queries only. Neon never receives plaintext mail, raw tokens, plaintext recovery codes or unencrypted private keys. |
| B→D | Worker uses (1) a provisioning account with a scoped API key for management objects, (2) per-mailbox credentials for JMAP. No impersonation-capable credential in the Worker. |
| D→internet | Blocked in development (§6). |

Runtime constraint: Worker code uses only Web-standard APIs (fetch, Web Crypto, streams). No `fs`, no long-lived processes, no raw TCP. SMTP/IMAP handling belongs to Stalwart.

## 2. Repository layout

```text
apps/web            React + Vite client
apps/worker         Hono API Worker (wrangler.jsonc at root points here)
packages/ui         design system (tokens, primitives)
packages/crypto     OpenPGP.js + Web Crypto wrappers (browser only, no custom primitives)
packages/mail       Stalwart management client + JMAP gateway logic (Worker-side)
packages/database   Drizzle schema, migrations, admin CLI DB access
packages/auth       password hashing, sessions, TOTP, WebAuthn, recovery codes
packages/validation zod schemas shared by Worker and web
packages/shared     types, error codes, constants
infrastructure/     compose.yaml, stalwart/ bootstrap, docker/ helpers
tests/              unit, integration, security, e2e (Playwright)
```

## 3. Data ownership and source of truth

| Data | Source of truth | Neon holds |
|---|---|---|
| Messages, folders, threads, flags | Stalwart (JMAP) | nothing |
| Domains, accounts, aliases, catch-all on the mail server | Stalwart | desired state + Stalwart object id + `provision_status` |
| Users, sessions, devices, credentials, recovery codes | Neon | hashes only |
| Public keys | Neon (+ registered in Stalwart for at-rest encryption) | armored public key, fingerprint |
| Private keys | Browser | OpenPGP-encrypted bundles only |
| Contacts, preferences | Neon | contacts encrypted client-side; preferences plaintext (non-sensitive) |

**Provisioning (Neon ↔ Stalwart):** each operation writes intent to Neon with `provision_status=pending` and an idempotency key, then calls Stalwart, then marks `active` or `failed`. Stalwart objects are looked up by name before creating, so retries are idempotent. A reconciler (Worker cron trigger + manual `/api/v1/domains/reconcile`) compares Neon intent against Stalwart and repairs drift or flags conflicts. It never deletes Stalwart data without an explicit admin action.

## 4. Database (Neon)

Tables (UUID v4 primary keys via `gen_random_uuid()`, FKs with `ON DELETE CASCADE` from `users`, unique constraints as listed):
`users` (unique email-like login) · `domains` (unique name, status, verification mode `local|public`) · `domain_verifications` (token, record type, checked_at) · `mailboxes` (unique local_part+domain, stalwart_account_id, quota, disabled, provision_status) · `aliases` (unique address, target mailbox, is_catch_all) · `sessions` (token_hash unique, device_id, expires_at, rotated_at, revoked_at) · `devices` (label, user-agent family only, last_seen day-granular) · `credentials` (type `password|passkey|totp`, hash/public key/encrypted secret) · `recovery_codes` (hash, used_at) · `public_keys` (mailbox, fingerprint unique, armored, status `active|retired`) · `encrypted_key_bundles` (mailbox or vault, ciphertext, kdf params, version) · `preferences` · `encrypted_contacts` (ciphertext only) · `security_events` (type, user, created_at; no IP history, IP kept only as short-lived salted hash for rate limiting).

Per-mailbox Stalwart JMAP credentials are stored in `credentials` (type `mailbox_jmap`), encrypted with AES-256-GCM under a Worker secret (`CREDENTIAL_WRAP_KEY`).

Dev uses a dedicated Neon project/branch via `DATABASE_URL` in `.dev.vars`. Production uses a separate Neon project over the same HTTP driver (§11.1).

## 5. Mail path

- **JMAP gateway** (`/api/v1/jmap`): the browser sends JMAP requests against opaque mailbox ids. The Worker checks ownership, maps the ids to Stalwart account ids, allows only listed methods (`Mailbox/*`, `Email/get|query|changes|queryChanges|set`, `Thread/get|changes`, `Identity/get`, `EmailSubmission/set|get`; `Email/import` and `SearchSnippet/get` are refused, see `docs/API_MAIL.md`), rejects `x:*` management methods and cross-account references, enforces size limits, then forwards each account's calls with that mailbox's credential. The unified inbox is a fan-out across the user's mailboxes, merged in the Worker.
- **Blobs:** `/api/v1/jmap/upload/:mailboxId` and `/download/:mailboxId/:blobId` are proxied with ownership checks and size and type limits.
- **Push:** `/api/v1/jmap/events` relays Stalwart EventSource per owned account (Worker streaming). It reconnects with backoff; the client falls back to `Email/changes` polling.
- **Sending:** `EmailSubmission/set`. The UI shows "sent" only after Stalwart accepts the submission. A client-generated idempotency key per draft prevents duplicate sending (Worker keeps a short-lived dedupe record).
- **Mailbox credential type:** a per-account API key limited to JMAP mail methods (no SMTP AUTH, no IMAP), minted once at provisioning (see the spike addendum). Impersonation (`user%admin`) is rejected: a credential that can act as any account would turn a Worker compromise into access to every mailbox.

## 6. Local infrastructure

Docker Compose (`infrastructure/compose.yaml`): `stalwart` (image `stalwartlabs/stalwart:v1.2.4`, volumes for `/etc/stalwart` and `/var/lib/stalwart`, RocksDB default store) and `mailsink` (Mailpit). All host ports bind to `127.0.0.1`: HTTPS/JMAP `18443`, SMTP `2525→25`, submission `2587→587`, IMAPS `2993→993`, sink UI `18025`. Port 8080 is not published (the wizard and management listener stays container-internal). `restart: unless-stopped`, healthcheck `/healthz/live` (`STALWART_HEALTHCHECK_URL` set to match).

Bootstrap is scripted and idempotent (`infrastructure/stalwart/bootstrap`): admin setup, provisioning account + scoped API key, test domains `alpha.test`, `beta.test`, `dollz.test`, `fedz.test`, `egirls.test`, test mailboxes. `STALWART_RECOVERY_ADMIN` is never set: the bootstrap uses the temporary setup administrator instead (see `infrastructure/README.md`).

**Outbound delivery blocked:** the routing strategy sends every non-local recipient to a `Relay` route pointing at `mailsink`, so nothing leaves the machine. Verified by route configuration and Mailpit receipt (spike Q-13); there is no network-level egress block.

**TLS locally:** Stalwart refuses plaintext auth by default. A dev self-signed certificate for `mail.localhost` is trusted explicitly by the Worker in dev (`NODE_EXTRA_CA_CERTS`). `allowPlainTextAuth` is not used, and a test fails if it appears.

Real SMTP lifecycle tests: a test client submits via `2587` (authenticated) and injects inbound via `2525` (as an external sender). Delivery is verified via JMAP through the Worker.

`pnpm dev` runs `docker compose up -d --wait`, then the Worker (`wrangler dev`, port 8787) and the web app (Vite, port 5173, proxying `/api` to the Worker), in parallel.

## 7. Authentication

- Admins are created only by a local CLI (`pnpm admin:create`), which talks to Neon directly. Ordinary users can self-register through `POST /api/v1/auth/register` (role `user`, proof of work, rate limits, can be turned off with `REGISTRATION_OPEN=false`; see `docs/API_MAIL.md`). Self-registered users never get admin rights.
- Password: Argon2id (`@noble/hashes`, pure JS), m=32 MiB, t=3, p=1, with the OWASP minimum as a hard floor. Workers cap PBKDF2 at 100k iterations, so PBKDF2 is not used. On the Workers free plan the hash exceeds the CPU limit, so production computes it on the VPS gateway (`PASSWORD_HASHER=gateway`, see `infrastructure/production/README.md`).
- Second factors: TOTP (RFC 6238; secret encrypted with `CREDENTIAL_WRAP_KEY`), passkeys (WebAuthn via an audited server library). Recovery codes: 10 random codes, stored hashed, single use.
- Sessions: 256-bit random token in a `__Host-` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`; locally `localhost` is a secure context). SHA-256 of the token is stored. Idle and absolute expiry, rotation on privilege change and periodically, per-device revocation.
- CSRF: SameSite=Strict, an `Origin` check, and a required custom header on unsafe methods.
- Rate limiting: per account and per salted-IP-hash counters with short TTL.

## 8. Encryption and key management

Three security states, shown distinctly in the UI and never merged:
1. **Transport only:** TLS between servers when available. The server stores plaintext (only when at-rest is unavailable for that mailbox).
2. **Encrypted at rest:** Stalwart encrypts body and attachments with the mailbox public key on delivery. Subject, addresses and dates stay readable to the server. The server saw plaintext during reception. Drafts (`$draft`) are not encrypted at rest; this is documented and shown in the UI.
3. **End-to-end (OpenPGP):** encrypted by the sender's client; the server never sees plaintext.

Keys:
- One OpenPGP key pair per mailbox, generated in the browser (OpenPGP.js, Curve25519). The public key goes to Neon and is registered in Stalwart (`encryptionAtRest` with `encryptOnAppend: true`).
- **Vault key (VK):** 256-bit random, generated in the browser. Private keys are stored as OpenPGP-protected key packets, encrypted under VK.
- VK is wrapped twice with OpenPGP.js symmetric encryption (Argon2 S2K + AEAD): once with the user's **vault passphrase** and once with a **recovery key** shown once at setup. Both wraps live in `encrypted_key_bundles`. Only standard OpenPGP constructions are used; there is no custom primitive.
- Login credentials and the vault are independent. Changing the login password never touches keys. Changing the vault passphrase re-wraps VK only.
- Losing both the vault passphrase and the recovery key means encrypted mail is permanently unreadable. This is documented and stated at setup.
- Rotation: a new key pair becomes active for new mail; old keys stay (retired) for decryption. Fingerprints are shown and verified for recipients. There is never a silent downgrade: if a recipient key is missing or invalid, the composer says so and requires an explicit choice.
- Local cache: IndexedDB records are encrypted with AES-256-GCM (Web Crypto), using a cache key wrapped by VK. Nothing decrypted goes to localStorage. Locking clears VK, the decrypted keys and decrypted message state from memory.
- Search: with encryption at rest, server search covers only headers. Body search runs client-side over the decrypted local cache.

## 9. Email rendering security

Untrusted HTML is sanitized (DOMPurify, strict allowlist) and rendered in a sandboxed `iframe` (`sandbox` without `allow-scripts` or `allow-same-origin`, `srcdoc`, its own restrictive CSP). Remote resources are blocked by default and loaded only after explicit consent. Links are rewritten to open externally with confirmation, never prefetched. Attachments are validated (type and size) and never auto-opened. SVG and HTML attachments download only. SPF, DKIM and DMARC results come from `Authentication-Results` and are shown along with phishing heuristics (display-name/address mismatch, lookalike domains).

The app CSP is `default-src 'self'` with no inline scripts and strict `frame-src`, plus the full set of security headers on every Worker response.

## 10. Resolutions of the threat model findings

| Finding | Resolution |
|---|---|
| F-01 HIGH | Two credentials with separate scopes. The **Worker** management key may only create and read domains, accounts and aliases and toggle disable. It may not change credentials of existing accounts or mint keys for them. It has an expiry and `allowedIps`. Each per-mailbox JMAP credential is created once, at account creation. Credential reset for existing accounts runs from the **local admin CLI** only. If Stalwart cannot express this scope (Q-01), all account management moves to the CLI and the Worker holds no management key. |
| F-02 HIGH | The vault stores the fingerprints of the user's own keys. After every unlock the client compares them against Neon and against the at-rest key registered in Stalwart; a mismatch blocks with a warning. Key self-signatures are verified. Recipient keys use TOFU with a visible change warning. Manual fingerprint verification is available. |
| F-03 HIGH | Blob download responses are always `Content-Type: application/octet-stream`, `Content-Disposition: attachment`, `nosniff`, `Content-Security-Policy: sandbox`. Inline images are rendered only from the sanitized message via `blob:` URLs in the sandboxed frame. |
| F-05 HIGH | `SearchSnippet/get` is removed from the allowlist. The UI does not show "encrypted at rest" for any mailbox until a test proves that Stalwart keeps no plaintext-derived data (previews, body search index, Bayes tokens) for encrypted mail (gates Q-06/Q-19). Drafts are encrypted client-side to the user's own key before `Email/set`; `$draft` server plaintext is therefore never used. |
| F-04 | The gateway validates per-method argument schemas (zod): `using` capability allowlist, max method calls per request, `limit` caps, back-references only within the same request and account, `Mailbox/set` without sharing/ACL properties, and `EmailSubmission` envelope `mailFrom` restricted to the mailbox's own addresses and aliases. |
| F-06 | A new mailbox's receive permission stays disabled until its at-rest public key is registered (or the admin explicitly chooses transport-only). |
| F-07 | Only the topmost `Authentication-Results` header carrying our own `authserv-id` is trusted. Others are ignored. |
| F-08 | `CREDENTIAL_WRAP_KEY` is a root key. Per-purpose subkeys are derived with HKDF-SHA256 (Web Crypto; `info` = purpose). AES-256-GCM uses AAD = table + row id + purpose, and each ciphertext carries a key id, which allows rotation. |
| F-09 | Minimum Argon2 S2K parameters are enforced client-side. VK rotation ("re-key vault") is a supported operation. Bundles carry a monotonically increasing version and the client refuses older versions. |
| F-10 | Rate limiting happens before hashing, with progressive delay and no hard lockout. IP counters use HMAC under a rotating secret with a short TTL. If the counter store fails, requests are denied (fail closed). |
| F-11 | The SSE relay re-validates the session on every heartbeat and closes when it is revoked. |
| F-12 | Production disables IMAP/POP unless required. Port 8080 is never published. Listeners are restricted per §11. |
| F-13–F-17 | Accepted as specified in `docs/THREAT_MODEL.md` §7. The security state is derived in the client from the message itself (PGP structure, signatures); the server's claims are hints only, and unknown renders as "unknown". |

**Stalwart spike outcomes:** F-01: the Worker's provisioning key is create-only; disable, credential reset and deletion are done with the admin CLI. Per-mailbox credential: a JMAP-only API key. F-05: plaintext remnants of received mail stay in the Stalwart store, so the UI must not claim plain "encrypted at rest" (production mitigation: an encrypted volume). F-06 and outbound containment: see the spike document. Evidence: `docs/spikes/STALWART_SPIKE.md`.

## 11. Production

Worker on Cloudflare. Neon over its HTTP driver. Stalwart on a VPS behind Caddy for HTTPS/JMAP, with the SMTP hostname separate from the proxied web hostname. Do not assume outbound port 25 on the VPS.

### 11.1 Production topology

`unlisted-site` (the site Worker that serves the web client under `/mail`; not part of this repository; service binding `MAIL_API`, `/mail` prefix stripped) -> `private-mail-api` (no public route) -> `https://mx.example.net` (Caddy on the VPS) -> gateway container -> Stalwart's internal HTTP listener. Every Worker request to Stalwart carries `X-PM-Gateway` (secret `STALWART_GATEWAY_SECRET`, added by `apps/worker/src/mail/gateway-fetch.ts`); the gateway compares it in constant time and forwards only the Worker's JMAP/blob/event/health paths. Stalwart's web admin and management API are not reachable from the internet. Stalwart keeps its own ACME certificate for SMTP (HTTP-01 through Caddy's port 80); Caddy has its own for 443. The database driver stays Neon HTTP (no Hyperdrive); production uses a separate Neon project. Details and runbook: `infrastructure/production/README.md`.
