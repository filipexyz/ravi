#!/usr/bin/env bash
# Put back an archive written by backup.sh:
#
#   sudo ./deploy/standalone/restore.sh --from /root/ravi-standalone-backup.tar.gz [--root /opt/ravi-standalone]
#
# It restores onto a host that already has an installation at the same address, from the same image: the host of the backup,
# or a new host where install.sh ran first with the same --address and image. The address must match, because OIDC compares
# the issuer byte for byte. The current installation is never deleted: it is moved aside to <root>.pre-restore-<time>, and
# if the restored services do not come up it is moved back. The private CA of the archive becomes the one the host trusts.
# The Ravi daemon state of the invoking user (~/.ravi) is not in the archive and is not touched.
set -euo pipefail

ROOT=/opt/ravi-standalone
FROM=""
PROJECT=ravi-standalone
HOST_RECORD=/etc/ravi-standalone-root
CA_SYSTEM_PATH=/usr/local/share/ca-certificates/ravi-standalone.crt
FORMAT=1

usage() {
  cat <<'EOF'
Usage: sudo ./deploy/standalone/restore.sh --from <file.tar.gz> [--root <dir>]

  --from <file>  Archive written by backup.sh.
  --root <dir>   Installation directory (default: /opt/ravi-standalone). It must hold a finished installation at the
                 same address as the archive; run install.sh first on a new host.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM="${2:?--from needs a value}"; shift 2 ;;
    --root) ROOT="${2:?--root needs a value}"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) printf 'restore.sh: unknown argument: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

