# Production mail server (VPS)

Stalwart `v1.2.4` (pinned; upgrades are explicit) on a single VPS. The hosted instance serves the mail domain `unlistd.xyz`;
replace it with your own domain. The examples use `mx.example.net` as the server hostname and HELO name (its A record and
PTR must match) and `203.0.113.10` as the VPS address. The parent zone `example.net` and its existing mail are never touched.
Local development is unchanged and lives in `../compose.yaml`; nothing in this folder is used by `pnpm dev`.

| File | Purpose |
|---|---|
| `compose.yaml` | The production stack: Stalwart + gateway + Caddy (deployed to `/opt/private-mail/compose.yaml`) |
| `Caddyfile` | Public TLS front door: only `/jmap/*` and `/healthz/live` go on, everything else is 404 |
| `gateway.mjs` | Secret-header check (constant time) + path allow-list in front of Stalwart's HTTP, plus the Argon2id endpoints `POST /internal/argon2/{hash,verify}` (Node 24.7+ built-in `crypto.argon2`, see Argon2 offload); tests: `tests/security/gateway-proxy.test.ts`, `tests/security/gateway-argon2.test.ts` |
| `apply-gateway.sh` | Idempotent installer on the VPS: `--dry-run`, apply, `--verify`, `--rollback` |
| `check-certs.sh` | Expiry watch for the two certificates (Caddy on 443, Stalwart on SMTP) |
| `run-bootstrap.sh` | Wrapper: starts the stack, runs the bootstrap in a node container, restarts Stalwart when asked, re-runs |
| `bootstrap-prod.mjs` | Idempotent configuration (wizard, listeners, ACME, routing, roles, provisioner, key, domains, backup target) |
| `backup.sh` | Nightly backup (deployed to `/opt/private-mail/backup.sh`, cron 03:30 UTC) |

## Layout on the VPS

```
/opt/private-mail/compose.yaml          the stack (project name private-mail)
/opt/private-mail/backup.sh             nightly backup
/opt/private-mail/bootstrap/            copy of production/ + stalwart/{common,jmap-client}.mjs (bootstrap reuses the dev lists)
/root/private-mail/admin.env  (0600)    STALWART_ADMIN_USER, STALWART_ADMIN_PASSWORD, STALWART_MAILBOX_ROLE_ID
/root/private-mail/worker.env (0600)    STALWART_PROVISIONING_API_KEY (meant for the Worker)
/root/private-mail/gateway.env (0600)   GATEWAY_SECRET (the other secret meant for the Worker, as STALWART_GATEWAY_SECRET)
/opt/private-mail/Caddyfile, gateway/gateway.mjs   deployed by apply-gateway.sh from /opt/private-mail/stage/
/var/backups/private-mail/              YYYY-MM-DD.tar.zst (+ .sha256), keep 7; stalwart-native/ (keep 4)
docker volumes                          private-mail_stalwart-etc (config.json), private-mail_stalwart-data (RocksDB)
```

Secrets exist only in the two env files. They are never printed, never in the repo, and the admin password is not
copied anywhere else. The admin and worker files are separate on purpose: the Worker
secrets can be read and copied without ever exposing the admin credential.

Published ports: 25, 465, 587 (Stalwart) and 443, 80 (Caddy, see Gateway); ufw allows the same, plus 22. 8080 is bound to
`127.0.0.1` only: it is the setup/management listener used by the bootstrap and `backup.sh`. IMAP, POP3 and ManageSieve listeners exist inside Stalwart but are neither published nor allowed by ufw.
Docker publishes ports around ufw, so the compose `ports:` list is the real exposure list: keep it minimal.

With the gateway in place Caddy owns 443 and 80 and Stalwart's own HTTP listeners are not published (see Gateway).
Without it Stalwart would serve 443 itself and expose its web admin and management API to the internet.

## SSH

Use the dedicated key with `IdentitiesOnly`:

```
ssh -i ~/.ssh/private_mail_vps_ed25519 -o IdentitiesOnly=yes root@203.0.113.10
```

Password login is disabled (`PasswordAuthentication no`). Do not edit `authorized_keys` from scripts.

