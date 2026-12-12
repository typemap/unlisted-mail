#!/bin/sh
# Puts Caddy + the secret-header gateway in front of Stalwart's HTTP on the VPS (see README.md "Gateway").
# Runs ON the VPS as root, from /opt/private-mail/bootstrap/production/apply-gateway.sh. Idempotent: a second run changes nothing.
#
#   apply-gateway.sh --dry-run    validate everything and print what would change; changes nothing
#   apply-gateway.sh              apply
#   apply-gateway.sh --verify     only the local checks (also run at the end of apply)
#   apply-gateway.sh --rollback   restore the previous compose file (Stalwart serves 443/80 again), TLS-ALPN-01 challenge again
#
# Expects the new files in /opt/private-mail/stage/: compose.yaml, Caddyfile, gateway.mjs (uploaded by the operator).
# Secrets: /root/private-mail/gateway.env (0600, GATEWAY_SECRET=...). The value is never printed or passed on a command line.
set -eu

APP=/opt/private-mail
STAGE=$APP/stage
SECRETS=/root/private-mail
ENVF=$SECRETS/gateway.env
HOST="${MAIL_HOSTNAME:-mx.example.net}"
CONTACT="${ACME_CONTACT:-postmaster@unlistd.xyz}"
NODE_IMAGE="${NODE_IMAGE:-node:24-alpine}"
CADDY_IMAGE="${CADDY_IMAGE:-caddy:2.10.2-alpine}"
BOOT="$APP/bootstrap/production/run-bootstrap.sh"

MODE=apply
case "${1:-}" in
  "") ;;
  --dry-run) MODE=dry ;;
  --verify) MODE=verify ;;
  --rollback) MODE=rollback ;;
  *) echo "usage: $0 [--dry-run|--verify|--rollback]" >&2; exit 2 ;;
esac

say() { printf '[apply-gateway] %s\n' "$*"; }
die() { printf '[apply-gateway] ERROR: %s\n' "$*" >&2; exit 1; }
# Runs a state-changing command, or only prints it in dry-run mode.
act() { if [ "$MODE" = dry ]; then say "dry-run would: $*"; else "$@"; fi; }
same() { [ -f "$2" ] && cmp -s "$1" "$2"; }

[ "$(id -u)" = 0 ] || die "run as root"
command -v docker >/dev/null || die "docker not found"
cd "$APP"

check_secret_file() {
  [ -f "$ENVF" ] || return 1
  perm=$(stat -c %a "$ENVF")
  [ "$perm" = 600 ] || die "$ENVF must be mode 0600 (is $perm)"
  grep -Eq '^GATEWAY_SECRET=[[:graph:]]{32,}$' "$ENVF" || die "$ENVF must contain GATEWAY_SECRET=<32+ printable characters>"
}

