# Local mail infrastructure (development only)

Docker Compose stack for local development: **Stalwart** (SMTP, submission, IMAPS, JMAP) and **Mailpit** (outbound sink).
Compose project name `private-mail`. Nothing here is a production configuration.

## Commands

All commands run from the repo root. Docker Desktop must be running.

| Command | What it does |
|---|---|
| `pnpm infra:up` | Start the stack and wait until both containers are healthy. |
| `pnpm infra:bootstrap` | Idempotent setup of Stalwart (see below). Re-running changes nothing. |
| `pnpm infra:ps` | Container status. |
| `pnpm infra:down` | Stop and remove the containers. Data volumes are kept. |
| `pnpm infra:reset -- --yes` | Destructive, local test data only. Removes the containers and both data volumes (all test mailboxes, mail and keys), and the exported certificate. Then run `pnpm infra:up && pnpm infra:bootstrap`. Without `--yes` it refuses. |
| `pnpm infra:unban` | Removes Stalwart auto-bans (`BlockedIp`) for the docker gateway / loopback and restarts Stalwart (it caches bans in memory). Uses the container-internal listener, so it works while the published ports refuse you. |
| `pnpm infra:worker` | `wrangler dev` with the dev certificate trusted (see TLS). |
| `pnpm infra:spike` | Re-runs the Stalwart spikes and prints redacted evidence (`docs/spikes/STALWART_SPIKE.md`). Needs the bootstrap. |

First start: `pnpm infra:up && pnpm infra:bootstrap`. Check: `pnpm test` runs the integration tests (`tests/integration`, `tests/security`); they skip with a printed reason if the stack is not up.

## Ports (all bound to 127.0.0.1)

| Host | Container | Purpose |
|---|---|---|
| 18443 | 443 | HTTPS: JMAP and management API (dev self-signed certificate) |
| 2525 | 25 | SMTP inbound (MX role; no authentication, no relaying) |
| 2587 | 587 | SMTP submission (STARTTLS, authentication required) |
| 2993 | 993 | IMAPS (no mailbox role in this repo is allowed to use it) |
| 18025 | 8025 | Mailpit web UI and API |

Port 8080 is never published: Stalwart's plain-HTTP setup and management listener on 8080 stays container-internal and is only reached through `docker compose exec` during bootstrap (it is also a commonly used port on developer machines).

## What the bootstrap does

1. Starts the stack.
2. Generates a dev self-signed certificate for `mail.localhost` (SAN: `mail.localhost`, `localhost`, `127.0.0.1`, `::1`) inside the Stalwart volume and exports only the public certificate to `infrastructure/stalwart/.generated/mail.localhost.crt` (gitignored).
3. First run only: completes the Stalwart setup wizard. The temporary administrator password that Stalwart prints while unconfigured is read from the container log. `STALWART_RECOVERY_ADMIN` is never set, so there is nothing to remove afterwards (it can impersonate any account, so it must not live in compose).
4. Registers the certificate and adds the submission listener on 587.
5. Applies outbound containment first (see below), then creates the roles, the provisioning account and its scoped API key, the five test domains (`alpha.test`, `beta.test`, `dollz.test`, `fedz.test`, `egirls.test`, automatic DKIM) and two test mailboxes (`alice@alpha.test`, `bob@beta.test`).

Secrets are never printed. They are split over two gitignored files, because wrangler loads every key of the root `.dev.vars` into the Worker environment and the Worker must never receive an admin credential (an admin or impersonation-capable credential in the Worker would let a Worker compromise read every mailbox):

* root `.dev.vars` (Worker): `STALWART_URL`, `STALWART_PROVISIONING_API_KEY` (plus the keys you set yourself);
* `infrastructure/.secrets/dev-admin.env` (admin/test only, never loaded by the Worker): `STALWART_ADMIN_PASSWORD`, `STALWART_TEST_MAILBOX_PASSWORD`, `STALWART_MAILBOX_ROLE_ID`, `DATABASE_URL_DIRECT`. Read by the bootstrap, the integration tests, drizzle-kit (`pnpm db:migrate`) and `pnpm infra:spike`.

If any of the admin/test keys are still in `.dev.vars` (older checkouts), the bootstrap moves them to `dev-admin.env` and deletes them from `.dev.vars`, without printing values. Put `DATABASE_URL_DIRECT` in `dev-admin.env` yourself. `tests/security/dev-secrets.test.ts` fails if an admin/test key name appears in `.dev.vars`. The admin login name is `admin@alpha.test`. The provisioning key expires after 30 days and is renewed by the bootstrap when fewer than 7 days remain. If `dev-admin.env` loses the admin password, the only recovery is `pnpm infra:reset -- --yes`.

## Abuse auto-ban exemption (dev only)

Tests deliberately send to nonexistent recipients and fail logins. Stalwart answers with an automatic IP ban (`security.abuse-ban`, stored as a `BlockedIp` object, cached in memory), and every published-port request arrives from the docker gateway IP, so one ban locks out the whole host. The bootstrap therefore creates `AllowedIp` entries for the docker gateway, `127.0.0.1` and `::1`, and lifts any ban already recorded for them. If it still happens, run `pnpm infra:unban`.

Production must not have this. The exemption exists only because every local client shares one source IP. On the VPS, auto-ban must stay fully active and no `AllowedIp` entry may cover public or proxy addresses; `infrastructure/production/**` does not use this bootstrap.

## Outbound mail is contained

Every non-local recipient is routed to a `Relay` route pointing at the `mailsink` container (Mailpit, port 1025). The built-in MX route is deleted, so no route that resolves MX records exists. Mailpit never relays. Look at what was "sent" at http://127.0.0.1:18025.

Stalwart still makes non-mail outbound requests of its own (DNS lookups for SPF and similar checks, downloads of spam rules and the WebUI bundle from GitHub). No mail leaves the machine.

## TLS and the Worker

Stalwart only offers authentication over TLS (STARTTLS on 587, implicit TLS on 465/993/443). JMAP is served over HTTPS with the dev certificate and clients pin it:

* tests and scripts pass the certificate as `ca` (full verification, no `rejectUnauthorized: false`);
* the Worker under `wrangler dev` trusts it through `NODE_EXTRA_CA_CERTS` (Miniflare adds that file to workerd's outbound trust store). `pnpm infra:worker` sets it. Without it the Worker health check reports `stalwart: "down"`, which is the intended behaviour;
* `STALWART_URL` in `.dev.vars` is `https://127.0.0.1:18443`.

No plaintext-auth fallback is used or needed. `tests/security/stalwart-tls-guard.test.ts` fails if a TLS-verification bypass, a plaintext-auth setting, a recovery admin, a published 8080, an unpinned image or a CA override in Worker config ever appears.

## Files

* `compose.yaml`: the stack (images pinned: `stalwartlabs/stalwart:v1.2.4`, `axllent/mailpit:v1.35.0`).
* `infra.mjs`: the CLI behind the `pnpm infra:*` scripts.
* `stalwart/bootstrap.mjs`, `common.mjs`, `jmap-client.mjs`: bootstrap and a small dependency-free Stalwart client.
* `stalwart/spike.mjs`: evidence generator for the spike document.
