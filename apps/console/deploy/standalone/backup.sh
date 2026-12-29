#!/usr/bin/env bash
# Back up a standalone installation into one archive:
#
#   sudo ./deploy/standalone/backup.sh --out /root/ravi-standalone-backup.tar.gz [--root /opt/ravi-standalone]
#
# Before anything stops it checks that the installation holds what its profile needs (the files, config/, secrets/ with the
# Console's authority signing key, the Postgres and Keycloak data, and with Pages the store and the Pages runtime state),
# each one the installation's own file or directory and not a symbolic link. The services that run stop while the archive
# is written, so the databases on disk are consistent, and only those start again after it, also when writing fails. The
# archive holds those files and backup.json: the root, the address, for every service its image reference, the local id
# of that image and of the image its container ran, and the SHA-256 of every file. Before it says the backup is done it
# reads the archive back and checks every entry against backup.json. It holds secrets: it is written with mode 0600 and
# must be kept like secrets/. It does not hold logs/ nor the Ravi daemon state of the invoking user (~/.ravi). Restoring
# it is not a command yet: see README, Backup.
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

Run it from the bundle: it reads the archive back with verify-backup.py, next to it.
The services that run stop while the archive is written, and only those start again after it.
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
# Everything the backup needs to finish, found before anything stops.
for tool in python3 docker tar sha256sum flock; do
  command -v "$tool" >/dev/null || fail "$tool is not installed. Nothing was changed."
done
[ -f "$HERE/verify-backup.py" ] || fail "$HERE/verify-backup.py, which reads the archive back, is missing; run backup.sh from the bundle. Nothing was changed."
[ -e "$ROOT/installed.json" ] || fail "$ROOT holds no finished installation (no installed.json). Nothing was changed."
if [ -e "$HOST_RECORD" ] && [ "$(canonical_root "$(cat "$HOST_RECORD")")" != "$ROOT" ]; then
  fail "this host's installation is $(cat "$HOST_RECORD"), not $ROOT. Nothing was changed."
