#!/usr/bin/env bash
# Renew the server certificate of a standalone installation before it expires:
#
#   sudo ./deploy/standalone/renew-tls.sh [--root /opt/ravi-standalone] [--within-days 30] [--force]
#
# The installer signs a 397-day server certificate with the private CA of the installation. This script signs a new one
# for the same names, with the same key, when fewer than --within-days days are left (or always, with --force), puts it in
# place and restarts the proxy, which reads the certificate only when it starts. The key is kept on purpose: the capture
# browser pins it (RAVI_PAGES_BROWSER_TLS_SPKI), so a new key would break Pages captures until the environment changed.
# The CA is not renewed here (it is valid for 10 years). Nothing changes when the certificate is still valid for longer.
# A run that cannot sign or check the new certificate leaves the current one in place.
set -euo pipefail

ROOT=/opt/ravi-standalone
WITHIN_DAYS=30
FORCE=0
PROJECT=ravi-standalone
HOST_RECORD=/etc/ravi-standalone-root
DAYS=397

usage() {
  cat <<'EOF'
Usage: sudo ./deploy/standalone/renew-tls.sh [--root <dir>] [--within-days <n>] [--force]

  --root <dir>         Installation directory (default: /opt/ravi-standalone)
  --within-days <n>    Renew when fewer than n days are left (default: 30)
  --force              Renew now, however many days are left
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT="${2:?--root needs a value}"; shift 2 ;;
    --within-days) WITHIN_DAYS="${2:?--within-days needs a value}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) printf 'renew-tls.sh: unknown argument: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

log() { printf '==> %s\n' "$*"; }
fail() { printf 'renew-tls.sh: %s\n' "$*" >&2; exit 1; }
# canonical_root <path>: one slash between the parts and none at the end ("/" stays "/"). The host record is compared
# as text, so "/opt/ravi-standalone/", "/opt//ravi-standalone" and "/opt/ravi-standalone" must name the same directory.
canonical_root() {
  local path="$1"
  while :; do case "$path" in *//*) path="${path%%//*}/${path#*//}" ;; *) break ;; esac; done
  while [ "${#path}" -gt 1 ] && [ "${path%/}" != "$path" ]; do path="${path%/}"; done
  printf '%s' "$path"
}

# The host lock, the record of upgrade attempts and where an installation may not live, as in host-lock.sh. This script
# is also run as a single copied file (root's crontab, README "Certificate renewal"), so it carries its own copy; a test
# keeps the two the same.
# --- host-lock (same as host-lock.sh) ---
RAVI_RUN_DIR=/run/ravi-standalone
RAVI_LOCK="$RAVI_RUN_DIR/lock"
RAVI_STATE_BASE=/var/lib/ravi-standalone
RAVI_UPGRADES="$RAVI_STATE_BASE/upgrade"
# open_host_lock: fd 9 is the lock file, a regular file of root's, mode 0600, in a directory of root's, mode 0700. No other
# user can open it, so none can hold it and stall a backup, a renewal or an upgrade; its mode does not depend on the umask
# or on an ACL of the host.
open_host_lock() {
  install -d -m 0700 "$RAVI_RUN_DIR" || fail "could not create $RAVI_RUN_DIR. Nothing was changed."
  check_lock_dir
  [ ! -L "$RAVI_LOCK" ] || fail "$RAVI_LOCK is a symbolic link. Nothing was changed."
  local mask
  mask="$(umask)"
  umask 077
  exec 9>>"$RAVI_LOCK"
  umask "$mask"
  chmod 0600 "$RAVI_LOCK" || fail "could not set the mode of $RAVI_LOCK. Nothing was changed."
  check_lock_file
}

# check_lock_dir / check_lock_file: by kind (-d, -f, -L) and by number (stat), not by the words of stat %F, which depend
# on the locale and say "regular empty file" for an empty one.
check_lock_dir() {
  if [ ! -d "$RAVI_RUN_DIR" ] || [ -L "$RAVI_RUN_DIR" ] || [ "$(LC_ALL=C stat -c '%u %a' "$RAVI_RUN_DIR")" != "0 700" ]; then
    fail "$RAVI_RUN_DIR is not root's own 0700 directory. Nothing was changed."
  fi
}
check_lock_file() {
  if [ ! -f "$RAVI_LOCK" ] || [ -L "$RAVI_LOCK" ] || [ "$(LC_ALL=C stat -c '%u %a' "$RAVI_LOCK")" != "0 600" ] \
    || ! [ /proc/self/fd/9 -ef "$RAVI_LOCK" ]; then
    fail "$RAVI_LOCK is not root's own 0600 regular file on fd 9. Nothing was changed."
  fi
}

