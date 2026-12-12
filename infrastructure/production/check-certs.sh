#!/bin/sh
# Certificate expiry watch for the production mail host (two independent ACME clients exist, Caddy for 443 and
# Stalwart for SMTP 25/465/587). Exit 1 if any endpoint presents a certificate that expires in under WARN_DAYS (default 14),
# does not verify, or cannot be reached. Run by hand after the gateway change and weekly from cron (README).
set -u
HOST="${MAIL_HOSTNAME:-mx.example.net}"
WARN_DAYS="${WARN_DAYS:-14}"
SECS=$((WARN_DAYS * 86400))
bad=0
check() { # check <label> <s_client args...>
  label=$1; shift
  out=$(echo | openssl s_client "$@" -servername "$HOST" -verify_hostname "$HOST" -verify_return_error 2>/dev/null)
  if ! printf '%s' "$out" | grep -q 'Verify return code: 0'; then echo "FAIL $label: certificate does not verify or endpoint unreachable"; bad=1; return; fi
  end=$(printf '%s' "$out" | openssl x509 -noout -enddate 2>/dev/null | sed 's/^notAfter=//')
  if printf '%s' "$out" | openssl x509 -noout -checkend "$SECS" >/dev/null 2>&1; then echo "ok   $label: valid until $end"; else echo "WARN $label: expires within $WARN_DAYS days ($end)"; bad=1; fi
}
check "443  (Caddy)"           -connect "$HOST:443"
check "465  (Stalwart)"        -connect "$HOST:465"
check "587  (Stalwart)"        -connect "$HOST:587" -starttls smtp
check "25   (Stalwart)"        -connect "$HOST:25" -starttls smtp
exit "$bad"