fi
OUT_DIR="$(dirname "$OUT")"
OUT_NAME="$(basename "$OUT")"
[ -d "$OUT_DIR" ] || fail "the directory of --out ($OUT_DIR) does not exist. Nothing was changed."
REAL_ROOT="$(realpath -e "$ROOT")"
# From here on root works inside that directory, by names relative to it: the working directory holds the directory
# itself, so renaming a directory above it (one another user owns, say) cannot move where the archive is written.
cd -P -- "$OUT_DIR" || fail "cannot enter $OUT_DIR. Nothing was changed."
REAL_OUT_DIR="$(pwd -P)"
# Compared after resolving links and `..`: the archive holds every secret and must not land inside the installation.
case "$REAL_OUT_DIR/" in "$REAL_ROOT"/*) fail "--out must be outside $ROOT. Nothing was changed." ;; esac
# Only root may change names in that directory: root writes the archive and its .sha256 there, and no other user may swap
# a name for a link while it does.
OUT_DIR_MODE="$(stat -c '%u %a' .)"
case "$OUT_DIR_MODE" in
  "0 "*) [ $((8#${OUT_DIR_MODE#0 } & 8#022)) -eq 0 ] || fail "$OUT_DIR can be written by users other than root; use a directory only root can write. Nothing was changed." ;;
  *) fail "$OUT_DIR is not owned by root; use a directory only root can write. Nothing was changed." ;;
esac
# -L too: a dangling link is not an existing file to -e, and root would write through it.
if [ -e "./$OUT_NAME" ] || [ -L "./$OUT_NAME" ]; then fail "$OUT already exists. Nothing was changed."; fi
if [ -e "./$OUT_NAME.sha256" ] || [ -L "./$OUT_NAME.sha256" ]; then fail "$OUT.sha256 already exists. Nothing was changed."; fi

# input <relative path> <file|directory> [needed]: the installation's own file or directory, checked before anything
# stops. No part of the path is a symbolic link, so it resolves inside the root and the archive holds its bytes, not a
# link to something else.
input() {
  local rel="$1" kind="$2" needed="${3:-}" part="" seg path
  path="$ROOT/$rel"
  if [ ! -e "$path" ] && [ ! -L "$path" ]; then
    if [ -n "$needed" ]; then fail "$path is missing; this installation needs it. Nothing was changed."; fi
    fail "$path is missing. Nothing was changed."
  fi
  local -a segs
  IFS=/ read -ra segs <<<"$rel"
  for seg in "${segs[@]}"; do
    part="${part:+$part/}$seg"
    [ ! -L "$ROOT/$part" ] || fail "$ROOT/$part is a symbolic link; the backup takes only the installation's own files. Nothing was changed."
  done
  case "$(realpath -e "$path")/" in "$REAL_ROOT"/*) ;; *) fail "$path resolves outside $ROOT. Nothing was changed." ;; esac
  case "$kind" in
    file) [ -f "$path" ] || fail "$path is not a regular file. Nothing was changed." ;;
    directory) [ -d "$path" ] || fail "$path is not a directory. Nothing was changed." ;;
  esac
}
for item in installation.json installed.json compose.json; do input "$item" file; done
for item in config secrets data; do input "$item" directory; done
PAGES_DOMAIN="$(python3 -I -c 'import json,sys; print((json.load(open(sys.argv[1])).get("pages") or {}).get("domain") or "")' "$ROOT/installed.json")" \
  || fail "$ROOT/installed.json cannot be read. Nothing was changed."
# What the installation's profile needs: a backup without one of these would not bring the installation back.
REQUIRED=(secrets/console.env:file secrets/postgres.env:file secrets/keycloak.env:file secrets/tls/ca.crt:file
  data/postgres/PG_VERSION:file data/keycloak:directory)
[ -z "$PAGES_DOMAIN" ] || REQUIRED+=(data/pages/runtime.sqlite:file data/s3:directory secrets/pages.env:file secrets/s3.env:file)
for item in "${REQUIRED[@]}"; do input "${item%:*}" "${item##*:}" needed; done
# config/ and secrets/ hold only the installation's own files: a link there would be archived as a link, not as what it names.
LINK="$(find "$ROOT/config" "$ROOT/secrets" -type l -print -quit)" || fail "cannot read $ROOT/config and $ROOT/secrets. Nothing was changed."
[ -z "$LINK" ] || fail "$LINK is a symbolic link; the backup takes only the installation's own files. Nothing was changed."
grep -Eq '^RAVI_AUTHORITY_SIGNING_KEY=.+' "$ROOT/secrets/console.env" \
  || fail "$ROOT/secrets/console.env holds no RAVI_AUTHORITY_SIGNING_KEY; this installation needs it. Nothing was changed."

# take_host_lock: the lock lives in a directory only root can open, so no other user can hold it and stall a backup or a
# renewal. Exclusive and without waiting: a second operation is refused before it changes anything.
take_host_lock() {
  install -d -m 0700 /run/ravi-standalone || fail "could not create /run/ravi-standalone. Nothing was changed."
  [ "$(stat -c '%u %a' /run/ravi-standalone)" = "0 700" ] || fail "/run/ravi-standalone is not root's own 0700 directory. Nothing was changed."
  # upgrade.sh holds this lock for its whole run and calls this script with it on fd 9. Reopening the file would contend
  # with that lock and fail, so the inherited descriptor is used, after checking that it is the lock file itself (the
  # same device and inode). Any other caller opens the lock and is refused while an upgrade is not closed.
  if [ "${RAVI_STANDALONE_LOCK_FD:-}" = 9 ] && [ -e /proc/self/fd/9 ] && [ /proc/self/fd/9 -ef /run/ravi-standalone/lock ]; then
    flock -n 9 || fail "another backup, certificate renewal or upgrade is running on this host. Nothing was changed."
    return 0
  fi
  exec 9>/run/ravi-standalone/lock
  flock -n 9 || fail "another backup, certificate renewal or upgrade is running on this host. Nothing was changed."
  refuse_open_upgrade
}
# refuse_open_upgrade: an upgrade that stopped half way leaves its attempt open, the installation stopped and its backup
# kept; nothing else runs on the installation until the README's steps close it.
refuse_open_upgrade() {
  local state
  for state in /var/lib/ravi-standalone/upgrade/*/state; do
    [ -f "$state" ] || continue
    case "$(cat "$state")" in done | refused | restored) ;; *) fail "the upgrade in ${state%/state} is not closed (state: $(cat "$state")); see the README, Upgrade. Nothing was changed." ;; esac
  done
}
# One backup or certificate renewal at a time on this host, outside the installation directory.
take_host_lock

compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }

