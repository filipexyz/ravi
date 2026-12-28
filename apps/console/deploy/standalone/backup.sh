#!/usr/bin/env bash
# Back up a standalone installation into one archive:
#
#   sudo ./deploy/standalone/backup.sh --out /root/ravi-standalone-backup.tar.gz [--root /opt/ravi-standalone]
#
# The services stop while the archive is written, so the databases on disk are consistent, and start again after it, also
# when writing fails. The archive holds the installation files, config/, secrets/ and data/ (Postgres with the console,
# workflow and keycloak databases, Keycloak, and with Pages the store and the Pages runtime state), and backup.json: the
# root, the address, the image of every service (its reference and the local image id) and the SHA-256 of every file it
# holds, which restore.sh checks before it stops anything. It holds secrets: it is written with mode 0600 and must be kept
# like secrets/. It does not hold logs/ nor the Ravi daemon state of the invoking user (~/.ravi). restore.sh puts it back.
set -euo pipefail

ROOT=/opt/ravi-standalone
OUT=""
PROJECT=ravi-standalone
HOST_RECORD=/etc/ravi-standalone-root
# One backup, restore or certificate renewal at a time on this host. Outside the installation, which a restore moves.
HOST_LOCK=/run/ravi-standalone.lock
FORMAT=2
CONTENTS=(installation.json installed.json compose.json config secrets data)

usage() {
  cat <<'EOF'
Usage: sudo ./deploy/standalone/backup.sh --out <file.tar.gz> [--root <dir>]

  --out <file>   Archive to write. Must not exist; its directory must exist. Written with mode 0600, and its SHA-256
                 next to it in <file>.sha256.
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
[ ! -e "$OUT" ] || fail "$OUT already exists. Nothing was changed."
[ ! -e "$OUT.sha256" ] || fail "$OUT.sha256 already exists. Nothing was changed."
OUT_DIR="$(dirname "$OUT")"
[ -d "$OUT_DIR" ] || fail "the directory of --out ($OUT_DIR) does not exist. Nothing was changed."
# Compared after resolving links and `..`: the archive holds every secret and must not land inside the installation.
REAL_ROOT="$(realpath -e "$ROOT")"
REAL_OUT_DIR="$(realpath -e "$OUT_DIR")"
case "$REAL_OUT_DIR/" in "$REAL_ROOT"/*) fail "--out must be outside $ROOT. Nothing was changed." ;; esac
for item in "${CONTENTS[@]}"; do
  [ -e "$ROOT/$item" ] || fail "$ROOT/$item is missing. Nothing was changed."
done

exec 9>"$HOST_LOCK"
flock -n 9 || fail "another backup, restore or certificate renewal is running on this host. Nothing was changed."

compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }

# The local id of every image compose.json runs, read while the services still run: restore.sh refuses a host whose
# images under the same references are other images.
IMAGES="$(python3 -I -c 'import json,sys; print("\n".join(sorted({s["image"] for s in json.load(open(sys.argv[1]))["services"].values()})))' "$ROOT/compose.json")"
WORK="$(mktemp -d)"
: >"$WORK/image-ids"
while IFS= read -r image; do
  [ -n "$image" ] || continue
  id="$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null)" || fail "the image $image is not on this host. Nothing was changed."
  printf '%s\t%s\n' "$image" "$id" >>"$WORK/image-ids"
done <<<"$IMAGES"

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

log "stopping the services"
STOPPED=1
compose stop

# Read with the services stopped, so the hashes are those of the files the archive holds.
log "hashing the files of $ROOT"
python3 -I - "$ROOT" "$WORK/backup.json" "$FORMAT" "$WORK/image-ids" "${CONTENTS[@]}" <<'PY'
import datetime, hashlib, json, os, stat, sys
root, out, fmt, image_ids, contents = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5:]
installed = json.load(open(os.path.join(root, "installed.json")))
images = dict(line.rstrip("\n").split("\t", 1) for line in open(image_ids) if line.strip())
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
        sys.exit(f"backup.sh: {path} is neither a file, a directory nor a link; the archive would not restore it")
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
    "images": images,
    "contents": contents,
    "files": files,
    "links": links,
}
json.dump(manifest, open(out, "w"), indent=2)
PY

log "writing $OUT"
chmod 600 "$TMP_OUT"
# --hard-dereference: a hard-linked file is archived under each of its names as a regular file, which restore.sh accepts.
tar --numeric-owner --hard-dereference -czpf "$TMP_OUT" -C "$WORK" backup.json -C "$ROOT" "${CONTENTS[@]}"
SUM="$(sha256sum "$TMP_OUT" | cut -d' ' -f1)"
mv "$TMP_OUT" "$OUT"
printf '%s  %s\n' "$SUM" "$(basename "$OUT")" >"$OUT.sha256"

log "starting the services again"
compose up -d --wait --wait-timeout 420
STOPPED=0

printf '\nBackup: %s\nSHA-256: %s (also in %s.sha256)\nIt holds secrets: keep it like %s/secrets.\n' "$OUT" "$SUM" "$OUT" "$ROOT"
