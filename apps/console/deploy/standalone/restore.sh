#!/usr/bin/env bash
# Put back an archive written by backup.sh:
#
#   sudo ./deploy/standalone/restore.sh --from /root/ravi-standalone-backup.tar.gz [--root /opt/ravi-standalone]
#
# It restores onto the installation the archive was made from: the same root, the same address (OIDC compares the issuer
# byte for byte) and the same image references for every service, each one the same local image as at backup time.
# Everything is checked before the services stop: the archive's names, that it holds every file backup.json lists with
# the SHA-256 recorded there and nothing else, and (when <archive>.sha256 is next to it) the SHA-256 of the archive. The
# current installation is never deleted: it is moved aside to <root>.pre-restore-<time>-<id>, and if the restored services
# do not come up it is moved back, the restored files kept in <root>.failed-restore-<time>-<id>. The authority documents
# of the restored database get a higher epoch, so the Ravi daemons accept their older version. The private CA of the
# archive becomes the one the host trusts. The Ravi daemon state of the invoking user (~/.ravi) is not touched.
set -euo pipefail

ROOT=/opt/ravi-standalone
FROM=""
PROJECT=ravi-standalone
HOST_RECORD=/etc/ravi-standalone-root
# One backup, restore or certificate renewal at a time on this host. Outside the installation, which a restore moves.
HOST_LOCK=/run/ravi-standalone.lock
CA_SYSTEM_PATH=/usr/local/share/ca-certificates/ravi-standalone.crt
FORMAT=2
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RAISE_EPOCH_SQL="$HERE/raise-authority-epoch.sql"
# The epoch is a Postgres integer: the floor stays well below its limit.
EPOCH_FLOOR_MAX=2000000000
# The highest epoch a restore on this host let a Console serve, outside the directories a restore replaces: the next
# restore starts above it even when the database before it cannot be read and the clock has not moved on a minute.
EPOCH_MARK_DIR=/var/lib/ravi-standalone
EPOCH_MARK="$EPOCH_MARK_DIR/authority-epoch-high"

