#!/usr/bin/env bash
# Back up a standalone installation into one archive:
#
#   sudo ./deploy/standalone/backup.sh --out /root/ravi-standalone-backup.tar.gz [--root /opt/ravi-standalone]
#
# The services stop while the archive is written, so the databases on disk are consistent, and start again after it, also
# when writing fails. The archive holds the installation files, config/, secrets/ and data/ (Postgres with the console,
# workflow and keycloak databases, Keycloak, and with Pages the store and the Pages runtime state). It holds secrets: it is
# written with mode 0600 and must be kept like secrets/. It does not hold logs/ nor the Ravi daemon state of the invoking
# user (~/.ravi). restore.sh puts it back.
set -euo pipefail

ROOT=/opt/ravi-standalone
OUT=""
PROJECT=ravi-standalone
HOST_RECORD=/etc/ravi-standalone-root
FORMAT=1

usage() {
  cat <<'EOF'
Usage: sudo ./deploy/standalone/backup.sh --out <file.tar.gz> [--root <dir>]

  --out <file>   Archive to write. Must not exist; its directory must exist. Written with mode 0600.
  --root <dir>   Installation directory (default: /opt/ravi-standalone)

The services of the installation stop while the archive is written and start again after it.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:?--out needs a value}"; shift 2 ;;
    --root) ROOT="${2:?--root needs a value}"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) printf 'backup.sh: unknown argument: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

log() { printf '==> %s\n' "$*"; }
fail() { printf 'backup.sh: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "run as root (sudo ./deploy/standalone/backup.sh ...)"
[ "$(uname -s)" = Linux ] || fail "Linux only"
[ -n "$OUT" ] || { usage >&2; exit 2; }
case "$ROOT" in /*) ;; *) fail "--root must be an absolute path" ;; esac
# One spelling of the root, so a trailing slash cannot make two names for the same directory.
while [ "${#ROOT}" -gt 1 ] && [ "${ROOT%/}" != "$ROOT" ]; do ROOT="${ROOT%/}"; done
case "$OUT" in /*) ;; *) OUT="$PWD/$OUT" ;; esac
[ -e "$ROOT/installed.json" ] || fail "$ROOT holds no finished installation (no installed.json). Nothing was changed."
if [ -e "$HOST_RECORD" ] && [ "$(cat "$HOST_RECORD")" != "$ROOT" ]; then
  fail "this host's installation is $(cat "$HOST_RECORD"), not $ROOT. Nothing was changed."
fi
[ ! -e "$OUT" ] || fail "$OUT already exists. Nothing was changed."
OUT_DIR="$(dirname "$OUT")"
[ -d "$OUT_DIR" ] || fail "the directory of --out ($OUT_DIR) does not exist. Nothing was changed."
# Compared after resolving links and `..`: the archive holds every secret and must not land inside the installation.
REAL_ROOT="$(realpath -e "$ROOT")"
REAL_OUT_DIR="$(realpath -e "$OUT_DIR")"
case "$REAL_OUT_DIR/" in "$REAL_ROOT"/*) fail "--out must be outside $ROOT. Nothing was changed." ;; esac
for item in installation.json installed.json compose.json config secrets data; do
  [ -e "$ROOT/$item" ] || fail "$ROOT/$item is missing. Nothing was changed."
done

compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }

WORK="$(mktemp -d)"
TMP_OUT="$(mktemp "$OUT_DIR/.ravi-standalone-backup.XXXXXX")"
STOPPED=0
cleanup() {
  local status=$?
  set +e
  # Bring the services back first: a cleanup step that fails (a read-only disk, say) must not stop that.
  if [ "$STOPPED" -eq 1 ]; then
    log "starting the services again"
    compose up -d --wait --wait-timeout 420 || printf 'backup.sh: the services did not come back; run: docker compose -p %s -f %s/compose.json up -d\n' "$PROJECT" "$ROOT" >&2
  fi
  rm -rf "$WORK"
  rm -f "$TMP_OUT"
  exit "$status"
}
trap cleanup EXIT

python3 - "$ROOT/installed.json" "$WORK/backup.json" "$FORMAT" "$ROOT" <<'PY'
import datetime, json, sys
installed = json.load(open(sys.argv[1]))
manifest = {
    "format": int(sys.argv[3]),
    "root": sys.argv[4],
    "createdAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "address": installed.get("address"),
    "project": installed.get("project"),
    "sourceRevision": installed.get("sourceRevision"),
    "consoleImage": installed.get("consoleImage"),
    "pagesDomain": (installed.get("pages") or {}).get("domain"),
    "contents": ["installation.json", "installed.json", "compose.json", "config", "secrets", "data"],
}
json.dump(manifest, open(sys.argv[2], "w"), indent=2)
PY

log "stopping the services"
STOPPED=1
compose stop

log "writing $OUT"
chmod 600 "$TMP_OUT"
tar --numeric-owner -czpf "$TMP_OUT" -C "$WORK" backup.json \
  -C "$ROOT" installation.json installed.json compose.json config secrets data
mv "$TMP_OUT" "$OUT"

log "starting the services again"
compose up -d --wait --wait-timeout 420
STOPPED=0

SUM="$(sha256sum "$OUT" | cut -d' ' -f1)"
printf '\nBackup: %s\nSHA-256: %s\nIt holds secrets: keep it like %s/secrets.\n' "$OUT" "$SUM" "$ROOT"