# take_host_lock [inherit]: one backup, certificate renewal or upgrade at a time on this host, without waiting. An upgrade
# holds the lock for its whole run and calls backup.sh with it on fd 9 (RAVI_STANDALONE_LOCK_FD=9): only backup.sh passes
# "inherit", and then the inherited descriptor is used when it is the lock file itself, in the directory as checked, since
# reopening would contend with the upgrade's own lock. Its open attempt is the upgrade's own.
take_host_lock() {
  if [ "${1:-}" = inherit ] && [ "${RAVI_STANDALONE_LOCK_FD:-}" = 9 ] && [ -e /proc/self/fd/9 ] && [ /proc/self/fd/9 -ef "$RAVI_LOCK" ]; then
    check_lock_dir
    check_lock_file
    flock -n 9 || fail "another backup, certificate renewal or upgrade is running on this host. Nothing was changed."
    return 0
  fi
  open_host_lock
  flock -n 9 || fail "another backup, certificate renewal or upgrade is running on this host. Nothing was changed."
  refuse_open_upgrade
}

# refuse_open_upgrade: an upgrade that did not finish leaves its attempt open; nothing else runs on the installation until
# the README's steps close it.
refuse_open_upgrade() {
  local state
  for state in "$RAVI_UPGRADES"/*/state; do
    [ -f "$state" ] || continue
    case "$(cat "$state")" in done | refused | restored) ;; *) fail "the upgrade in ${state%/state} is not closed (state: $(cat "$state")); see the README, Upgrade, \"The state of an attempt\". Nothing was changed." ;; esac
  done
}

# refuse_overlap <root>: the installation may not be, contain or be inside the lock's directory nor the directory where
# upgrades are recorded; moving or restoring the root would carry them along. Compared after resolving links and `..`,
# with a slash after each path, so a sibling with a longer name is not taken for a descendant.
refuse_overlap() {
  local root other
  root="$(realpath -m -- "$1")"
  root="${root%/}/"
  for other in "$RAVI_RUN_DIR" "$RAVI_STATE_BASE"; do
    other="$(realpath -m -- "$other")"
    other="${other%/}/"
    case "$root" in "$other"*) fail "the installation $1 is or is inside $other. Nothing was changed." ;; esac
    case "$other" in "$root"*) fail "$other is inside the installation $1. Nothing was changed." ;; esac
  done
}
# --- end host-lock ---

[ "$(id -u)" -eq 0 ] || fail "run as root (sudo ./deploy/standalone/renew-tls.sh ...)"
[ "$(uname -s)" = Linux ] || fail "Linux only"
case "$ROOT" in /*) ;; *) fail "--root must be an absolute path" ;; esac
ROOT="$(canonical_root "$ROOT")"
refuse_overlap "$ROOT"
case "$WITHIN_DAYS" in '' | *[!0-9]*) fail "--within-days must be a whole number of days" ;; esac
[ "${#WITHIN_DAYS}" -le 4 ] || fail "--within-days must be at most 9999"
WITHIN_DAYS=$((10#$WITHIN_DAYS))
[ -e "$ROOT/installed.json" ] || fail "$ROOT holds no finished installation. Nothing was changed."
# An installation made before the installer wrote the record in this form may have written "/opt/ravi-standalone/".
if [ -e "$HOST_RECORD" ] && [ "$(canonical_root "$(cat "$HOST_RECORD")")" != "$ROOT" ]; then
  fail "this host's installation is $(cat "$HOST_RECORD"), not $ROOT. Nothing was changed."
fi
TLS="$ROOT/secrets/tls"
for file in ca.crt ca.key server.crt server.key openssl.cnf; do
  [ -f "$TLS/$file" ] || fail "$TLS/$file is missing. Nothing was changed."
done

# -I: as root, never import a module planted in the current directory.
ADDRESS="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["address"])' "$ROOT/installed.json")"

# One renewal at a time, and never during a backup (the same lock as backup.sh, outside the installation directory): a
# scheduled run and a manual one must not swap the certificate under each other, nor a renewal change it under a backup.
take_host_lock own

compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }
serial() { openssl x509 -noout -serial -in "$1"; }
# The serial number the proxy serves on the Console port, or nothing. Each probe is bounded: a handshake that stalls
# must not hold the lock forever.
served_serial() {
  timeout 10 openssl s_client -connect "${ADDRESS}:443" -CAfile "$TLS/ca.crt" </dev/null 2>/dev/null     | openssl x509 -noout -serial 2>/dev/null || true
}
# Wait until the proxy serves the certificate now in the file: 40 tries, each a probe of up to 10 seconds and a 3-second
# pause, so a wait gives up after about 9 minutes at most (and a rollback after a failed swap can wait as long again).
SERVED=""
wait_served() {
  local want _
  # A certificate that cannot be read, or a probe that reads nothing, is never "served": empty never equals empty.
  want="$(serial "$TLS/server.crt" 2>/dev/null || true)"
  [ -n "$want" ] || return 1
  for _ in $(seq 1 40); do
    SERVED="$(served_serial)"
    [ -n "$SERVED" ] && [ "$SERVED" = "$want" ] && return 0
    sleep 3
  done
  return 1
}
# Put server.crt.previous back and keep it until the proxy is confirmed to serve it again, so a restart that fails
# here leaves the marker for the next run instead of losing it.
restore_previous() {
  install -m 0444 "$TLS/server.crt.previous" "$TLS/server.crt.restore" || return 1
  mv "$TLS/server.crt.restore" "$TLS/server.crt" || return 1
  compose restart proxy || return 1
  wait_served || return 1
  rm -f "$TLS/server.crt.previous"
}

# A run that was killed between putting the new certificate in place and confirming the proxy serves it leaves
# server.crt.previous behind. Put the previous certificate back and restart the proxy, so the file and what the proxy
# serves agree again before deciding anything.
if [ -f "$TLS/server.crt.previous" ]; then
  log "an earlier run did not finish; putting the previous certificate back"
  restore_previous || fail "the previous certificate could not be put back and served (the proxy served '${SERVED:-nothing}'); $TLS/server.crt.previous is kept, run this command again."
fi

if [ "$FORCE" -eq 0 ] && openssl x509 -checkend "$((WITHIN_DAYS * 86400))" -noout -in "$TLS/server.crt" >/dev/null; then
  log "the server certificate is valid for more than $WITHIN_DAYS days ($(openssl x509 -enddate -noout -in "$TLS/server.crt")); nothing to do"
  exit 0
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

log "signing a new server certificate for ${DAYS} days"
# Same key, same names and extensions (openssl.cnf is the one the installer wrote), same CA.
openssl req -new -key "$TLS/server.key" -out "$WORK/server.csr" -subj "/O=Ravi Standalone"
openssl x509 -req -in "$WORK/server.csr" -CA "$TLS/ca.crt" -CAkey "$TLS/ca.key" -CAserial "$WORK/ca.srl" -CAcreateserial \
  -out "$WORK/server.crt" -days "$DAYS" -sha256 -extfile "$TLS/openssl.cnf" -extensions leaf 2>/dev/null

# The new certificate must chain to the CA, carry the same names and the same key, before it replaces the current one.
openssl verify -CAfile "$TLS/ca.crt" "$WORK/server.crt" >/dev/null || fail "the new certificate does not verify against the CA. Nothing was changed."
san() { openssl x509 -in "$1" -noout -ext subjectAltName 2>/dev/null | tail -n +2 | tr -d ' '; }
[ "$(san "$WORK/server.crt")" = "$(san "$TLS/server.crt")" ] || fail "the new certificate has other names than the current one. Nothing was changed."
pub() { openssl x509 -in "$1" -noout -pubkey | openssl pkey -pubin -outform der | sha256sum | cut -d' ' -f1; }
[ "$(pub "$WORK/server.crt")" = "$(pub "$TLS/server.crt")" ] || fail "the new certificate has another key. Nothing was changed."

# From here until the proxy is confirmed to serve the new certificate, any exit (a failed step, Ctrl-C, SIGTERM) puts the
# previous certificate back and restarts the proxy. A kill that no trap sees is handled by the next run (see above).
SWAPPED=0
put_back() {
  if [ "$SWAPPED" -eq 1 ] && [ -f "$TLS/server.crt.previous" ]; then
    SWAPPED=0
    if restore_previous; then
      log "the previous certificate is back in place and served"
    else
      printf 'renew-tls.sh: the previous certificate could not be put back and served; %s is kept, run this command again.\n' "$TLS/server.crt.previous" >&2
    fi
  fi
  SWAPPED=0
}
trap 'put_back; rm -rf "$WORK"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The backup is published only once complete: a copy that fails must not leave a partial server.crt.previous that the
# next run would put back.
cp -p "$TLS/server.crt" "$TLS/server.crt.previous.tmp"
mv "$TLS/server.crt.previous.tmp" "$TLS/server.crt.previous"
install -m 0444 "$WORK/server.crt" "$TLS/server.crt.next"
SWAPPED=1
mv "$TLS/server.crt.next" "$TLS/server.crt"

log "restarting the proxy"
compose restart proxy || fail "the proxy did not restart with the new certificate; putting the previous one back."

# What a client sees: the proxy serves, on the Console port, the certificate now in the file (same serial number).
wait_served || fail "the proxy does not serve the new certificate (it served '${SERVED:-nothing}'); putting the previous one back."
SWAPPED=0
rm -f "$TLS/server.crt.previous"
log "renewed: $(openssl x509 -noout -enddate -in "$TLS/server.crt")"