log() { printf '==> %s\n' "$*"; }
fail() { printf 'restore.sh: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "run as root (sudo ./deploy/standalone/restore.sh ...)"
[ "$(uname -s)" = Linux ] || fail "Linux only"
[ -n "$FROM" ] || { usage >&2; exit 2; }
case "$ROOT" in /*) ;; *) fail "--root must be an absolute path" ;; esac
while [ "${#ROOT}" -gt 1 ] && [ "${ROOT%/}" != "$ROOT" ]; do ROOT="${ROOT%/}"; done
[ -f "$FROM" ] || fail "$FROM is not a file. Nothing was changed."
[ -e "$ROOT/installed.json" ] || fail "$ROOT holds no finished installation. On a new host, run install.sh with the same --address and image first. Nothing was changed."
if [ -e "$HOST_RECORD" ] && [ "$(cat "$HOST_RECORD")" != "$ROOT" ]; then
  fail "this host's installation is $(cat "$HOST_RECORD"), not $ROOT. Nothing was changed."
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# The archive's own description, and every name in it, before anything changes.
tar -xzf "$FROM" -C "$WORK" backup.json installation.json 2>/dev/null \
  || fail "$FROM is not an archive written by backup.sh (no backup.json or installation.json). Nothing was changed."
tar -tzf "$FROM" >"$WORK/names" || fail "$FROM cannot be read. Nothing was changed."
# Written to a file, not piped into grep -q: with pipefail an early exit of grep -q could hide a match.
grep -Ev '^(\./)?(backup\.json|installation\.json|installed\.json|compose\.json|(config|secrets|data)(/.*)?)$' "$WORK/names" >"$WORK/outside" || true
if [ -s "$WORK/outside" ]; then
  fail "$FROM holds names outside the installation layout. Nothing was changed."
fi
if grep -Eq '(^|/)\.\.(/|$)' "$WORK/names"; then
  fail "$FROM holds a '..' path. Nothing was changed."
fi

python3 - "$WORK/backup.json" "$WORK/installation.json" "$ROOT/installed.json" "$FORMAT" "$ROOT" <<'PY' || fail "Nothing was changed."
import json, sys
backup, archived, current, fmt = json.load(open(sys.argv[1])), json.load(open(sys.argv[2])), json.load(open(sys.argv[3])), int(sys.argv[4])
if backup.get("format") != fmt:
    sys.exit(f"the archive has format {backup.get('format')!r}; this restore.sh reads format {fmt}")
# compose.json in the archive mounts the directories of the root it was made from, by absolute path.
if backup.get("root") != sys.argv[5]:
    sys.exit(f"the archive was made from root {backup.get('root')!r}, this installation is at {sys.argv[5]!r}; restore into the same --root")
if archived.get("address") != current.get("address"):
    sys.exit(f"the archive is for address {archived.get('address')!r}, this installation is at {current.get('address')!r}; install at the archive's address first")
if archived.get("consoleImage") != current.get("consoleImage"):
    sys.exit(f"the archive was made with image {archived.get('consoleImage')!r}, this installation runs {current.get('consoleImage')!r}; install with the archive's image first")
archived_pages = (archived.get("pages") or {}).get("domain")
current_pages = (current.get("pages") or {}).get("domain")
if archived_pages != current_pages:
    sys.exit(f"the archive has Pages domain {archived_pages!r}, this installation has {current_pages!r}")
PY

ADDRESS="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["address"])' "$WORK/installation.json")"
PAGES_DOMAIN="$(python3 -c 'import json,sys; print((json.load(open(sys.argv[1])).get("pages") or {}).get("domain", ""))' "$WORK/installation.json")"

compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }

wait_for_http() {
  local url="$1" ok_codes="$2" code="" i
  for ((i = 0; i < 80; i++)); do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$ROOT/secrets/tls/ca.crt" -m 5 "$url" 2>/dev/null || true)"
    case " $ok_codes " in *" $code "*) return 0 ;; esac
    sleep 3
  done
  echo "$url answered '$code', expected one of: $ok_codes" >&2
  return 1
}

verify() {
  wait_for_http "https://${ADDRESS}/login" "200 302 303 307 308" || return 1
  wait_for_http "https://${ADDRESS}:8443/realms/ravi/.well-known/openid-configuration" "200" || return 1
  if [ -n "$PAGES_DOMAIN" ]; then wait_for_http "https://${ADDRESS}:9443/pages/" "403" || return 1; fi
}

trust_ca() {
  cp "$ROOT/secrets/tls/ca.crt" "$CA_SYSTEM_PATH" || return 1
  chmod 644 "$CA_SYSTEM_PATH" || return 1
  if command -v update-ca-certificates >/dev/null 2>&1; then update-ca-certificates >/dev/null || return 1; fi
}

ASIDE="${ROOT}.pre-restore-$(date -u +%Y%m%dT%H%M%SZ)"
[ ! -e "$ASIDE" ] || fail "$ASIDE already exists. Nothing was changed."

log "stopping the services"
compose down --remove-orphans || true

log "moving the current installation aside to $ASIDE"
mv "$ROOT" "$ASIDE" || fail "could not move $ROOT aside; the services are stopped: start them with docker compose -p $PROJECT -f $ROOT/compose.json up -d"

put_back() {
  printf 'restore.sh: %s\n' "$1" >&2
  log "putting the previous installation back"
  docker compose -p "$PROJECT" -f "$ROOT/compose.json" down --remove-orphans >/dev/null 2>&1 || true
  rm -rf "${ROOT}.failed-restore"
  mv "$ROOT" "${ROOT}.failed-restore" || true
  mv "$ASIDE" "$ROOT"
  cp "$ROOT/secrets/tls/ca.crt" "$CA_SYSTEM_PATH" 2>/dev/null || true
  if command -v update-ca-certificates >/dev/null 2>&1; then update-ca-certificates >/dev/null 2>&1 || true; fi
  if compose up -d --wait --wait-timeout 420; then
    fail "the restore failed and the previous installation is running again. The restored files are in ${ROOT}.failed-restore."
  fi
  fail "the restore failed and the previous installation did not come back either. It is in $ROOT; the restored files are in ${ROOT}.failed-restore."
}

log "extracting $FROM"
mkdir -m 0755 "$ROOT" || put_back "could not create $ROOT"
tar --numeric-owner --same-owner -xzpf "$FROM" -C "$ROOT" --exclude=backup.json || put_back "the archive could not be extracted"
cp "$WORK/backup.json" "$ROOT/restored-from.json" || put_back "could not write $ROOT/restored-from.json"

log "starting the restored services"
compose up -d --wait --wait-timeout 420 || put_back "the restored services did not start"
verify || put_back "the restored installation does not answer"
trust_ca || put_back "the restored CA could not be trusted"

printf '\nRestored %s from %s.\nThe installation before the restore is in %s; remove it when you no longer need it.\n' "$ROOT" "$FROM" "$ASIDE"