usage() {
  cat <<'EOF'
Usage: sudo ./deploy/standalone/restore.sh --from <file.tar.gz> [--root <dir>]

  --from <file>  Archive written by backup.sh. When <file>.sha256 exists, the archive must match it.
  --root <dir>   Installation directory (default: /opt/ravi-standalone). It must be the root the archive was made
                 from, holding a finished installation at the same address with the same images.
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
# canonical_root <path>: one slash between the parts and none at the end ("/" stays "/"). The host record is compared
# as text, so "/opt/ravi-standalone/", "/opt//ravi-standalone" and "/opt/ravi-standalone" must name the same directory.
canonical_root() {
  local path="$1"
  while :; do case "$path" in *//*) path="${path%%//*}/${path#*//}" ;; *) break ;; esac; done
  while [ "${#path}" -gt 1 ] && [ "${path%/}" != "$path" ]; do path="${path%/}"; done
  printf '%s' "$path"
}

[ "$(id -u)" -eq 0 ] || fail "run as root (sudo ./deploy/standalone/restore.sh ...)"
[ "$(uname -s)" = Linux ] || fail "Linux only"
[ -n "$FROM" ] || { usage >&2; exit 2; }
case "$ROOT" in /*) ;; *) fail "--root must be an absolute path" ;; esac
ROOT="$(canonical_root "$ROOT")"
[ "$ROOT" != / ] || fail "--root cannot be /"
[ -f "$FROM" ] || fail "$FROM is not a file. Nothing was changed."
[ -f "$RAISE_EPOCH_SQL" ] || fail "$RAISE_EPOCH_SQL is missing. Nothing was changed."
[ -e "$ROOT/installed.json" ] || fail "$ROOT holds no finished installation. Nothing was changed."
if [ -e "$HOST_RECORD" ] && [ "$(canonical_root "$(cat "$HOST_RECORD")")" != "$ROOT" ]; then
  fail "this host's installation is $(cat "$HOST_RECORD"), not $ROOT. Nothing was changed."
fi

exec 9>"$HOST_LOCK"
flock -n 9 || fail "another backup, restore or certificate renewal is running on this host. Nothing was changed."

compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }

WORK="$(mktemp -d)"
STAGE=""
STAGE_MOVED=0
cleanup() {
  local status=$?
  set +e
  rm -rf "$WORK"
  # The extracted copy, while it is not yet the installation.
  if [ -n "$STAGE" ] && [ "$STAGE_MOVED" -eq 0 ]; then rm -rf "$STAGE"; fi
  exit "$status"
}
trap cleanup EXIT

if [ -f "$FROM.sha256" ]; then
  want="$(cut -d' ' -f1 <"$FROM.sha256")"
  [ "$(sha256sum "$FROM" | cut -d' ' -f1)" = "$want" ] || fail "$FROM does not match $FROM.sha256. Nothing was changed."
fi

# Every name and type in the archive, before anything is extracted.
tar -tzf "$FROM" >"$WORK/names" || fail "$FROM cannot be read. Nothing was changed."
tar -tvzf "$FROM" >"$WORK/listing" || fail "$FROM cannot be read. Nothing was changed."
# Written to a file, not piped into grep -q: with pipefail an early exit of grep -q could hide a match.
grep -Ev '^(\./)?(backup\.json|installation\.json|installed\.json|compose\.json|(config|secrets|data)(/.*)?)$' "$WORK/names" >"$WORK/outside" || true
[ ! -s "$WORK/outside" ] || fail "$FROM holds names outside the installation layout. Nothing was changed."
if grep -Eq '(^|/)\.\.(/|$)' "$WORK/names"; then fail "$FROM holds a '..' path. Nothing was changed."; fi
# Files, directories and symbolic links only: no device, pipe or hard link (GNU tar lists those as c, b, p, h).
grep -Ev '^[-dl]' "$WORK/listing" >"$WORK/types" || true
[ ! -s "$WORK/types" ] || fail "$FROM holds an entry that is not a file, a directory or a symbolic link. Nothing was changed."

tar -xzf "$FROM" -C "$WORK" backup.json installation.json 2>/dev/null \
  || fail "$FROM is not an archive written by backup.sh (no backup.json or installation.json). Nothing was changed."

# The local id of each image the archive's services ran, as the archive names them.
python3 -I -c 'import json,sys; [print(k) for k in sorted((json.load(open(sys.argv[1])).get("images") or {}))]' "$WORK/backup.json" >"$WORK/images" \
  || fail "the backup.json of $FROM cannot be read. Nothing was changed."
: >"$WORK/local-image-ids"
while IFS= read -r image; do
  printf '%s\t%s\n' "$image" "$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || true)" >>"$WORK/local-image-ids"
done <"$WORK/images"

python3 -I - "$WORK/backup.json" "$WORK/installation.json" "$ROOT/installed.json" "$FORMAT" "$ROOT" "$WORK/local-image-ids" <<'PY' || fail "Nothing was changed."
import json, sys
backup, archived, current, fmt = json.load(open(sys.argv[1])), json.load(open(sys.argv[2])), json.load(open(sys.argv[3])), int(sys.argv[4])
local = dict(line.rstrip("\n").split("\t", 1) for line in open(sys.argv[6]) if line.strip())
if backup.get("format") != fmt:
    sys.exit(f"the archive has format {backup.get('format')!r}; this restore.sh reads format {fmt}")
# compose.json in the archive mounts the directories of the root it was made from, by absolute path.
if backup.get("root") != sys.argv[5]:
    sys.exit(f"the archive was made from root {backup.get('root')!r}, this installation is at {sys.argv[5]!r}; restore into the same --root")
if archived.get("address") != current.get("address"):
    sys.exit(f"the archive is for address {archived.get('address')!r}, this installation is at {current.get('address')!r}")
if archived.get("consoleImage") != current.get("consoleImage"):
    sys.exit(f"the archive was made with image {archived.get('consoleImage')!r}, this installation runs {current.get('consoleImage')!r}")
archived_pages, current_pages = archived.get("pages") or {}, current.get("pages") or {}
if archived_pages.get("domain") != current_pages.get("domain"):
    sys.exit(f"the archive has Pages domain {archived_pages.get('domain')!r}, this installation has {current_pages.get('domain')!r}")
if archived_pages.get("image") != current_pages.get("image"):
    sys.exit(f"the archive has Pages image {archived_pages.get('image')!r}, this installation runs {current_pages.get('image')!r}")
images = backup.get("images")
if not isinstance(images, dict) or not images:
    sys.exit("the archive does not record the images of its services")
for ref, image_id in sorted(images.items()):
    if local.get(ref) != image_id:
        sys.exit(f"the image {ref} on this host is {local.get(ref) or 'missing'}, the archive was made with {image_id}")
expected = ["installation.json", "installed.json", "compose.json", "config", "secrets", "data"]
if backup.get("contents") != expected:
    sys.exit(f"the archive lists contents {backup.get('contents')!r}, expected {expected!r}")
if not isinstance(backup.get("files"), dict) or not isinstance(backup.get("links"), dict):
    sys.exit("the archive does not record the SHA-256 of its files")
PY

ADDRESS="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["address"])' "$WORK/installation.json")"
PAGES_DOMAIN="$(python3 -I -c 'import json,sys; print((json.load(open(sys.argv[1])).get("pages") or {}).get("domain", ""))' "$WORK/installation.json")"

# Extracted next to the root, on the same file system, so it becomes the installation by a rename. Mode 0700, as the
# installer makes the root.
PARENT="$(dirname "$ROOT")"
STAGE="$(mktemp -d "$PARENT/.$(basename "$ROOT").restore.XXXXXX")"
chmod 0700 "$STAGE"
log "extracting $FROM"
# --anchored: only the top-level backup.json stays out, never a file of the same name inside data/.
tar --numeric-owner --same-owner -xzpf "$FROM" -C "$STAGE" --anchored --exclude=backup.json || fail "the archive could not be extracted. Nothing was changed."
log "checking every file against backup.json"
python3 -I - "$WORK/backup.json" "$STAGE" <<'PY' || fail "Nothing was changed."
import hashlib, json, os, stat, sys
backup, stage = json.load(open(sys.argv[1])), sys.argv[2]
files, links = {}, {}
def walk(rel):
    path = os.path.join(stage, rel) if rel else stage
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
            walk(os.path.join(rel, name) if rel else name)
walk("")
for item in backup["contents"]:
    if not os.path.lexists(os.path.join(stage, item)):
        sys.exit(f"the archive does not hold {item}")
missing = sorted(set(backup["files"]) - set(files))
extra = sorted(set(files) - set(backup["files"]))
changed = sorted(name for name in set(files) & set(backup["files"]) if files[name] != backup["files"][name])
if missing:
    sys.exit(f"the archive lacks {len(missing)} file(s) backup.json lists, first {missing[0]}")
if extra:
    sys.exit(f"the archive holds {len(extra)} file(s) backup.json does not list, first {extra[0]}")
if changed:
    sys.exit(f"{len(changed)} file(s) do not match their SHA-256 in backup.json, first {changed[0]}")
if links != backup["links"]:
    sys.exit("the symbolic links of the archive are not the ones backup.json lists")
PY
cp "$WORK/backup.json" "$STAGE/restored-from.json"
mkdir -m 0700 "$STAGE/logs"

# The highest epoch this installation serves now, when its database answers: the restored one must be above it.
LIVE_EPOCH="$(compose exec -T postgres psql -U postgres -d console -tAc 'select coalesce(max(epoch), 0) from authority_documents' 2>/dev/null || true)"
case "$LIVE_EPOCH" in '' | *[!0-9]*) LIVE_EPOCH=0 ;; esac
[ "${#LIVE_EPOCH}" -le 10 ] || LIVE_EPOCH=0
NOW_MINUTES=$(($(date +%s) / 60))
EPOCH_FLOOR=$((LIVE_EPOCH > NOW_MINUTES ? LIVE_EPOCH : NOW_MINUTES))
if [ -e "$EPOCH_MARK" ]; then
  MARK="$(cat "$EPOCH_MARK")" || fail "$EPOCH_MARK cannot be read. Nothing was changed."
  case "$MARK" in '' | *[!0-9]*) fail "$EPOCH_MARK does not hold a whole number. Nothing was changed." ;; esac
  [ "${#MARK}" -le 10 ] || fail "$EPOCH_MARK holds an epoch out of range. Nothing was changed."
  [ "$MARK" -le "$EPOCH_FLOOR" ] || EPOCH_FLOOR="$MARK"
fi
[ "$EPOCH_FLOOR" -le "$EPOCH_FLOOR_MAX" ] || fail "the authority epoch floor $EPOCH_FLOOR is out of range. Nothing was changed."

# Unique names, never an existing directory: a rename into one would put the installation inside it.
STAMP="$(date -u +%Y%m%dT%H%M%SZ)-$(basename "$STAGE" | sed 's/.*\.//')"
ASIDE="${ROOT}.pre-restore-${STAMP}"
FAILED="${ROOT}.failed-restore-${STAMP}"
[ ! -e "$ASIDE" ] || fail "$ASIDE already exists. Nothing was changed."
[ ! -e "$FAILED" ] || fail "$FAILED already exists. Nothing was changed."

# start_previous <message>: the services of the installation at $ROOT are started again and the run ends.
start_previous() {
  compose up -d --wait --wait-timeout 420 >/dev/null 2>&1 || true
  fail "$1"
}

log "stopping the services"
compose down --remove-orphans || start_previous "the services could not be stopped; they were started again. Nothing was changed."
# Proven stopped before the swap: Docker answers, and no container of the project is left, running or not.
# project_containers: the ids, or a failure when Docker does not answer.
project_containers() { docker ps -aq --filter "label=com.docker.compose.project=$PROJECT"; }
left="$(project_containers)" || start_previous "Docker did not list the containers after stopping; the services were started again. Nothing was changed."
[ -z "$left" ] || start_previous "containers of $PROJECT are still there after stopping; they were started again. Nothing was changed."

# moved <from> <to>: true when the rename happened, read from the file system, not from mv's exit status alone.
moved() { [ ! -e "$1" ] && [ -d "$2" ]; }

log "moving the current installation aside to $ASIDE"
mv -T -n "$ROOT" "$ASIDE" || true
moved "$ROOT" "$ASIDE" || start_previous "could not move $ROOT aside; the services were started again. Nothing was changed."
mv -T -n "$STAGE" "$ROOT" || true
if ! moved "$STAGE" "$ROOT"; then
  mv -T -n "$ASIDE" "$ROOT" || true
  moved "$ASIDE" "$ROOT" || fail "could not move the restored files into $ROOT, nor the previous installation back from $ASIDE. Nothing runs; move $ASIDE to $ROOT and start it."
  start_previous "could not move the restored files into $ROOT; the previous installation is back and was started again."
fi
STAGE_MOVED=1

put_back() {
  printf 'restore.sh: %s\n' "$1" >&2
  log "putting the previous installation back"
  compose down --remove-orphans >/dev/null 2>&1 || true
  if ! left="$(project_containers)" || [ -n "$left" ]; then
    fail "the restore failed and its containers could not be removed. The restored files are in $ROOT, the previous installation in $ASIDE; nothing more was moved."
  fi
  mv -T -n "$ROOT" "$FAILED" || true
  moved "$ROOT" "$FAILED" || fail "the restore failed and $ROOT could not be moved to $FAILED. The previous installation is in $ASIDE; nothing more was moved."
  mv -T -n "$ASIDE" "$ROOT" || true
  moved "$ASIDE" "$ROOT" || fail "the restore failed and $ASIDE could not be moved back to $ROOT. The restored files are in $FAILED; nothing runs."
  # The CA of the previous installation becomes the trusted one again; a failure is said, not hidden.
  local ca_note=""
  if ! trust_ca; then ca_note=" Its CA could not be put back in $CA_SYSTEM_PATH: copy $ROOT/secrets/tls/ca.crt there and run update-ca-certificates."; fi
  # Once the restored Console was started, a daemon may hold a document with the restored epoch: the previous database
  # gets an epoch above it, with only Postgres up, before its Console serves anything.
  if [ "$CONSOLE_STARTED" -eq 1 ]; then
    if ! record_epoch_mark $((RESTORED_MAX_EPOCH + 1)) || ! raise_epoch "$RESTORED_MAX_EPOCH"; then
      compose stop postgres >/dev/null 2>&1 || true
      fail "the restore failed, the previous installation is back in $ROOT but its authority epoch could not be raised above $RESTORED_MAX_EPOCH, so it was not started. The restored files are in $FAILED.$ca_note"
    fi
  fi
  if compose up -d --wait --wait-timeout 420; then
    fail "the restore failed and the previous installation is running again. The restored files are in $FAILED.$ca_note"
  fi
  fail "the restore failed and the previous installation did not come back either. It is in $ROOT; the restored files are in $FAILED.$ca_note"
}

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

# raise_epoch <floor>: start Postgres alone and give every authority document, and every one created later, an epoch above
# <floor> (raise-authority-epoch.sql).
raise_epoch() {
  compose up -d --wait --wait-timeout 420 postgres || return 1
  sed "s/__EPOCH_FLOOR__/$1/g" "$RAISE_EPOCH_SQL" | compose exec -T postgres psql -v ON_ERROR_STOP=1 -q -U postgres -d console -f -
}
# record_epoch_mark <epoch>: the host-wide high-water mark, written before a Console may serve that epoch.
record_epoch_mark() {
  install -d -m 0700 "$EPOCH_MARK_DIR" || return 1
  printf '%s\n' "$1" >"$EPOCH_MARK.tmp" && mv -f "$EPOCH_MARK.tmp" "$EPOCH_MARK"
}
# psql_console <query>: one value from the console database, or a failure.
psql_console() { compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d console -tAc "$1"; }

# The epoch is raised with only Postgres up, before the Console can serve a document of the restored database.
CONSOLE_STARTED=0
log "raising the authority epoch above $EPOCH_FLOOR"
raise_epoch "$EPOCH_FLOOR" || put_back "the authority epoch of the restored database could not be raised"
# The highest epoch the restored Console can now serve (a document created later gets $EPOCH_FLOOR + 1): a put-back after
# the Console started raises the previous database above it. Read before the Console starts; unreadable means no start.
HAS_TABLE="$(psql_console "select to_regclass('public.authority_documents') is not null")" || put_back "the raised authority epoch could not be read"
RESTORED_MAX_EPOCH=$((EPOCH_FLOOR + 1))
RAISED_COUNT=0
if [ "$HAS_TABLE" = t ]; then
  RAISED="$(psql_console "select count(*) || ' ' || coalesce(max(epoch), 0) from authority_documents")" || put_back "the raised authority epoch could not be read"
  RAISED_COUNT="${RAISED% *}"
  RAISED_MAX="${RAISED#* }"
  case "$RAISED_COUNT$RAISED_MAX" in '' | *[!0-9]*) put_back "the raised authority epoch could not be read" ;; esac
  [ "${#RAISED_MAX}" -le 10 ] || put_back "the raised authority epoch $RAISED_MAX is out of range"
  [ "$RAISED_MAX" -le "$RESTORED_MAX_EPOCH" ] || RESTORED_MAX_EPOCH="$RAISED_MAX"
fi
[ "$RESTORED_MAX_EPOCH" -le "$EPOCH_FLOOR_MAX" ] || put_back "the raised authority epoch $RESTORED_MAX_EPOCH is out of range"
log "authority documents raised: $RAISED_COUNT, highest epoch now $RESTORED_MAX_EPOCH"
record_epoch_mark "$RESTORED_MAX_EPOCH" || put_back "the authority epoch could not be recorded in $EPOCH_MARK"

log "starting the restored services"
# From here a daemon may read a document of the restored database, also from an `up` that fails half-way.
CONSOLE_STARTED=1
compose up -d --wait --wait-timeout 420 || put_back "the restored services did not start"
verify || put_back "the restored installation does not answer"
trust_ca || put_back "the restored CA could not be trusted"

printf '\nRestored %s from %s.\nThe installation before the restore is in %s; remove it when you no longer need it.\n' "$ROOT" "$FROM" "$ASIDE"