## Deploy (first time) and re-run

From the repo root on the operator's machine (`--owner=0 --group=0` keeps file ownership sane):

```
SSH="ssh -i ~/.ssh/private_mail_vps_ed25519 -o IdentitiesOnly=yes root@203.0.113.10"
scp -i ~/.ssh/private_mail_vps_ed25519 -o IdentitiesOnly=yes infrastructure/production/compose.yaml root@203.0.113.10:/opt/private-mail/compose.yaml
tar --owner=0 --group=0 -C infrastructure -cf - production/bootstrap-prod.mjs production/run-bootstrap.sh production/backup.sh \
    stalwart/common.mjs stalwart/jmap-client.mjs | $SSH 'mkdir -p /opt/private-mail/bootstrap && tar -C /opt/private-mail/bootstrap -xf - \
    && install -m 0750 /opt/private-mail/bootstrap/production/backup.sh /opt/private-mail/backup.sh'
$SSH '/opt/private-mail/bootstrap/production/run-bootstrap.sh'
```

Base hardening (done once per server): `apt upgrade`, `unattended-upgrades` enabled, `ufw` default deny incoming with
22, 25, 80, 443, 465, 587 allowed, Docker Engine and the compose plugin from Docker's apt repository, Docker daemon
log rotation (10 MB x 5). Cron: `/etc/cron.d/private-mail-backup` (`30 3 * * *`), log `/var/log/private-mail-backup.log`
(logrotate weekly x 8).

`run-bootstrap.sh` is safe to re-run at any time: a second run prints "no changes". Optional environment variables
(passed through): `MAIL_HOSTNAME` (default `mx.example.net`), `MAIL_DOMAINS` (default `unlistd.xyz`, comma separated, add a
domain here and re-run), `ACME_DIRECTORY` (default Let's Encrypt production; use
`https://acme-staging-v02.api.letsencrypt.org/directory` only on a fresh, not-yet-live server), `ACME_CONTACT`
(default `postmaster@unlistd.xyz`, a placeholder: that mailbox does not exist yet).