# ---------------------------------------------------------------------------------------------------------------------
verify() {
  say "verify: local checks on 127.0.0.1 (the operator repeats the external ones from another machine, see README)"
  check_secret_file || die "$ENVF missing"
  # shellcheck disable=SC1090
  . "$ENVF"
  fails=0
  hdr=$(mktemp); chmod 600 "$hdr"
  trap 'rm -f "$hdr"' EXIT
  printf 'X-PM-Gateway: %s\n' "$GATEWAY_SECRET" > "$hdr" # curl reads the header from this file, so the secret is never on a command line
  code() { # code <expected> <label> <curl args...>
    want=$1; label=$2; shift 2
    got=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 15 "$@" || true)
    if [ "$got" = "$want" ]; then say "  ok    $label -> $got"; else say "  FAIL  $label -> $got (expected $want)"; fails=$((fails + 1)); fi
  }
  base="--resolve $HOST:443:127.0.0.1 https://$HOST"
  # shellcheck disable=SC2086
  code 404 "no secret: /jmap/session" $base/jmap/session
  # shellcheck disable=SC2086
  code 404 "no secret: /admin" $base/admin
  # shellcheck disable=SC2086
  code 404 "no secret: /healthz/live" $base/healthz/live
  for path in /admin /account /login /api/principal /.well-known/jmap /metrics /; do
    # shellcheck disable=SC2086
    code 404 "secret, blocked path $path" -H "@$hdr" $base$path
  done
  # shellcheck disable=SC2086
  code 200 "secret: /healthz/live" -H "@$hdr" $base/healthz/live
  # shellcheck disable=SC2086
  # Stalwart v1.2.4 answers an anonymous /jmap/session with 200 (no accounts): reaching it proves the forward path.
  code 200 "secret, no API key: /jmap/session reaches Stalwart (anonymous session)" -H "@$hdr" $base/jmap/session
  # Argon2 offload: without the secret the endpoints look like any other missing path; with it they work and enforce bounds.
  for ep in hash verify; do
    # shellcheck disable=SC2086
    code 404 "no secret: POST /internal/argon2/$ep" -X POST -H 'content-type: application/json' -d '{}' $base/internal/argon2/$ep
  done
  # shellcheck disable=SC2086
  code 404 "secret, GET /internal/argon2/hash (POST only)" -H "@$hdr" $base/internal/argon2/hash
  # shellcheck disable=SC2086
  code 200 "secret: argon2 hash (m=19456,t=2,p=1, throw-away password)" -X POST -H "@$hdr" -H 'content-type: application/json' -d '{"password":"verify-only-password","params":{"m":19456,"t":2,"p":1}}' $base/internal/argon2/hash
  # shellcheck disable=SC2086
  code 400 "secret: argon2 hash below the OWASP floor is refused" -X POST -H "@$hdr" -H 'content-type: application/json' -d '{"password":"verify-only-password","params":{"m":4096,"t":1,"p":1}}' $base/internal/argon2/hash
  # shellcheck disable=SC2086
  code 400 "secret: argon2 hash above the ceiling is refused" -X POST -H "@$hdr" -H 'content-type: application/json' -d '{"password":"verify-only-password","params":{"m":1048576,"t":3,"p":1}}' $base/internal/argon2/hash
  code 404 "port 80: everything but the ACME path" "http://127.0.0.1/"
  say "  info  port 80 ACME path answered by Stalwart (any 404/400 here is fine, a 502/000 is not): $(curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://127.0.0.1/.well-known/acme-challenge/probe || true)"

  # Caddy's certificate for the public hostname (issued on first start; allow a few minutes).
  i=0; ok=0
  while [ "$i" -lt 36 ]; do
    if echo | openssl s_client -connect 127.0.0.1:443 -servername "$HOST" -verify_hostname "$HOST" -verify_return_error 2>/dev/null | grep -q 'Verify return code: 0'; then ok=1; break; fi
    i=$((i + 1)); sleep 5
  done
  if [ "$ok" = 1 ]; then say "  ok    TLS certificate for $HOST on 443 is publicly trusted"; else say "  FAIL  no trusted certificate for $HOST on 443 after 3 minutes (docker compose logs caddy)"; fails=$((fails + 1)); fi

  # Stalwart's own 443/80 must not be published any more; its SMTP ports must be.
  # `docker compose port` prints ":0" (exit 0) for an unpublished port.
  published=$(docker compose port stalwart 443 2>/dev/null | grep -v "^:0$" || true)
  if [ -z "$published" ]; then say "  ok    stalwart does not publish 443"; else say "  FAIL  stalwart still publishes 443 ($published)"; fails=$((fails + 1)); fi
  for p in 25 465 587; do
    if docker compose port stalwart "$p" >/dev/null 2>&1; then say "  ok    stalwart publishes $p"; else say "  FAIL  stalwart does not publish $p"; fails=$((fails + 1)); fi
  done
  [ "$fails" = 0 ] || die "$fails check(s) failed"
  say "verify: all checks passed"
}

# ---------------------------------------------------------------------------------------------------------------------
if [ "$MODE" = verify ]; then verify; exit 0; fi

if [ "$MODE" = rollback ]; then
  [ -f "$APP/compose.yaml.pre-gateway" ] || die "no $APP/compose.yaml.pre-gateway: nothing to roll back to"
  say "rollback: restoring the pre-gateway compose file (Stalwart serves 443/80 itself again; the Worker loses its path to Stalwart)"
  cp "$APP/compose.yaml.pre-gateway" "$APP/compose.yaml"
  docker compose up -d --wait --remove-orphans
  ACME_CHALLENGE=TlsAlpn01 "$BOOT"
  say "rollback done. Kept: caddy-data volume, gateway.env, $APP/Caddyfile and $APP/gateway (harmless, unused)."
  exit 0
fi

