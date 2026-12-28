#!/usr/bin/env bash
# Back up a standalone installation into one archive:
#
#   sudo ./deploy/standalone/backup.sh --out /root/ravi-standalone-backup.tar.gz [--root /opt/ravi-standalone]
#
# Before anything stops it checks that the installation holds what its profile needs (the files, config/, secrets/ with the
# Console's authority signing key, the Postgres and Keycloak data, and with Pages the store and the Pages runtime state).
# The services stop while the archive is written, so the databases on disk are consistent, and start again after it, also
# when writing fails. The archive holds those files and backup.json: the root, the address, for every service its image
# reference, the local id of that image and of the image its container ran, and the SHA-256 of every file. Before it says
# the backup is done it reads the archive back and checks every entry against backup.json. It holds secrets: it is written
# with mode 0600 and must be kept like secrets/. It does not hold logs/ nor the Ravi daemon state of the invoking user
# (~/.ravi). Restoring it is not a command yet: see README, Backup.
set -euo pipefail

ROOT=/opt/ravi-standalone
OUT=""
PROJECT=ravi-standalone
HOST_RECORD=/etc/ravi-standalone-root
FORMAT=2
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONTENTS=(installation.json installed.json compose.json config secrets data)

usage() {
  cat <<'EOF'
Usage: sudo ./deploy/standalone/backup.sh --out <file.tar.gz> [--root <dir>]

  --out <file>   Archive to write. Must not exist; its directory must exist, be owned by root and be writable by
                 root only. Written with mode 0600, and its SHA-256 next to it in <file>.sha256.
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
# canonical_root <path>: one slash between the parts and none at the end ("/" stays "/"). The host record is compared
# as text, so "/opt/ravi-standalone/", "/opt//ravi-standalone" and "/opt/ravi-standalone" must name the same directory.
canonical_root() {
  local path="$1"
  while :; do case "$path" in *//*) path="${path%%//*}/${path#*//}" ;; *) break ;; esac; done
  while [ "${#path}" -gt 1 ] && [ "${path%/}" != "$path" ]; do path="${path%/}"; done
  printf '%s' "$path"
}

[ "$(id -u)" -eq 0 ] || fail "run as root (sudo ./deploy/standalone/backup.sh ...)"
[ "$(uname -s)" = Linux ] || fail "Linux only"
[ -n "$OUT" ] || { usage >&2; exit 2; }
case "$ROOT" in /*) ;; *) fail "--root must be an absolute path" ;; esac
ROOT="$(canonical_root "$ROOT")"
case "$OUT" in /*) ;; *) OUT="$PWD/$OUT" ;; esac
[ -e "$ROOT/installed.json" ] || fail "$ROOT holds no finished installation (no installed.json). Nothing was changed."
if [ -e "$HOST_RECORD" ] && [ "$(canonical_root "$(cat "$HOST_RECORD")")" != "$ROOT" ]; then
  fail "this host's installation is $(cat "$HOST_RECORD"), not $ROOT. Nothing was changed."
fi
# -L too: a dangling link is not an existing file to -e, and root would write through it.
if [ -e "$OUT" ] || [ -L "$OUT" ]; then fail "$OUT already exists. Nothing was changed."; fi
if [ -e "$OUT.sha256" ] || [ -L "$OUT.sha256" ]; then fail "$OUT.sha256 already exists. Nothing was changed."; fi
OUT_DIR="$(dirname "$OUT")"
[ -d "$OUT_DIR" ] || fail "the directory of --out ($OUT_DIR) does not exist. Nothing was changed."
# Compared after resolving links and `..`: the archive holds every secret and must not land inside the installation.
REAL_ROOT="$(realpath -e "$ROOT")"
REAL_OUT_DIR="$(realpath -e "$OUT_DIR")"
case "$REAL_OUT_DIR/" in "$REAL_ROOT"/*) fail "--out must be outside $ROOT. Nothing was changed." ;; esac
# Only root may change names in that directory: root writes the archive and its .sha256 there, and no other user may swap
# a name for a link while it does.
OUT_DIR_MODE="$(stat -c '%u %a' "$REAL_OUT_DIR")"
case "$OUT_DIR_MODE" in
  "0 "*) [ $((8#${OUT_DIR_MODE#0 } & 8#022)) -eq 0 ] || fail "$OUT_DIR can be written by users other than root; use a directory only root can write. Nothing was changed." ;;
  *) fail "$OUT_DIR is not owned by root; use a directory only root can write. Nothing was changed." ;;
esac
# What the installation's profile needs, checked before anything stops: a backup without one of these would not bring the
# installation back.
for item in "${CONTENTS[@]}"; do
  [ -e "$ROOT/$item" ] || fail "$ROOT/$item is missing. Nothing was changed."
done
PAGES_DOMAIN="$(python3 -I -c 'import json,sys; print((json.load(open(sys.argv[1])).get("pages") or {}).get("domain") or "")' "$ROOT/installed.json")" \
  || fail "$ROOT/installed.json cannot be read. Nothing was changed."
REQUIRED=(secrets/console.env secrets/postgres.env secrets/keycloak.env secrets/tls/ca.crt data/postgres/PG_VERSION data/keycloak)
[ -z "$PAGES_DOMAIN" ] || REQUIRED+=(data/pages/runtime.sqlite data/s3 secrets/pages.env secrets/s3.env)
for item in "${REQUIRED[@]}"; do
  [ -e "$ROOT/$item" ] || fail "$ROOT/$item is missing; this installation needs it. Nothing was changed."
done
grep -Eq '^RAVI_AUTHORITY_SIGNING_KEY=.+' "$ROOT/secrets/console.env" \
  || fail "$ROOT/secrets/console.env holds no RAVI_AUTHORITY_SIGNING_KEY; this installation needs it. Nothing was changed."

# take_host_lock: the lock lives in a directory only root can open, so no other user can hold it and stall a backup or a
# renewal. Exclusive and without waiting: a second operation is refused before it changes anything.
take_host_lock() {
  install -d -m 0700 /run/ravi-standalone || fail "could not create /run/ravi-standalone. Nothing was changed."
  [ "$(stat -c '%u %a' /run/ravi-standalone)" = "0 700" ] || fail "/run/ravi-standalone is not root's own 0700 directory. Nothing was changed."
  exec 9>/run/ravi-standalone/lock
  flock -n 9 || fail "another backup or certificate renewal is running on this host. Nothing was changed."
}
# One backup or certificate renewal at a time on this host, outside the installation directory.
take_host_lock

compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }

# For every service of compose.json: its image reference, the local id of that image, and the id of the image its container
# ran (empty when no container exists), read while the services still run.
SERVICES="$(python3 -I -c 'import json,sys; [print(n + "\t" + s["image"]) for n, s in sorted(json.load(open(sys.argv[1]))["services"].items())]' "$ROOT/compose.json")" \
  || fail "$ROOT/compose.json cannot be read. Nothing was changed."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
: >"$WORK/services"
while IFS=$'\t' read -r service image; do
  [ -n "$service" ] || continue
  id="$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null)" || fail "the image $image of $service is not on this host. Nothing was changed."
  container="$(compose ps -aq "$service")" || fail "Docker did not list the container of $service. Nothing was changed."
  ran=""
  if [ -n "$container" ]; then
    ran="$(docker inspect --format '{{.Image}}' "$container")" || fail "Docker did not describe the container of $service. Nothing was changed."
  fi
  printf '%s\t%s\t%s\t%s\n' "$service" "$image" "$id" "$ran" >>"$WORK/services"
done <<<"$SERVICES"

TMP_OUT="$(mktemp "$OUT_DIR/.ravi-standalone-backup.XXXXXX")"
TMP_SUM="$(mktemp "$OUT_DIR/.ravi-standalone-backup-sum.XXXXXX")"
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
  rm -f "$TMP_OUT" "$TMP_SUM"
  exit "$status"
}
trap cleanup EXIT

log "stopping the services"
STOPPED=1
compose stop

# Read with the services stopped, so the hashes are those of the files the archive holds.
log "hashing the files of $ROOT"
python3 -I - "$ROOT" "$WORK/backup.json" "$FORMAT" "$WORK/services" "${CONTENTS[@]}" <<'PY'
import datetime, hashlib, json, os, stat, sys
root, out, fmt, services_file, contents = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5:]
installed = json.load(open(os.path.join(root, "installed.json")))
services = {}
for line in open(services_file):
    if not line.strip():
        continue
    name, image, image_id, ran = line.rstrip("\n").split("\t")
    services[name] = {"image": image, "imageId": image_id, "containerImageId": ran or None}
files, links = {}, {}
def add(rel):
    path = os.path.join(root, rel)
    info = os.lstat(path)
    if stat.S_ISLNK(info.st_mode):
        links[rel] = os.readlink(path)
    elif stat.S_ISREG(info.st_mode):
        digest = hashlib.sha256()
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
        files[rel] = digest.hexdigest()
    elif stat.S_ISDIR(info.st_mode):
        for name in sorted(os.listdir(path)):
            add(os.path.join(rel, name))
    else:
        sys.exit(f"backup.sh: {path} is neither a file, a directory nor a link; the archive would not hold it")
for item in contents:
    add(item)
manifest = {
    "format": fmt,
    "root": root,
    "createdAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "address": installed.get("address"),
    "project": installed.get("project"),
    "sourceRevision": installed.get("sourceRevision"),
    "consoleImage": installed.get("consoleImage"),
    "pagesDomain": (installed.get("pages") or {}).get("domain"),
    "pagesImage": (installed.get("pages") or {}).get("image"),
    "services": services,
    "contents": contents,
    "files": files,
    "links": links,
}
json.dump(manifest, open(out, "w"), indent=2)
PY

log "writing $OUT"
chmod 600 "$TMP_OUT"
# --hard-dereference: a hard-linked file is archived under each of its names as a regular file.
tar --numeric-owner --hard-dereference -czpf "$TMP_OUT" -C "$WORK" backup.json -C "$ROOT" "${CONTENTS[@]}"

log "starting the services again"
compose up -d --wait --wait-timeout 420
STOPPED=0

# The archive read back before it gets its name: only files, directories and links, every name in the layout, every file
# with the SHA-256 backup.json records and no other, the same links, and the same backup.json.
log "checking the archive against backup.json"
python3 -I "$HERE/verify-backup.py" "$TMP_OUT" "$WORK/backup.json" || fail "the archive does not match what was backed up; nothing was kept at $OUT."
SUM="$(sha256sum "$TMP_OUT" | cut -d' ' -f1)"
# Never through a name another user planted meanwhile: both files are renamed into place only if the name is still free.
printf '%s  %s\n' "$SUM" "$(basename "$OUT")" >"$TMP_SUM"
mv -T -n "$TMP_OUT" "$OUT" || true
if [ -e "$TMP_OUT" ] || [ ! -f "$OUT" ] || [ -L "$OUT" ]; then fail "$OUT appeared while the backup ran; the archive was not kept."; fi
TMP_OUT=""
mv -T -n "$TMP_SUM" "$OUT.sha256" || true
if [ -e "$TMP_SUM" ] || [ -L "$OUT.sha256" ]; then fail "$OUT.sha256 appeared while the backup ran; the archive is $OUT, its SHA-256 $SUM."; fi
TMP_SUM=""

printf '\nBackup: %s\nSHA-256: %s (also in %s.sha256)\nIt holds secrets: keep it like %s/secrets.\n' "$OUT" "$SUM" "$OUT" "$ROOT"