What the bootstrap sets up: wizard with server domain `mx.example.net` (system accounts stay out of the user namespace and
`example.net` does not become a local domain, so mail from our users to `@example.net` still goes out to that domain's own MX); submission
listener 587; ACME (TLS-ALPN-01 on 443) for exactly `mx.example.net`, set as the default certificate; outbound strategy
"local domains local, everything else MX" (asserted on every run); custom roles; provisioning account
`provisioner@mx.example.net` (no password) and its API key; domains from `MAIL_DOMAINS` created through that key, then
DKIM automatic (Ed25519 + RSA-2048), DNS manual, certificate manual, catch-all off; the backup target. It creates no
user mailbox: mailboxes are created later by the Worker (or the admin CLI).

Provisioning key: 30-day expiry, `allowedIps` is deliberately empty (see "Why `allowedIps` stays empty" in Gateway). It is
create-only: it can create domains, accounts and per-mailbox API keys, but cannot change the credentials of existing
accounts, so a leaked key cannot take over a mailbox. It must be rotated before expiry: a re-run of `run-bootstrap.sh` renews the expiry when
less than 7 days remain. Hand it to the Worker once with `wrangler secret put STALWART_PROVISIONING_API_KEY`
(read it from `/root/private-mail/worker.env` on the VPS; do not paste it into chat or logs). `STALWART_URL` for the
Worker is `https://mx.example.net` (publicly trusted certificate, no CA override).

## Gateway: what the internet can reach

```
internet --443--> Caddy (TLS, own ACME cert, 64 MB body cap)
                    |  only /jmap/* and /healthz/live, everything else: bare 404
                    v
                 gateway (node, no deps): X-PM-Gateway == GATEWAY_SECRET (SHA-256 + timingSafeEqual) else bare 404;
                    |  method+path allow-list (the Worker's exact calls) else 404; strips the secret and proxy headers
                    v
                 Stalwart plain HTTP listener stalwart:8080 (Docker network only)  +  Stalwart's own API key (Authorization)

internet --80---> Caddy: only /.well-known/acme-challenge/* -> Stalwart (its SMTP certificate renews with HTTP-01); rest 404
internet --25/465/587--> Stalwart directly (unchanged)
```

Not reachable from outside at all: `/admin`, `/account`, `/login`, `/api` (management REST), `/.well-known/*`, `/metrics`, OAuth, and
Stalwart's own 443/80 listeners (no longer published). Even WITH the secret the gateway only forwards the Worker's calls:
`GET /healthz/live`, `GET /jmap/session`, `POST /jmap/`, `POST /jmap/upload/<acc>/`, `GET /jmap/download/<acc>/<blob>/<name>`,
`GET /jmap/eventsource/`. A missing or wrong secret and a disallowed path give the SAME empty 404, so a scanner cannot tell what lives
here. Stalwart's API key stays the second factor, so a leaked gateway secret alone gives nothing and a leaked key alone is
unusable from the internet. Management methods (`x:*`) travel inside `POST /jmap/` and are limited by the key's permissions.

Certificates. Caddy takes 443 and gets its own certificate (TLS-ALPN-01, which only needs 443, so the HTTP
challenge is disabled in Caddy). Stalwart keeps its OWN ACME client for the SMTP certificate (25/465/587) and switches to
HTTP-01, answered through Caddy's port 80 (the only thing port 80 forwards). Rejected alternatives: (a) Caddy owns the
certificate and Stalwart reads Caddy's files: Stalwart would not reload them on renewal without a restart and a silent
renewal failure shows up months later as broken SMTP TLS; (b) keep Stalwart on 443 and put the gateway elsewhere: Stalwart's
admin would stay exposed, and Workers' outbound ports are limited; (c) DNS-01: needs API access to the DNS provider of the hostname's zone, which is not assumed.
Cost: two certificates for `mx.example.net` from Let's Encrypt (far below its duplicate-certificate limit). Risk to verify: that
Stalwart v1.2.4 accepts `challengeType: Http01` on the existing provider and answers the challenge on its 8080 listener
(unit-tested only by its documentation, never against Let's Encrypt from this machine). `apply-gateway.sh` switches the
challenge BEFORE moving any port, so a rejection leaves the server untouched. `check-certs.sh` is the early warning if a
renewal fails (the current certificate stays valid for weeks, so a failed HTTP-01 renewal is visible well before expiry).

Why `allowedIps` stays empty. Workers' outbound requests come from Cloudflare's anycast ranges, not from a fixed address,
and the range list changes; an IP allow-list would either break production randomly or be so wide (all of Cloudflare, shared with
every other customer) that it protects nothing. The controls are therefore: gateway secret + Stalwart API key + the key's narrow
scope (create-only) + 30-day expiry and rotation. The gateway secret is rotated the same way (see Rotation).

Admin access. The Stalwart web admin and management API are reachable only on the VPS loopback:
`ssh -i ~/.ssh/private_mail_vps_ed25519 -o IdentitiesOnly=yes -L 8080:127.0.0.1:8080 root@203.0.113.10`, then open
`http://127.0.0.1:8080/` on your machine. `run-bootstrap.sh` and `backup.sh` already use the loopback port.

Rotation. Gateway secret: write a new `GATEWAY_SECRET=` into `/root/private-mail/gateway.env` (0600), `docker compose up -d --force-recreate
gateway`, then `wrangler secret put STALWART_GATEWAY_SECRET --env production` with the new value; between the two steps the Worker is
refused (404 from the gateway), so do both within a minute.

### Argon2 offload

The Cloudflare Workers free plan allows 10 ms CPU per request; Argon2id (m=32 MiB, t=3) costs ~900 ms there, so register, login and recover
fail with `exceededCpu` when hashing runs inside the Worker. In production the Worker therefore sends the NFKC-normalized password to the gateway
(`POST https://mx.example.net/internal/argon2/hash` and `/verify`, same `X-PM-Gateway` secret, JSON, 8 KiB body cap) and only the memory-hard
derivation runs on the VPS. PHC strings are byte-identical to the in-process ones (existing hashes keep verifying, tested both ways).

* Gateway enforces the OWASP floor (m=19456, t=2, p=1) and a ceiling (m=262144, t=12, p=4) on `hash`; `verify` accepts any stored hash up to the ceiling.
* At most 4 jobs and 256 MiB of Argon2 memory in flight, 8 waiting up to 5 s, otherwise `503 busy`; a job past 15 s answers 503 and frees its slot.
* The Worker fails CLOSED: gateway down, busy, 404 (wrong secret), redirect or malformed answer -> `503 hasher_unavailable`. There is no fallback to in-process
  Argon2 and an error is never a "password ok". Login still reserves its rate-limit attempt BEFORE the remote call.
* Worker var `PASSWORD_HASHER=gateway` is set in `wrangler.jsonc` `env.production.vars` (not a secret); unset/`local` is the in-process default for tests and local dev.
  It reuses `STALWART_URL` and `STALWART_GATEWAY_SECRET`. Any other value, or a missing/short secret, fails closed.
* The gateway image is `node:24-alpine` (`crypto.argon2` needs Node >= 24.7); `apply-gateway.sh` force-recreates the gateway container whenever
  `gateway.mjs` changed (it is bind-mounted, compose would not notice) and its verify step checks the new endpoints (404 without the secret, 200 with it, 400 outside the bounds).
* Caddy forwards only `/healthz/live`, `/jmap/*` and the two `/internal/argon2/*` paths.

Rollout order (the Worker must not be deployed first: with `gateway` selected and no endpoint on the VPS every login would answer 503):
1. VPS: upload the staged files and run `apply-gateway.sh` as in the next section (it also pulls `node:24-alpine`, reloads Caddy and the gateway). Expect a short gateway restart; Stalwart/SMTP is untouched if only these files changed.
2. External check from your machine: `curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d '{}' https://mx.example.net/internal/argon2/hash` -> 404 (no secret).
3. Deploy the Worker (`pnpm exec wrangler deploy --env production`), then try a login. Rollback of the Worker alone is safe at any time (previous version hashes in-process, which is what failed on the free plan); rolling the gateway back needs `PASSWORD_HASHER` removed first.

### Deploy the gateway (operator runbook, on the VPS as root)

```
SSHK="-i ~/.ssh/private_mail_vps_ed25519 -o IdentitiesOnly=yes"; SSH="ssh $SSHK root@203.0.113.10"
# 1. upload (changes nothing live): staged files + the bootstrap folder (it carries the new ACME_CHALLENGE support)
tar --owner=0 --group=0 -C infrastructure/production -cf - compose.yaml Caddyfile gateway.mjs | $SSH 'mkdir -p /opt/private-mail/stage && tar -C /opt/private-mail/stage -xf -'
tar --owner=0 --group=0 -C infrastructure -cf - production/bootstrap-prod.mjs production/run-bootstrap.sh production/backup.sh production/apply-gateway.sh production/check-certs.sh \
    stalwart/common.mjs stalwart/jmap-client.mjs | $SSH 'mkdir -p /opt/private-mail/bootstrap && tar -C /opt/private-mail/bootstrap -xf - && chmod 0750 /opt/private-mail/bootstrap/production/*.sh'
# 2. backup first, then a dry run (validates everything, prints the plan, changes nothing)
$SSH '/opt/private-mail/backup.sh && /opt/private-mail/bootstrap/production/apply-gateway.sh --dry-run'
# 3. apply (about a minute of SMTP downtime while Stalwart is recreated; ends with the local verification)
$SSH '/opt/private-mail/bootstrap/production/apply-gateway.sh'
# 4. certificate watch (also add to cron weekly if wanted)
$SSH '/opt/private-mail/bootstrap/production/check-certs.sh'
```

External checks, from the operator's machine (not the VPS), after step 3:

```
curl -s -o /dev/null -w '%{http_code}\n' https://mx.example.net/admin            # 404
curl -s -o /dev/null -w '%{http_code}\n' https://mx.example.net/jmap/session     # 404 (no secret)
curl -s -o /dev/null -w '%{http_code}\n' https://mx.example.net/api/principal    # 404
curl -s -o /dev/null -w '%{http_code}\n' http://mx.example.net/                  # 404
curl -s -o /dev/null -w '%{http_code}\n' https://mx.example.net/healthz/live     # 404 (no secret): liveness is no longer public
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d '{}' https://mx.example.net/internal/argon2/hash   # 404 (no secret)
echo QUIT | openssl s_client -connect mx.example.net:25 -starttls smtp -servername mx.example.net -verify_hostname mx.example.net   # SMTP TLS still fine
```

Rollback: `$SSH '/opt/private-mail/bootstrap/production/apply-gateway.sh --rollback'` restores the previous compose file (Stalwart serves
443/80 itself again, which re-exposes its admin: do it only to recover, then fix forward), removes Caddy and the gateway and sets
the ACME challenge back to TLS-ALPN-01. Data volumes are never touched. The Worker loses its path to Stalwart while rolled back.

## Worker (Cloudflare) in production

`private-mail-api` is deployed with `wrangler deploy --env production` (see `wrangler.jsonc`
`env.production`): no routes, no workers.dev, no preview URLs, observability off. It is reachable only through the service
binding `MAIL_API` of the Worker `unlisted-site`, which strips `/mail` so the Worker sees `/api/v1/*`. Plain vars set in
`wrangler.jsonc`: `APP_ORIGIN=https://unlistd.xyz` and the per-user limits. The Stalwart address is NOT in the config (a static test keeps every
`STALWART_*` name out of it), so it is set like a secret.

Secrets (names only; values never go in the repo, a ticket or a chat). Set each once, in the repository root, with the prompt
(the value is not echoed) or from stdin:

| Secret | Value | How to produce it |
|---|---|---|
| `DATABASE_URL` | Neon PRODUCTION project, pooled connection string (host contains `-pooler`) | Neon console of the production project, see Neon production |
| `SESSION_SECRET` | 32+ random characters (HKDF input for rate-limit keys) | `openssl rand -base64 48` |
| `CREDENTIAL_WRAP_KEY` | base64 of 32 random bytes (wraps stored mailbox credentials). Back it up offline: losing it makes every stored mailbox credential unrecoverable. Never reuse the dev value. | `openssl rand -base64 32` |
| `STALWART_URL` | `https://mx.example.net` (not secret; stored the same way because the config must not name Stalwart) | type it |
| `STALWART_PROVISIONING_API_KEY` | Stalwart provisioning key (30-day expiry, rotate before) | `grep '^STALWART_PROVISIONING_API_KEY=' /root/private-mail/worker.env` on the VPS |
| `STALWART_GATEWAY_SECRET` | the gateway secret (32+ characters) | `GATEWAY_SECRET` in `/root/private-mail/gateway.env` on the VPS |

Optional: `STALWART_MAILBOX_ROLE_ID` (not secret, discovered when absent; value in `admin.env`).

```
pnpm exec wrangler secret put SESSION_SECRET --env production              # prompts; paste, Enter
printf '%s' 'https://mx.example.net' | pnpm exec wrangler secret put STALWART_URL --env production
pnpm exec wrangler secret put CREDENTIAL_WRAP_KEY --env production         # prompts; paste the value you generated into the password manager
# Secrets that live on the VPS go straight from the VPS into wrangler without being displayed:
ssh $SSHK root@203.0.113.10 "sed -n 's/^STALWART_PROVISIONING_API_KEY=//p' /root/private-mail/worker.env" | pnpm exec wrangler secret put STALWART_PROVISIONING_API_KEY --env production
ssh $SSHK root@203.0.113.10 "sed -n 's/^GATEWAY_SECRET=//p' /root/private-mail/gateway.env"              | pnpm exec wrangler secret put STALWART_GATEWAY_SECRET --env production
```

(Generate `SESSION_SECRET` and `CREDENTIAL_WRAP_KEY` into the password manager first, then paste them at the prompt: a value piped straight into wrangler cannot be recovered afterwards.)
The Worker refuses mail operations (503) if `STALWART_GATEWAY_SECRET` is set but shorter than 32 characters, and Stalwart traffic is
dropped by the gateway if it is missing, so a forgotten secret fails closed. The Worker never holds the Stalwart admin credential.

## Neon production (separate database)

Never point production at the development branch, and never run tests or seeds against production.

1. Create a separate Neon project for production (for example `private-mail-prod`), not a branch
   of the dev project, so it has separate credentials and history and a dev-side reset cannot reach it. Keep point-in-time restore on.
2. In that project create a role for the app (for example `pm_app`) and use its two strings: the POOLED one (`-pooler` host) is
   `DATABASE_URL` for the Worker, the DIRECT one is `DATABASE_URL_DIRECT` for migrations and the admin CLI. Append
   `&application_name=pm-production` to BOTH. The tag is what the guard recognises: tests, `admin:seed-local` and
   `admin:reset-password` refuse a tagged URL (`PM_ENV=production` in the environment does the same for every URL).
   If the pooler rejects the parameter, tag only the direct URL and set `PM_ENV=production` in the shell used for production work.
3. Migrate from the repository root with the production URL in the SHELL environment (shell variables win over the dev files,
   which the scripts only load when a variable is not already set):

```
read -rs DATABASE_URL_DIRECT && export DATABASE_URL_DIRECT   # paste the tagged DIRECT url, Enter (not echoed)
pnpm db:migrate                                              # applies the committed migrations to production only
```

   Review `packages/database/migrations` first; never run `db:generate` against production, never edit applied migrations, and
   take a Neon restore point (branch from `main`) before any migration that drops or rewrites data.
4. Do not store the production URLs in `.dev.vars` or `infrastructure/.secrets/`; they exist in the Cloudflare secret store and in
   the operator's password manager only.

## First production admin

After `pnpm db:migrate`, with the production DIRECT URL in the shell as above (one admin only; a second needs `--force-additional`):

```
read -rs DATABASE_URL_DIRECT && export DATABASE_URL_DIRECT
read -rs ADMIN_PW && printf '%s\n' "$ADMIN_PW" | pnpm admin:create --login admin@unlistd.xyz --password-stdin; unset ADMIN_PW
```

The password policy of the CLI applies (12+ characters; generate one in a password manager). The login is an email-like
identifier of your choice. `admin:reset-password` on a production-tagged URL additionally needs `--confirm-production`.
It revokes all sessions. After the first login, enrol TOTP in the app and keep the recovery codes offline.
The admin then adds the mail domain (here `unlistd.xyz`) in the app. The domain already exists in Stalwart from the bootstrap: check that the
app adopts it rather than failing.

## Update (Stalwart version)

Upgrades are explicit: the image tag is pinned. Never use a floating tag.

1. Read the release notes for breaking changes. Run `/opt/private-mail/backup.sh` and copy the archive off the VPS.
2. Edit the image tag in `compose.yaml` (repo, then deploy as above), then on the VPS:
   `cd /opt/private-mail && docker compose pull && docker compose up -d --wait`.
3. `run-bootstrap.sh` (idempotent), then the verification below.

## Verify (from any machine)

```
echo QUIT | openssl s_client -connect mx.example.net:443 -servername mx.example.net -verify_hostname mx.example.net -verify_return_error   # Caddy's certificate
echo QUIT | openssl s_client -connect mx.example.net:25  -starttls smtp -servername mx.example.net -verify_hostname mx.example.net
# liveness is behind the gateway secret now: run it on the VPS with apply-gateway.sh --verify (or curl with the X-PM-Gateway header)
```

Relay safety: an unauthenticated `RCPT TO:<x@example.org>` on port 25 must answer `550 5.7.1 Relay not allowed`, and
`MAIL FROM` on 587/465 without AUTH must answer `503 5.5.1 You must authenticate first`. Never send DATA in such a test.

## Backup

* Nightly at 03:30 UTC: `backup.sh` asks Stalwart for its own consistent data-store backup (RocksDB, zstd, full
  read-back verification) through the loopback management API, waits for it, then archives that backup plus
  `/etc/stalwart` into `/var/backups/private-mail/YYYY-MM-DD.tar.zst` (+ `.sha256`). It stops nothing. Newest 7 archives
  are kept; Stalwart's own schedule (03:15) is only a safety net and the newest 4 native backups are kept.
* Manual run: `/opt/private-mail/backup.sh`. List: `tar --zstd -tf /var/backups/private-mail/<date>.tar.zst`.
* Archives hold mail data (ciphertext for accounts with encryption at rest, plaintext otherwise) and are root-only (0600).
  They are NOT yet copied off the VPS and NOT yet encrypted: a disk failure of this VPS loses both data and backups.
  See open items.

## Restore

Practise it into scratch volumes first (start a throwaway Stalwart on the restored data and check that the domains, accounts
and custom roles are listed). Real restore, with the stack stopped:

```
cd /opt/private-mail && docker compose down
R=$(mktemp -d /root/restore.XXXXXX)
tar --zstd -xf /var/backups/private-mail/<date>.tar.zst -C $R && chmod -R a+rX $R
# empty target volumes (only on a rebuilt server, or after consciously discarding the broken ones):
#   docker volume rm private-mail_stalwart-data private-mail_stalwart-etc   (DESTRUCTIVE: never on a live server without a verified backup)
docker volume create private-mail_stalwart-data; docker volume create private-mail_stalwart-etc
docker run --rm --user 0 -v private-mail_stalwart-etc:/etc/stalwart -v private-mail_stalwart-data:/var/lib/stalwart -v $R/etc:/src:ro alpine \
  sh -c 'cp /src/config.json /etc/stalwart/ && chmod 600 /etc/stalwart/config.json && chown -R 2000:2000 /etc/stalwart /var/lib/stalwart'
docker run --rm --user 2000 -v private-mail_stalwart-etc:/etc/stalwart -v private-mail_stalwart-data:/var/lib/stalwart \
  -v $R/data-backup:/backups:ro --entrypoint /usr/local/bin/stalwart stalwartlabs/stalwart:v1.2.4 \
  -c /etc/stalwart/config.json -r /backups --force
docker compose up -d --wait && rm -rf $R
```

`--backup-name <backup-...>` selects a specific backup (default: the newest). After a restore on a NEW server the
admin credential in `/root/private-mail/admin.env` still matches (it is part of the data). Re-run `run-bootstrap.sh`
to confirm nothing drifted. ACME certificates are re-issued automatically if missing.

## Rollback

* Configuration drift: `run-bootstrap.sh` re-asserts the intended state.
* Bad Stalwart upgrade: set the previous image tag in `compose.yaml`, `docker compose up -d`. If the new version already
  migrated the data store, restore the pre-upgrade archive (see Restore) with the previous image.
* Bad bootstrap/compose change: the previous `compose.yaml` is in git; redeploy it. Stalwart data is in named volumes and
  survives `docker compose down` (never use `down -v` on the live server).
* Recovering a lost admin password is not scripted; the admin credential is in `admin.env` and in every backup.

## DKIM

Keys are generated by Stalwart for each domain created here. They do not rotate automatically while DNS management is
manual. If a domain is added later, copy its records from the server:
`x:Domain/get` field `dnsZoneFile` (admin UI, or the same JMAP call the bootstrap uses), and add them at your DNS provider.

## Open items

1. Off-host, encrypted backups (destination and key custody are up to the operator; Stalwart supports S3-compatible targets and
   an encryption key for its native backups).
2. Provisioning key `allowedIps` stays empty: control is scope + expiry + rotation + the gateway secret
   (`pnpm admin:key-audit` lists the API keys on the server and can revoke unexpected ones).
3. MTA-STS policy and certificate, TLS-RPT mailbox.
4. Disk encryption below Stalwart: a plaintext remnant of received mail persists in the store until compaction.
5. SPF for the HELO name `mx.example.net` needs a record in the `example.net` zone (optional).
6. The Docker image `node:22-alpine` is used by the bootstrap only (floating major tag; it does not run in production). The gateway runs `node:24-alpine` (built-in Argon2).
