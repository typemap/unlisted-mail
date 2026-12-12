#!/bin/sh
# Runs the production bootstrap on the VPS (see README.md). Idempotent.
# Starts the stack, runs bootstrap-prod.mjs in a node container with host networking (it only talks to the loopback
# management listener 127.0.0.1:8080), restarts Stalwart whenever the script asks for it (exit 10) and runs it again.
# Secrets: /root/private-mail/{admin.env,worker.env} (0600). Nothing secret is printed.
set -eu
APP=/opt/private-mail
SECRETS=/root/private-mail
NODE_IMAGE="${NODE_IMAGE:-node:22-alpine}"

cd "$APP"
umask 077
mkdir -p "$SECRETS"
chmod 700 "$SECRETS"
docker compose up -d --wait

attempt=0
while [ "$attempt" -lt 4 ]; do
  attempt=$((attempt + 1))
  if [ ! -s "$SECRETS/admin.env" ]; then
    # Unconfigured server: Stalwart printed a one-time temporary administrator password in its log. Hand it to the
    # script through a root-only file (removed below), not through a command line or the environment.
    docker compose logs --no-color --no-log-prefix stalwart 2>&1 \
      | grep -oE 'password:[[:space:]]*[^[:space:]]+' | tail -1 | sed -E 's/password:[[:space:]]*//' > "$SECRETS/.wizard-pw" || true
    [ -s "$SECRETS/.wizard-pw" ] || rm -f "$SECRETS/.wizard-pw"
  fi

  set +e
  docker run --rm --network host \
    -e MAIL_HOSTNAME -e MAIL_DOMAINS -e ACME_DIRECTORY -e ACME_CONTACT -e ACME_CHALLENGE \
    -v "$APP/bootstrap:/app:ro" -v "$SECRETS:/secrets" \
    "$NODE_IMAGE" node /app/production/bootstrap-prod.mjs
  rc=$?
  set -e
  rm -f "$SECRETS/.wizard-pw"

  case "$rc" in
    0) exit 0 ;;
    10)
      echo "[run-bootstrap] restarting stalwart"
      docker compose restart stalwart
      docker compose up -d --wait
      ;;
    *) exit "$rc" ;;
  esac
done
echo "[run-bootstrap] gave up after $attempt attempts" >&2
exit 1