WORK="$(mktemp -d)"
TMP_OUT=""
TMP_SUM=""
STOPPED=0
RUNNING=()
# resume_services: start again only the services that ran when the backup began, never one that was stopped or one they
# depend on, and check that exactly those run.
resume_services() {
  [ "${#RUNNING[@]}" -gt 0 ] || return 0
  log "starting the services again: ${RUNNING[*]}"
  compose up -d --wait --wait-timeout 420 --no-deps --no-recreate "${RUNNING[@]}" || return 1
  local now
  now="$(compose ps --services --status running | sort)" || return 1
  [ "$now" = "$(printf '%s\n' "${RUNNING[@]}" | sort)" ] || { printf 'backup.sh: running now: %s\n' "$(tr '\n' ' ' <<<"$now")" >&2; return 1; }
}
cleanup() {
  local status=$?
  set +e
  # Bring the services back first: a cleanup step that fails (a read-only disk, say) must not stop that.
  if [ "$STOPPED" -eq 1 ]; then
    resume_services || printf 'backup.sh: the services did not all come back; run: docker compose -p %s -f %s/compose.json up -d --no-deps %s\n' "$PROJECT" "$ROOT" "${RUNNING[*]}" >&2
  fi
  rm -rf "$WORK"
  [ -z "$TMP_OUT" ] || rm -f "$TMP_OUT"
  [ -z "$TMP_SUM" ] || rm -f "$TMP_SUM"
  exit "$status"
}
trap cleanup EXIT

# For every service of compose.json: its image reference, the local id of that image, and the id of the image its container
# ran (empty when no container exists), read while the services still run.
SERVICES="$(python3 -I -c 'import json,sys; [print(n + "\t" + s["image"]) for n, s in sorted(json.load(open(sys.argv[1]))["services"].items())]' "$ROOT/compose.json")" \
  || fail "$ROOT/compose.json cannot be read. Nothing was changed."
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
# The services that run now are the ones that start again after the archive; one that was stopped stays stopped.
NOW_RUNNING="$(compose ps --services --status running)" || fail "Docker did not list the running services. Nothing was changed."
[ -z "$NOW_RUNNING" ] || readarray -t RUNNING <<<"$NOW_RUNNING"

# Both temporaries are in the destination's directory, by relative names: the archive is renamed into place from there.
TMP_OUT="$(mktemp ./.ravi-standalone-backup.XXXXXX)" || fail "cannot write in $OUT_DIR. Nothing was changed."
TMP_SUM="$(mktemp ./.ravi-standalone-backup-sum.XXXXXX)" || fail "cannot write in $OUT_DIR. Nothing was changed."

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

# The services come back before the archive is read: reading it does not need them stopped. If they do not, the archive
# is still read back and, when it matches, kept: the backup is good and the failure is the restart.
RESUMED=1
resume_services || RESUMED=0
STOPPED=0
[ "$RESUMED" -eq 1 ] || printf 'backup.sh: the services did not all come back; run: docker compose -p %s -f %s/compose.json up -d --no-deps %s\n' "$PROJECT" "$ROOT" "${RUNNING[*]}" >&2

# The archive read back before it gets its name: only files, directories and links, every name in the layout, every file
# with the SHA-256 backup.json records and no other, the same links, and the same backup.json.
log "checking the archive against backup.json"
python3 -I "$HERE/verify-backup.py" "$TMP_OUT" "$WORK/backup.json" || fail "the archive does not match what was backed up; nothing was kept at $OUT."
SUM="$(sha256sum "$TMP_OUT" | cut -d' ' -f1)"
# Never through a name another user planted meanwhile: both files are renamed into place only if the name is still free.
printf '%s  %s\n' "$SUM" "$OUT_NAME" >"$TMP_SUM"
mv -T -n "$TMP_OUT" "./$OUT_NAME" || true
if [ -e "$TMP_OUT" ] || [ ! -f "./$OUT_NAME" ] || [ -L "./$OUT_NAME" ]; then fail "$OUT appeared while the backup ran; the archive was not kept."; fi
TMP_OUT=""
mv -T -n "$TMP_SUM" "./$OUT_NAME.sha256" || true
if [ -e "$TMP_SUM" ] || [ -L "./$OUT_NAME.sha256" ]; then fail "$OUT.sha256 appeared while the backup ran; the archive is $OUT, its SHA-256 $SUM."; fi
TMP_SUM=""

printf '\nBackup: %s\nSHA-256: %s (also in %s.sha256)\nIt holds secrets: keep it like %s/secrets.\n' "$OUT" "$SUM" "$OUT" "$ROOT"
[ "$RESUMED" -eq 1 ] || fail "the backup is good and kept at $OUT, but the services that ran before did not all come back (see above)."
