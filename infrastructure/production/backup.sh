#!/bin/sh
# Nightly backup of the production Stalwart. Runs on the VPS as root from /etc/cron.d/private-mail-backup (03:30 UTC).
# Stops nothing: it asks Stalwart for its own consistent data-store backup (RocksDB, zstd, fully verified) through the
# loopback management API, waits for it, then archives that backup together with /etc/stalwart (config) into
#   /var/backups/private-mail/YYYY-MM-DD.tar.zst   (+ .sha256), keeping the newest 7 archives.
# Restore: see infrastructure/production/README.md. The archive contains mail data: it is root-only (0600) and must be
# copied off-host encrypted (not done here, see README "Open items").
set -eu
umask 077

APP=/opt/private-mail
ADMIN_ENV=/root/private-mail/admin.env
DEST=/var/backups/private-mail
NATIVE=$DEST/stalwart-native
KEEP="${KEEP:-7}"
KEEP_NATIVE=4
WAIT_SECONDS=600
MGMT=http://127.0.0.1:8080
STAMP=$(date -u +%Y-%m-%d)
log() { printf '%s backup: %s\n' "$(date -u +%FT%TZ)" "$*"; }

[ -r "$ADMIN_ENV" ] || { log "missing $ADMIN_ENV"; exit 1; }
# shellcheck disable=SC1090
. "$ADMIN_ENV"
mkdir -p "$DEST" "$NATIVE"

# Credentials go to curl through stdin (never on a command line).
api() { # $1 = JSON body
  printf 'user = "%s:%s"\n' "$STALWART_ADMIN_USER" "$STALWART_ADMIN_PASSWORD" |
    curl -fsS --config - -H 'content-type: application/json' "$MGMT/jmap/" -d "$1"
}
newest_native() { # newest completed native backup (manifest.json is written last)
  for d in $(ls -1d "$NATIVE"/backup-* 2>/dev/null | sort -r); do
    [ -f "$d/manifest.json" ] && { basename "$d"; return; }
  done
}

ACCOUNT_ID=$(printf 'user = "%s:%s"\n' "$STALWART_ADMIN_USER" "$STALWART_ADMIN_PASSWORD" |
  curl -fsS --config - "$MGMT/jmap/session" | jq -r '.primaryAccounts["urn:stalwart:jmap"]')
[ -n "$ACCOUNT_ID" ] && [ "$ACCOUNT_ID" != null ] || { log "cannot read management account id"; exit 1; }

before=$(newest_native || true)
log "requesting data-store backup (previous: ${before:-none})"
resp=$(api "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:Task/set\",{\"accountId\":\"$ACCOUNT_ID\",\"create\":{\"t\":{\"@type\":\"StoreMaintenance\",\"maintenanceType\":\"backup\"}}},\"c0\"]]}")
printf '%s' "$resp" | jq -e '.methodResponses[0][1].created.t.id' >/dev/null || { log "backup task rejected"; exit 1; }

waited=0
latest=""
while [ "$waited" -lt "$WAIT_SECONDS" ]; do
  sleep 3
  waited=$((waited + 3))
  latest=$(newest_native || true)
  if [ -n "$latest" ] && [ "$latest" != "$before" ]; then break; fi
  latest=""
done
[ -n "$latest" ] || { log "timeout: no new native backup after ${WAIT_SECONDS}s"; exit 1; }
log "native backup $latest ready"

ETC_PATH=$(docker volume inspect -f '{{.Mountpoint}}' private-mail_stalwart-etc)
STAGE=$(mktemp -d "$DEST/.stage.XXXXXX")
trap 'rm -rf "$STAGE" "$DEST/$STAMP.tar.zst.tmp"' EXIT
mkdir "$STAGE/etc" "$STAGE/data-backup"
cp -a "$ETC_PATH/." "$STAGE/etc/"
cp -al "$NATIVE/$latest" "$STAGE/data-backup/$latest" # hard links: no second copy of the data

tar --zstd -cf "$DEST/$STAMP.tar.zst.tmp" -C "$STAGE" .
tar --zstd -tf "$DEST/$STAMP.tar.zst.tmp" >/dev/null # the archive must list
mv -f "$DEST/$STAMP.tar.zst.tmp" "$DEST/$STAMP.tar.zst"
(cd "$DEST" && sha256sum "$STAMP.tar.zst" > "$STAMP.tar.zst.sha256")
log "archive $DEST/$STAMP.tar.zst ($(du -h "$DEST/$STAMP.tar.zst" | cut -f1))"

# Retention: newest $KEEP archives; newest $KEEP_NATIVE native backups.
ls -1 "$DEST"/*.tar.zst 2>/dev/null | sort -r | tail -n +"$((KEEP + 1))" | while read -r f; do
  rm -f "$f" "$f.sha256"
  log "pruned $f"
done
ls -1d "$NATIVE"/backup-* 2>/dev/null | sort -r | tail -n +"$((KEEP_NATIVE + 1))" | while read -r d; do
  rm -rf "$d"
  log "pruned $d"
done
log "done"
