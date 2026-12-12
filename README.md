# unlisted mail

Two things live in this repository:

- **unlisted Mail for Windows** (`apps/desktop`): a desktop mail client in Rust + Tauri for Gmail, any IMAP/SMTP
  provider and unlisted addresses. [Download the latest release](https://github.com/typemap/unlisted-mail/releases/latest).
- **The hosted mail service**: a self-hostable web mail stack, described below.

The web mail stack is a React mail client, a small API on Cloudflare Workers, and the
[Stalwart](https://stalw.art) mail server on a VPS. The browser never talks to the mail server directly and never holds a
mail server credential. Every JMAP call goes through the API, which checks it against an allowlist before passing it on.

It is the mail part of [unlisted](https://unlistd.xyz), a small set of privacy tools. The hosted instance runs at
<https://unlistd.xyz/mail>.

## Features

What is implemented today:

- Web mail client (React + TypeScript): folders, threads, reading pane, compose / reply / forward, attachments (upload
  and download through the API), server-side search, drag and drop between folders. Updates arrive over server-sent
  events, with `Email/changes` polling as a fallback.
- Accounts: password login, TOTP two-factor authentication with one-time recovery codes, server-side sessions with a
  device list and per-session revocation.
- Public self-registration, which can be switched off with `REGISTRATION_OPEN=false`. Instead of a captcha the browser
  solves a proof-of-work challenge in a Web Worker; the difficulty rises as the daily registration count grows. Usernames
  are checked against a reserved-name list and passwords against a common-password list. The user gets a 12-word
  recovery phrase (BIP-39 word list), shown once; only its Argon2id hash is stored, and it can be used to set a new
  password.
- Passwords are hashed with Argon2id (32 MiB, t=3, p=1), either in-process or on the gateway (see Known limitations).
- Rate limits that fail closed: login attempts are reserved atomically in Postgres before any hashing, with increasing
  delays per (account, IP) and an account-wide ceiling. Registration and recovery have their own limits.
- Send limits: daily recipient budgets per mailbox and per user, a stricter throttle during a new account's first days,
  and a global ceiling over all self-registered users. All configurable (see Configuration).
- HTML mail is sanitized with DOMPurify plus extra hooks and rendered in a sandboxed `srcdoc` iframe without
  `allow-scripts` or `allow-same-origin`. Remote images are removed until the user allows them for that message, tiny
  tracking images are counted, and links open through an interstitial that shows the real target (with the punycode form
  of IDN hosts).
- OpenPGP: the client recognises OpenPGP-encrypted (PGP/MIME or inline armor) and signed messages and labels them. It
  cannot decrypt them; the armored block is shown as received. S/MIME is recognised and reported as unsupported.
- Administration API (admin role): domains with expected DNS records and verification, mailboxes, aliases, and a
  reconcile report comparing the database with Stalwart. Most of the UI for these is not built yet.
- No third-party scripts, fonts or analytics at runtime; the client ships a CSP with `default-src 'self'`.
- A local admin CLI for the operations the Worker is deliberately not allowed to do (see below).

Not provided: stored mail is neither end-to-end encrypted nor encrypted at rest by this stack. Stalwart, and so the
server operator, can read stored mail. `docs/THREAT_MODEL.md` lists what each component can see.

## Desktop app

`apps/desktop` is a Windows mail client built with [Tauri 2](https://tauri.app). The mail engine is Rust; the UI is React
in the same design language as the web client. Design notes and the UI/engine contract are in `docs/DESKTOP.md`.

What it does:

- Several accounts side by side with a unified inbox: Gmail (**Sign in with Google**, OAuth 2.0 + PKCE in the system
  browser, IMAP/SMTP with XOAUTH2), any IMAP/SMTP provider (settings found from the address: built-in presets,
  `autoconfig.<domain>`, the Mozilla ISPDB), and unlisted addresses (signs in to the hosted API like the web client and
  syncs over JMAP, so the server's send limits still apply).
- IMAP IDLE and server-sent events for new mail, offline reading, local full-text search, drafts, attachments, threads.
- Mail is stored locally in a SQLite image encrypted with XChaCha20-Poly1305; the key, passwords and OAuth refresh tokens
  live in Windows Credential Manager. No telemetry.
- HTML mail is sanitized in Rust (ammonia) and shown in a sandboxed frame; remote images are blocked until allowed; links
  open in the system browser after a confirmation.

Build it (Windows, Rust stable with the MSVC toolchain, WebView2, Node and pnpm as below):

```sh
pnpm install
pnpm --filter @pm/desktop dev:mock      # UI only, in a browser, with an in-memory fake engine
pnpm --filter @pm/desktop tauri dev     # the real app
pnpm --filter @pm/desktop tauri build   # installer in apps/desktop/src-tauri/target/release/bundle/nsis
cd apps/desktop/src-tauri && cargo test # engine tests (the IMAP integration test is #[ignore]d: it needs GreenMail)
```

**Google and Microsoft sign-in** need your own OAuth client ids. Copy
`apps/desktop/src-tauri/oauth-clients.example.json` to `oauth-clients.local.json` (gitignored) and fill in a Google
"Desktop app" client (scope `https://mail.google.com/`) and/or a Microsoft app registration. Without them the app still
works with IMAP accounts (password or app password) and unlisted accounts, and the Google/Microsoft buttons are hidden.
An unverified Google app shows Google's "unverified app" screen on first sign-in and is limited to 100 users.

## Architecture

```text
 Browser: React client (JMAP through the API, no mail credentials)
    │  HTTPS, session cookie
    ▼
 Site Worker: serves the client under /mail, forwards /mail/api/* over a
    │         service binding (not part of this repository)
    ▼
 API Worker (apps/worker, Hono, /api/v1)
    │  auth, sessions, TOTP, registration, rate limits,
    │  JMAP allowlist and send guards, admin routes
    │
    ├────────► Neon Postgres: users, sessions, rate limits, domain/mailbox
    │          state, wrapped mailbox keys, audit events
    │
    │  HTTPS + shared secret header (X-PM-Gateway)
    ▼
 VPS ┌ Caddy: TLS, path allowlist
     ├ Node gateway: constant-time secret check, path allowlist, Argon2id endpoints
     └ Stalwart: SMTP (25, 587) and JMAP; source of truth for mail
```

- The Worker holds a create-only Stalwart provisioning key. It can create domains and accounts but cannot read or reset
  credentials, so a compromised Worker cannot take over existing mailboxes. Operations that need more rights (applying
  aliases, catch-all, key audit, repairs) run from the local admin CLI with the Stalwart admin credential.
- Each mailbox gets its own JMAP-only API key at provisioning time and the random password is discarded. The key is
  stored in Postgres, wrapped with a key derived from `CREDENTIAL_WRAP_KEY`.
- Only an allowlist of JMAP methods passes (`Mailbox/*`, `Email/*`, `Thread/*`, `Identity/get`, `EmailSubmission/*`).
  Email objects are checked for header injection, senders must be identities of the mailbox, and submissions are counted
  against the send budgets before they are forwarded.

More detail: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/API_MAIL.md`](docs/API_MAIL.md).

## Repository layout

| Path | Contents |
|---|---|
| `apps/web` | React + Vite mail client (JMAP client, sanitizer, UI); Playwright tests in `apps/web/e2e` |
| `apps/desktop` | Desktop client: Rust core in `apps/desktop/src-tauri` (IMAP/SMTP, JMAP over the API, OAuth, encrypted local store), React UI in `apps/desktop/src` |
| `apps/worker` | Cloudflare Worker: Hono app, routes under `/api/v1`, middleware (CSRF, sessions, limits, security headers) |
| `packages/auth` | Password hashing, sessions, TOTP, recovery codes, rate limits, registration (proof of work, usernames, phrase) |
| `packages/mail` | Stalwart provisioning client, JMAP gateway rules, send guards, domain/mailbox/alias services |
| `packages/database` | Drizzle schema, SQL migrations (`packages/database/migrations`), production-database guard |
| `packages/crypto`, `packages/validation`, `packages/shared` | Shared crypto helpers, input validation, shared types |
| `packages/ui` | Design tokens (`packages/ui/DESIGN_TOKENS.md`) |
| `infrastructure` | Local Docker stack (Stalwart + Mailpit) and its bootstrap; see `infrastructure/README.md` |
| `infrastructure/production` | VPS stack (Stalwart + gateway + Caddy), gateway, bootstrap, backup and certificate scripts |
| `tests/integration`, `tests/security` | Tests against the local Stalwart and a Neon development branch |
| `scripts` | Admin CLI, local seeding, the `pnpm dev` launcher |
| `docs` | Architecture, API contract, security requirements, threat model, Stalwart spike notes |

## Requirements

- Node.js 22 or newer (`engines` in `package.json`)
- pnpm 10 (`packageManager` pins `pnpm@10.34.10`; `corepack enable` picks it up)
- Docker (Docker Desktop on Windows and macOS) for the local Stalwart and Mailpit containers
- A Neon project with a development branch. The dev Worker and the integration tests use it; there is no local Postgres
  container.

## Local development

1. Install dependencies:

   ```sh
   pnpm install
   ```

2. Create `.dev.vars` in the repository root (gitignored) with `DATABASE_URL` (Neon development branch, pooled),
   `CREDENTIAL_WRAP_KEY` (`openssl rand -base64 32`) and `SESSION_SECRET` (`openssl rand -base64 48`). Put only Worker
   variables in this file: wrangler loads every key in it into the Worker, and the Worker must never receive an admin
   credential.

3. Start Docker and bootstrap Stalwart. This creates a dev certificate, five `.test` domains, two test mailboxes and the
   provisioning key. It writes `STALWART_URL` and `STALWART_PROVISIONING_API_KEY` into `.dev.vars`, and the admin and test
   secrets into `infrastructure/.secrets/dev-admin.env` (gitignored):

   ```sh
   pnpm infra:bootstrap
   ```

4. Add `DATABASE_URL_DIRECT` (the Neon direct, non-pooled connection string) to
   `infrastructure/.secrets/dev-admin.env`, then apply the migrations:

   ```sh
   pnpm db:migrate
   ```

5. Create the first admin, then seed a test domain with two mailboxes for it:

   ```sh
   pnpm admin:create
   pnpm admin:seed-local
   ```

   `admin:create` prompts for a login and a password (12 or more characters). `admin:seed-local` maps `alpha.test` and
   creates two mailboxes for the first admin; `--owner <login>` and `--domain <name>` change that.

6. Start everything:

   ```sh
   pnpm dev
   ```

   This checks the prerequisites, starts the containers, runs the idempotent bootstrap, then starts the Worker and the
   web app:

   - web client: <http://127.0.0.1:5173/>
   - API health: <http://127.0.0.1:8787/api/v1/health>
   - Mailpit, where all outgoing mail lands (nothing leaves the machine): <http://127.0.0.1:18025>

Ctrl+C stops the Worker and the web app; the containers keep running. `pnpm infra:down` stops them and keeps the data,
`pnpm infra:reset -- --yes` deletes all local mail data. The other infrastructure commands (`infra:up`, `infra:ps`,
`infra:unban`, `infra:worker`, `infra:spike`) are described in `infrastructure/README.md`.

Admin CLI for mail operations the Worker cannot do: `pnpm admin:aliases-apply`, `pnpm admin:catch-all`,
`pnpm admin:key-audit` and `pnpm admin:repair-mailbox`. `pnpm admin:reset-password` resets a login password and revokes
that user's sessions.

## Configuration

Only names are listed here; `.env.example` groups them by file.

Worker secrets (`.dev.vars` locally, `wrangler secret put <NAME> --env production` in production):

| Name | Purpose |
|---|---|
| `DATABASE_URL` | Neon pooled connection string |
| `STALWART_URL` | Base URL of Stalwart: written by the bootstrap locally, the gateway hostname in production |
| `STALWART_PROVISIONING_API_KEY` | Create-only Stalwart provisioning key (expires after 30 days; the bootstrap renews it) |
| `STALWART_GATEWAY_SECRET` | Production only: shared secret sent as `X-PM-Gateway`, at least 32 characters |
| `CREDENTIAL_WRAP_KEY` | Base64 of 32 random bytes; wraps the stored mailbox keys. If it is lost, they are unrecoverable |
| `SESSION_SECRET` | 32 or more random characters; input for derived keys such as the rate-limit key hashing |
| `STALWART_MAILBOX_ROLE_ID` | Optional: id of the custom mailbox role, discovered when absent |

Admin and test only (`infrastructure/.secrets/dev-admin.env`, never loaded by the Worker): `STALWART_ADMIN_PASSWORD`,
`STALWART_TEST_MAILBOX_PASSWORD`, `STALWART_MAILBOX_ROLE_ID`, `DATABASE_URL_DIRECT`.

Plain Worker variables (`vars` in `wrangler.jsonc`, repeated under `env.production`):

| Name | Default | Purpose |
|---|---|---|
| `APP_ORIGIN` | local Vite origins | Allowed browser origin(s) for state-changing requests |
| `SEND_DAILY_RECIPIENTS` | 500 | Recipients per mailbox per 24 h |
| `SEND_DAILY_RECIPIENTS_PER_USER` | 1000 | Recipients per user per 24 h, over all of the user's mailboxes |
| `MAX_DOMAINS_PER_USER`, `MAX_MAILBOXES_PER_USER`, `MAX_ALIASES_PER_USER` | 10, 50, 200 | Per-user object limits |
| `REGISTRATION_OPEN` | `true` | `false` closes public self-registration |
| `REGISTRATION_DOMAIN` | `unlistd.xyz` | Domain that self-registered mailboxes are created on; set your own |
| `REGISTER_POW_BITS` | 20 | Base proof-of-work difficulty in leading zero bits (clamped to 16..26) |
| `NEW_ACCOUNT_DAYS`, `NEW_ACCOUNT_MAX_RCPT_PER_MSG`, `NEW_ACCOUNT_DAILY_RCPT` | 7, 10, 30 | Throttle for new self-registered accounts |
| `USER_DAILY_RCPT`, `PUBLIC_DAILY_RCPT_GLOBAL` | 200, 5000 | Permanent per-user and global recipient ceilings for self-registered users |
| `REGISTRATION_QUOTA_BYTES` | 262144000 | Mailbox quota of self-registered accounts (250 MiB) |
| `PASSWORD_HASHER` | `local` | `gateway` sends Argon2id work to the VPS gateway (set in production) |

Invalid values fall back to the defaults; none of the limits can be turned into "unlimited".

## Testing

```sh
pnpm typecheck                                  # all workspaces, tests/ and scripts/
pnpm lint                                       # ESLint
pnpm exec vitest run --project '!integration'   # unit tests of apps/* and packages/*, no Docker needed
pnpm test                                       # everything, including tests/integration and tests/security
pnpm check                                      # typecheck + lint + test
```

The `integration` project (`tests/integration` and `tests/security`) runs against the local Docker stack and the Neon
development branch. Its suites skip with a printed reason when the stack or the dev secrets are missing. Several files in
`tests/security` are probes for weaknesses found earlier and now serve as regression tests.

The end-to-end tests use Playwright against a running `pnpm dev` stack and the locally installed Microsoft Edge (no
browser download; `E2E_CHANNEL` selects another channel). Create a throwaway admin, then:

```sh
E2E_LOGIN=... E2E_PASSWORD=... pnpm --filter @pm/web e2e
```

Tests, `admin:seed-local` and `admin:reset-password` (without `--confirm-production`) refuse to run against a database
tagged as production: `application_name=pm-production` in the connection string, or `PM_ENV=production`.

## Production deployment

The full runbook is [`infrastructure/production/README.md`](infrastructure/production/README.md). In short:

1. VPS: deploy `infrastructure/production/compose.yaml` (Stalwart, the Node gateway, Caddy), run the bootstrap with
   `run-bootstrap.sh`, then install the gateway with `apply-gateway.sh`. Only SMTP and the gateway's allowlisted paths are
   reachable from the internet, and those answer 404 without the gateway secret.
2. Database: create a separate Neon project for production (not a branch of the dev project), tag both connection
   strings with `application_name=pm-production`, and run `pnpm db:migrate` with `DATABASE_URL_DIRECT` set in the shell.
   Then create the first admin with `pnpm admin:create`.
3. Worker: set the secrets listed above with `pnpm exec wrangler secret put <NAME> --env production` and deploy with
   `pnpm exec wrangler deploy --env production`. The production Worker has no routes and no `workers.dev` URL; it is
   reached only through a service binding from the site Worker that serves the client. Build the client for the `/mail/`
   path with `pnpm --filter @pm/web build:embed`. Set `APP_ORIGIN` and `REGISTRATION_DOMAIN` in `wrangler.jsonc` to your
   own domain.
4. DNS for each mail domain (replace the example names):

   | Record | Example |
   |---|---|
   | A / AAAA | `mx.example.net` pointing to the VPS, with a matching PTR record set at the VPS provider |
   | MX | `example.com.  MX 10 mx.example.net.` |
   | SPF | `example.com.  TXT "v=spf1 mx -all"` |
   | DKIM | `<selector>._domainkey.example.com.  TXT "v=DKIM1; ..."`. Stalwart generates Ed25519 and RSA keys per domain; copy the records from the domain's `dnsZoneFile` |
   | DMARC | `_dmarc.example.com.  TXT "v=DMARC1; p=quarantine; rua=mailto:postmaster@example.com"` |

   `GET /api/v1/domains/:id/dns` returns the expected records for a domain, and `POST /api/v1/domains/:id/verify` checks
   them.

## Security

- Requirements: [`docs/SECURITY.md`](docs/SECURITY.md). Threat model and what each component can see:
  [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md). Both are design documents and also describe parts that are not built
  yet, such as client-side OpenPGP keys.
- Secrets live in `.dev.vars` and `infrastructure/.secrets/` (both gitignored) or in the Cloudflare secret store. The
  Worker never receives the Stalwart admin credential. Worker observability is off so that logs cannot carry mail content.
- To report a vulnerability, open a private security advisory on GitHub for this repository. Please do not open a
  public issue with exploit details.

## Known limitations

- No end-to-end encryption and no encryption at rest of stored mail. OpenPGP messages are recognised and shown as
  received, but the client cannot decrypt, sign or encrypt.
- Argon2id is offloaded. On the Workers free plan one Argon2id run (about 900 ms of CPU) is far above the 10 ms CPU limit,
  so production sets `PASSWORD_HASHER=gateway` and the VPS gateway hashes and verifies. If the gateway is unreachable,
  login and registration fail closed; there is no fallback to a weaker hash.
- HTML mail always renders on a light background, in the dark theme too, because most HTML mail assumes white.
- Settings: only Security (TOTP and recovery codes) and Devices and sessions work. General, Appearance, Mailboxes,
  Domains, Aliases, Identities, Signatures, Privacy, Encryption keys, Filters, Storage and Backup are listed as not
  available. There is no password change in the UI yet; use the recovery phrase flow or `pnpm admin:reset-password`.
- Passkeys (WebAuthn) are not implemented.
- New aliases and catch-all changes are applied in Stalwart by the admin CLI, because the Worker's key is create-only.
- The app shell CSP still allows `https:` images and inline styles, because the `srcdoc` frame inherits it. Remote
  images in messages are still stripped by the sanitizer until the user allows them.
- The site Worker that serves the client under `/mail` and binds the API is not part of this repository.
- One VPS, no high availability. Off-host, encrypted backups are left to the operator.

## Contributing

Issues and pull requests are welcome. Before opening a pull request, run `pnpm typecheck`, `pnpm lint` and the unit
tests. Run the integration tests as well if you change `packages/mail`, `packages/auth`, the Worker routes or the gateway.
Keep changes focused, add a test for behaviour changes, and never commit secrets or real connection strings.

## License

See LICENSE.