# ---- preflight (read-only) ------------------------------------------------------------------------------------------
[ -f "$STAGE/compose.yaml" ] && [ -f "$STAGE/Caddyfile" ] && [ -f "$STAGE/gateway.mjs" ] || die "missing files in $STAGE (need compose.yaml, Caddyfile, gateway.mjs)"
[ -x "$BOOT" ] || die "$BOOT not found (deploy the bootstrap folder first, see README)"
[ -s "$SECRETS/admin.env" ] || die "$SECRETS/admin.env missing: the server is not bootstrapped yet"
say "preflight: validating staged files"
docker run --rm -v "$STAGE:/app:ro" "$NODE_IMAGE" node --check /app/gateway.mjs
docker run --rm -e "ACME_CONTACT=$CONTACT" -e "MAIL_HOSTNAME=$HOST" -v "$STAGE/Caddyfile:/etc/caddy/Caddyfile:ro" "$CADDY_IMAGE" caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 \
  || die "Caddyfile does not validate"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
printf 'GATEWAY_SECRET=%s\n' "validation-only-validation-only-0000" > "$tmp/gw.env"
sed "s|/root/private-mail/gateway.env|$tmp/gw.env|" "$STAGE/compose.yaml" > "$tmp/compose.yaml"
docker compose -f "$tmp/compose.yaml" --project-directory "$APP" config -q || die "staged compose.yaml does not validate"
if awk '/^  stalwart:/{s=1;next} /^  [a-z]/{s=0} s && /"(443|80):/{f=1} END{exit !f}' "$STAGE/compose.yaml"; then
  die "staged compose.yaml still publishes 443/80 on the stalwart service"
fi
say "preflight ok"

# ---- 1. secret ------------------------------------------------------------------------------------------------------
if check_secret_file; then
  say "gateway secret: present ($ENVF)"
else
  say "gateway secret: creating $ENVF (256-bit random hex, 0600; never printed)"
  if [ "$MODE" != dry ]; then
    # Subshell: the restrictive umask must not leak into the rest of the script (it made $APP/gateway 0700 on the first
    # production run, so the non-root container user could not read gateway.mjs).
    ( umask 077; mkdir -p "$SECRETS"; chmod 700 "$SECRETS"
      printf 'GATEWAY_SECRET=%s\n' "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" > "$ENVF"
      chmod 600 "$ENVF" )
  fi
fi

GW_CHANGED=0
CADDY_CHANGED=0
# ---- 2. files -------------------------------------------------------------------------------------------------------
act mkdir -p -m 0755 "$APP/gateway"
for pair in "$STAGE/gateway.mjs:$APP/gateway/gateway.mjs" "$STAGE/Caddyfile:$APP/Caddyfile"; do
  src=${pair%%:*}; dst=${pair#*:}
  if same "$src" "$dst"; then say "unchanged: $dst"; else
    act install -m 0644 "$src" "$dst"
    case "$dst" in *gateway.mjs) GW_CHANGED=1 ;; *Caddyfile) CADDY_CHANGED=1 ;; esac
  fi
done

# ---- 3. rollback point ----------------------------------------------------------------------------------------------
if grep -q '^  caddy:' "$APP/compose.yaml"; then
  say "compose.yaml already contains the gateway stack"
elif [ -f "$APP/compose.yaml.pre-gateway" ]; then
  say "rollback point already exists: compose.yaml.pre-gateway"
else
  act cp -p "$APP/compose.yaml" "$APP/compose.yaml.pre-gateway"
fi

# ---- 4. Stalwart ACME: HTTP-01 (BEFORE any port moves, so a rejection leaves the server untouched) -------------------
say "step: Stalwart certificate challenge -> HTTP-01 (served through Caddy on port 80)"
if [ "$MODE" = dry ]; then
  say "dry-run would: ACME_CHALLENGE=Http01 $BOOT"
else
  ACME_CHALLENGE=Http01 "$BOOT"
fi

# ---- 5. swap the stack ----------------------------------------------------------------------------------------------
if same "$STAGE/compose.yaml" "$APP/compose.yaml"; then
  say "unchanged: compose.yaml (stack already current)"
else
  say "step: install the new compose.yaml and recreate the stack (SMTP is down for roughly a minute while Stalwart restarts)"
  act install -m 0644 "$STAGE/compose.yaml" "$APP/compose.yaml"
fi
act docker compose up -d --wait --remove-orphans
# gateway.mjs is bind-mounted: compose does not notice a changed file, so restart the container to load the new code.
if [ "$GW_CHANGED" = 1 ]; then act docker compose up -d --force-recreate --no-deps --wait gateway; fi
# Same for the Caddyfile (admin API is off, so Caddy only reads it at start).
if [ "$CADDY_CHANGED" = 1 ]; then act docker compose up -d --force-recreate --no-deps --wait caddy; fi

if [ "$MODE" = dry ]; then say "dry-run complete: nothing was changed"; exit 0; fi
verify
say "done. Next: hand the secret to the Worker (README step 'Worker secrets'), then the external checks."
