#!/usr/bin/env bash
# Upgrade a standalone installation to this bundle, in place and forward only:
#
#   sudo ./deploy/standalone/upgrade.sh --image-tar console.tar [--pages-image-tar pages.tar] [--root /opt/ravi-standalone]
#
# Run it from the bundle of the new version. While the installation still runs, it checks that this bundle changes only
# the images of the Console and of Pages (prepare.py --upgrade-plan: the same third-party images, the same derived files,
# no key or file the installation lacks), that every service runs and is healthy, that the new images' migrations extend
# the ones the database already has, and that there is room for a backup. It records the running images by their ids,
# with a tag of this attempt per service, so the README's way back can start exactly those images even when the new ones
# were loaded under the same tags. Then it stops the whole installation and keeps it stopped:
# a verified backup with nothing running, the new Compose file, the Console migrations, the services of the new version
# and their checks, and the two manifests.
#
# If a step after the stop fails, it stops everything again, starts nothing, and prints where the backup is and the README
# section that goes back to the previous version by hand. It never goes back by itself. Each attempt is recorded outside
# the installation directory, in /var/lib/ravi-standalone/upgrade/<attempt>/ (state, attempt.json, the backup); while an
# attempt is not closed, backup.sh, renew-tls.sh and another upgrade refuse to run.
set -euo pipefail

ROOT=/opt/ravi-standalone
IMAGE=""
IMAGE_TAR=""
PAGES_IMAGE=""
PAGES_IMAGE_TAR=""
PROJECT=ravi-standalone
HOST_RECORD=/etc/ravi-standalone-root
STATE_BASE=/var/lib/ravi-standalone
UPGRADES="$STATE_BASE/upgrade"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'EOF'
Usage: sudo ./deploy/standalone/upgrade.sh (--image-tar <file> | --image <ref>) [options]

  --image-tar <file>       Console image archive of the new version (docker save, one tag)
  --image <ref>            Console image of the new version, already on this host (never pulled)
  --pages-image-tar <f>    Pages image archive of the new version; needed when the installation runs Pages
  --pages-image <ref>      Pages image of the new version, already on this host
  --root <dir>             Installation directory (default: /opt/ravi-standalone)

Run it from the bundle of the new version. Forward only: if it fails after stopping the installation, the installation
stays stopped and the README (Upgrade, "Going back by hand") restores the backup it took.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="${2:?--image needs a value}"; shift 2 ;;
    --image-tar) IMAGE_TAR="${2:?--image-tar needs a value}"; shift 2 ;;
    --pages-image) PAGES_IMAGE="${2:?--pages-image needs a value}"; shift 2 ;;
    --pages-image-tar) PAGES_IMAGE_TAR="${2:?--pages-image-tar needs a value}"; shift 2 ;;
    --root) ROOT="${2:?--root needs a value}"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) printf 'upgrade.sh: unknown argument: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

log() { printf '==> %s\n' "$*"; }
fail() { printf 'upgrade.sh: %s\n' "$*" >&2; exit 1; }
canonical_root() {
  local path="$1"
  while :; do case "$path" in *//*) path="${path%%//*}/${path#*//}" ;; *) break ;; esac; done
  while [ "${#path}" -gt 1 ] && [ "${path%/}" != "$path" ]; do path="${path%/}"; done
  printf '%s' "$path"
}

[ "$(id -u)" -eq 0 ] || fail "run as root (sudo ./deploy/standalone/upgrade.sh ...)"
[ "$(uname -s)" = Linux ] || fail "Linux only"
case "$ROOT" in /*) ;; *) fail "--root must be an absolute path" ;; esac
ROOT="$(canonical_root "$ROOT")"
for tool in docker python3 flock sha256sum tar curl sync stat realpath; do
  command -v "$tool" >/dev/null || fail "$tool is not installed. Nothing was changed."
done
for file in prepare.py backup.sh verify-backup.py; do
  [ -f "$HERE/$file" ] || fail "$HERE/$file is missing; run upgrade.sh from the bundle of the new version. Nothing was changed."
done
[ -n "$IMAGE$IMAGE_TAR" ] || { usage >&2; exit 2; }
[ -z "$IMAGE" ] || [ -z "$IMAGE_TAR" ] || fail "give --image or --image-tar, not both"
[ -z "$PAGES_IMAGE" ] || [ -z "$PAGES_IMAGE_TAR" ] || fail "give --pages-image or --pages-image-tar, not both"
if [ ! -d "$ROOT" ] || [ -L "$ROOT" ]; then fail "$ROOT is not a directory. Nothing was changed."; fi
[ -e "$ROOT/installed.json" ] || fail "$ROOT holds no finished installation (no installed.json). Nothing was changed."
[ -e "$HOST_RECORD" ] || fail "this host has no installation record ($HOST_RECORD). Nothing was changed."
[ "$(canonical_root "$(cat "$HOST_RECORD")")" = "$ROOT" ] || fail "this host's installation is $(cat "$HOST_RECORD"), not $ROOT. Nothing was changed."

# The record of each attempt lives outside the installation directory, in directories only root can open.
install -d -m 0700 "$STATE_BASE" "$UPGRADES" || fail "could not create $UPGRADES. Nothing was changed."
for dir in "$STATE_BASE" "$UPGRADES"; do
  [ "$(stat -c '%u %a' "$dir")" = "0 700" ] || fail "$dir is not root's own 0700 directory. Nothing was changed."
done
REAL_ROOT="$(realpath -e "$ROOT")"
REAL_BASE="$(realpath -e "$STATE_BASE")"
case "$REAL_BASE/" in "$REAL_ROOT"/*) fail "$STATE_BASE is inside the installation $ROOT. Nothing was changed." ;; esac
case "$REAL_ROOT/" in "$REAL_BASE"/*) fail "the installation $ROOT is inside $STATE_BASE, where upgrades are recorded. Nothing was changed." ;; esac

# One operation at a time on this host, the same lock as backup.sh and renew-tls.sh, held until this script exits.
# backup.sh, called below, keeps this descriptor instead of reopening the lock.
install -d -m 0700 /run/ravi-standalone || fail "could not create /run/ravi-standalone. Nothing was changed."
[ "$(stat -c '%u %a' /run/ravi-standalone)" = "0 700" ] || fail "/run/ravi-standalone is not root's own 0700 directory. Nothing was changed."
exec 9>/run/ravi-standalone/lock
flock -n 9 || fail "another backup, certificate renewal or upgrade is running on this host. Nothing was changed."
export RAVI_STANDALONE_LOCK_FD=9

for state in "$UPGRADES"/*/state; do
  [ -f "$state" ] || continue
  case "$(cat "$state")" in done | refused | restored) ;; *) fail "the upgrade in ${state%/state} is not closed (state: $(cat "$state")); see the README, Upgrade. Nothing was changed." ;; esac
done

PAGES_DOMAIN="$(python3 -I -c 'import json,sys; print((json.load(open(sys.argv[1])).get("pages") or {}).get("domain") or "")' "$ROOT/installed.json")" \
  || fail "$ROOT/installed.json cannot be read. Nothing was changed."
ADDRESS="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["address"])' "$ROOT/installed.json")"
if [ -n "$PAGES_DOMAIN" ]; then
  [ -n "$PAGES_IMAGE$PAGES_IMAGE_TAR" ] || fail "this installation runs Pages: give --pages-image-tar or --pages-image. Nothing was changed."
else
  [ -z "$PAGES_IMAGE$PAGES_IMAGE_TAR" ] || fail "this installation does not run Pages: give no Pages image. Nothing was changed."
fi

compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }
project_running() { docker ps -q --filter "label=com.docker.compose.project=$PROJECT"; }

ATTEMPT_ID="$(date -u +%Y%m%dt%H%M%Sz)-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
ATTEMPT="$UPGRADES/$ATTEMPT_ID"
install -d -m 0700 "$ATTEMPT" || fail "could not create $ATTEMPT. Nothing was changed."
BACKUP="$ATTEMPT/backup.tar.gz"

# put_durable <file> <text>: written whole or not at all, and on disk before the next step (temp, fsync, rename, fsync of
# the directory).
put_durable() {
  local tmp
  tmp="$(mktemp "$1.XXXXXX")" || return 1
  printf '%s\n' "$2" >"$tmp" && sync "$tmp" && mv -f "$tmp" "$1" && sync "$(dirname "$1")"
}
# put_file <source> <destination>: the destination gets the source's bytes whole, keeping its own mode and owner.
put_file() {
  local tmp="$2.upgrade-tmp"
  cp "$1" "$tmp" || return 1
  chmod --reference="$2" "$tmp" && chown --reference="$2" "$tmp" && sync "$tmp" && mv -f "$tmp" "$2" && sync "$(dirname "$2")"
}
STATE=""
# set_state <state>: STATE changes only once the state is on disk, so a failed write keeps the cleanup of the step before.
set_state() { put_durable "$ATTEMPT/state" "$1" || { printf 'upgrade.sh: could not record the state %s in %s\n' "$1" "$ATTEMPT" >&2; return 1; }; STATE="$1"; }
# record <key> <JSON value>: one more fact of this attempt in attempt.json.
record() {
  python3 -I - "$ATTEMPT/attempt.json" "$1" "$2" <<'PY'
import json, os, sys
path, key, value = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
data = json.load(open(path)) if os.path.exists(path) else {}
data[key] = value
tmp = path + ".tmp"
with open(tmp, "w") as f:
    json.dump(data, f, indent=2)
    f.flush()
    os.fsync(f.fileno())
os.replace(tmp, path)
fd = os.open(os.path.dirname(path), os.O_RDONLY)
os.fsync(fd)
os.close(fd)
PY
}

# stop_everything: no container of the installation runs when this returns 0.
stop_everything() {
  compose stop >/dev/null 2>&1 || true
  local left
  left="$(project_running)" || return 1
  if [ -n "$left" ]; then
    # shellcheck disable=SC2086 # one id per word
    docker stop $left >/dev/null 2>&1 || true
    left="$(project_running)" || return 1
  fi
  [ -z "$left" ]
}
on_exit() {
  local status=$?
  set +e
  if [ "$status" -ne 0 ] && [ -n "$STATE" ]; then
    case "$STATE" in
      checking)
        # Refused before the stop: the installation runs as it did. Loading the new images may have moved a tag the
        # installation uses (the new version shipped under the same tag): every tag reference names again the image it
        # named when it was recorded. Then the tags of this attempt go away.
        if [ -n "${PINS:-}" ] && [ "$PINS" != "{}" ]; then
          python3 -I -c 'import json,sys; [print(p["id"], p["ref"]) for p in json.loads(sys.argv[1]).values() if "@" not in p["ref"]]' "$PINS" \
            | while read -r id ref; do
                docker tag "$id" "$ref" || printf 'upgrade.sh: could not point %s back at %s\n' "$ref" "$id" >&2
              done
        fi
        docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -F ":$ATTEMPT_ID" | grep '^ravi-standalone-pin/' | xargs -r docker rmi >/dev/null 2>&1
        set_state refused
        ;;
      refused | done | failed:*) ;;
      *)
        local failed="$STATE"
        if stop_everything; then
          printf 'upgrade.sh: the installation is stopped and nothing was started.\n' >&2
        else
          printf 'upgrade.sh: some containers of the installation could not be stopped: %s\n' "$(project_running | tr '\n' ' ')" >&2
        fi
        set_state "failed:$failed"
        case "$failed" in
          stopping | backing-up)
            # Nothing of the installation directory was changed yet: it starts again as it was.
            printf 'upgrade.sh: the installation directory was not changed (the upgrade stopped before the new Compose file).\n' >&2
            printf 'upgrade.sh: to start it again as it was, follow the README, Upgrade, "Starting again after a failure before the new version", with the attempt %s.\n' "$ATTEMPT" >&2
            ;;
          *)
            printf 'upgrade.sh: the backup taken before anything changed is %s (sha256 %s).\n' "$BACKUP" "$(cut -d' ' -f1 "$BACKUP.sha256" 2>/dev/null)" >&2
            printf 'upgrade.sh: to go back to the previous version, follow the README, Upgrade, "Going back by hand", with the attempt %s.\n' "$ATTEMPT" >&2
            ;;
        esac
        ;;
    esac
  fi
  rm -rf "$ATTEMPT/scratch"
  exit "$status"
}
trap on_exit EXIT
# A signal ends the run with a failure status, so the EXIT trap cleans up as for any other failure.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
set_state checking
record root "\"$ROOT\""

# -------------------------------------------------------------- checks, with the installation running and unchanged
# Every service of the installation runs, and is healthy when it has a health check.
log "checking that every service runs"
compose ps -a --format json >"$ATTEMPT/services-before.json" || fail "Docker did not list the services. Nothing was changed."
python3 -I - "$ROOT/compose.json" "$ATTEMPT/services-before.json" <<'PY' || fail "not every service of the installation runs and is healthy (above): upgrade a working installation. Nothing was changed."
import json, sys
wanted = set(json.load(open(sys.argv[1]))["services"])
text = open(sys.argv[2]).read().strip()
rows = json.loads(text) if text.startswith("[") else [json.loads(line) for line in text.splitlines() if line.strip()]
seen = {row["Service"]: row for row in rows}
bad = [f"{name}: {(seen.get(name) or {}).get('State', 'no container')} {(seen.get(name) or {}).get('Health', '')}".strip()
       for name in sorted(wanted)
       if (seen.get(name) or {}).get("State") != "running" or (seen.get(name) or {}).get("Health") not in ("", "healthy")]
for line in bad:
    print(line, file=sys.stderr)
sys.exit(1 if bad else 0)
PY

# tar_ref <archive>: the one tag a `docker save` archive gives its image.
tar_ref() {
  tar -xOf "$1" manifest.json | python3 -I -c 'import json,sys
tags = [t for entry in json.load(sys.stdin) for t in (entry.get("RepoTags") or [])]
if len(tags) != 1:
    sys.exit(f"{sys.argv[1]} must hold one image with one tag, it holds {tags or "none"}")
print(tags[0])' "$1"
}
if [ -n "$IMAGE_TAR" ]; then
  [ -f "$IMAGE_TAR" ] || fail "--image-tar $IMAGE_TAR does not exist. Nothing was changed."
  IMAGE="$(tar_ref "$IMAGE_TAR")" || fail "cannot read the image of $IMAGE_TAR. Nothing was changed."
else
  docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "the image $IMAGE is not on this host (it is never pulled). Nothing was changed."
fi
if [ -n "$PAGES_IMAGE_TAR" ]; then
  [ -f "$PAGES_IMAGE_TAR" ] || fail "--pages-image-tar $PAGES_IMAGE_TAR does not exist. Nothing was changed."
  PAGES_IMAGE="$(tar_ref "$PAGES_IMAGE_TAR")" || fail "cannot read the image of $PAGES_IMAGE_TAR. Nothing was changed."
elif [ -n "$PAGES_IMAGE" ]; then
  docker image inspect "$PAGES_IMAGE" >/dev/null 2>&1 || fail "the image $PAGES_IMAGE is not on this host (it is never pulled). Nothing was changed."
fi

# What this bundle would change: only the images of the Console and Pages, or nothing is done.
log "comparing the installation with this bundle"
PAGES_ARGS=()
[ -z "$PAGES_IMAGE" ] || PAGES_ARGS=(--pages-image "$PAGES_IMAGE")
python3 -I "$HERE/prepare.py" --upgrade-plan --root "$ROOT" --scratch "$ATTEMPT/scratch" --console-image "$IMAGE" "${PAGES_ARGS[@]}" \
  >"$ATTEMPT/plan.json" || fail "this bundle could not plan the upgrade (above). Nothing was changed."
python3 -I -c 'import json,sys
d = json.load(open(sys.argv[1]))["differences"]
for line in d:
    print("  " + line, file=sys.stderr)
sys.exit(1 if d else 0)' "$ATTEMPT/plan.json" \
  || fail "this bundle changes more than the images of the Console and Pages (above); this upgrade does not migrate that. Nothing was changed."

# Room for the backup (at most the size of the installation) and for the new images (twice the archives: compressed and
# unpacked), with a margin each. When both live on the same filesystem, the two are counted together.
margin=536870912
# -l: a file with two names is counted under each, as backup.sh archives it (tar --hard-dereference).
need_backup=$(($(du -sxbl "$ROOT" | cut -f1) + margin))
images_size=0
for tarball in "$IMAGE_TAR" "$PAGES_IMAGE_TAR"; do [ -z "$tarball" ] || images_size=$((images_size + $(stat -c %s "$tarball"))); done
need_images=$((images_size * 2 + margin))
docker_root="$(docker info --format '{{.DockerRootDir}}')" || fail "Docker did not say where it keeps images. Nothing was changed."
free_backup=$(($(stat -f -c '%a * %S' "$UPGRADES")))
free_docker=$(($(stat -f -c '%a * %S' "$docker_root")))
if [ "$(stat -c %d "$UPGRADES")" = "$(stat -c %d "$docker_root")" ]; then
  [ "$free_backup" -ge $((need_backup + need_images)) ] \
    || fail "$UPGRADES and $docker_root share a filesystem with $free_backup bytes free; the backup and the new images need about $((need_backup + need_images)). Nothing was changed."
else
  [ "$free_backup" -ge "$need_backup" ] || fail "$UPGRADES has $free_backup bytes free; the backup needs about $need_backup. Nothing was changed."
  [ "$free_docker" -ge "$need_images" ] || fail "$docker_root has $free_docker bytes free; the new images need about $need_images. Nothing was changed."
fi

# The highest authority epoch the Console served, for the README's way back (it raises the epoch above it).
EPOCH="$(compose exec -T postgres psql -U postgres -d console -Atc 'select coalesce(max(epoch), 0) from authority_documents' 2>/dev/null | tr -d '[:space:]')" || EPOCH=""
case "$EPOCH" in '' | *[!0-9]*) EPOCH=null ;; esac
record authorityEpochBefore "$EPOCH"

# -------------------------------------------------------------- the running images, named by id
# For every service: the image its container runs must be the one its reference names. A tag of this attempt then keeps
# that image on the host, and attempt.json records reference and id, so the README's way back can point every reference
# at the image it named before, even when the new images were loaded under the same tags. compose.json is not changed.
log "naming the running images by id"
python3 -I -c 'import json,sys; [print(n + "\t" + s["image"]) for n, s in sorted(json.load(open(sys.argv[1]))["services"].items())]' "$ROOT/compose.json" >"$ATTEMPT/services.tsv"
PINS="{}"
while IFS=$'\t' read -r service ref; do
  [ -n "$service" ] || continue
  container="$(compose ps -q "$service")" || fail "Docker did not list the container of $service. Nothing was changed."
  [ -n "$container" ] || fail "$service has no container. Nothing was changed."
  ran="$(docker inspect --format '{{.Image}}' "$container")" || fail "Docker did not describe the container of $service. Nothing was changed."
  named="$(docker image inspect --format '{{.Id}}' "$ref" 2>/dev/null)" || fail "the image $ref of $service is not on this host. Nothing was changed."
  [ "$ran" = "$named" ] || fail "the container of $service runs $ran, but its reference $ref names $named; recreate it before upgrading. Nothing was changed."
  pin="ravi-standalone-pin/$service:$ATTEMPT_ID"
  docker tag "$ran" "$pin" || fail "could not tag $ran as $pin. Nothing was changed."
  PINS="$(python3 -I -c 'import json,sys; d=json.loads(sys.argv[1]); d[sys.argv[2]]={"ref": sys.argv[3], "id": sys.argv[4], "pin": sys.argv[5]}; print(json.dumps(d))' "$PINS" "$service" "$ref" "$ran" "$pin")"
done <"$ATTEMPT/services.tsv"
record pins "$PINS"

# -------------------------------------------------------------- the new images
log "loading the new images"
load() { # load <archive> <expected ref>: the id the archive gave that ref
  docker load -i "$1" >/dev/null || return 1
  docker image inspect --format '{{.Id}}' "$2"
}
[ -z "$IMAGE_TAR" ] || { load "$IMAGE_TAR" "$IMAGE" >/dev/null || fail "could not load $IMAGE_TAR. The installation still runs."; }
[ -z "$PAGES_IMAGE_TAR" ] || { load "$PAGES_IMAGE_TAR" "$PAGES_IMAGE" >/dev/null || fail "could not load $PAGES_IMAGE_TAR. The installation still runs."; }
NEW_ID="$(docker image inspect --format '{{.Id}}' "$IMAGE")" || fail "$IMAGE is not on this host after loading it. The installation still runs."
NEW_PAGES_ID=""
[ -z "$PAGES_IMAGE" ] || NEW_PAGES_ID="$(docker image inspect --format '{{.Id}}' "$PAGES_IMAGE")" || fail "$PAGES_IMAGE is not on this host after loading it. The installation still runs."
PAGES_RECORD=null
[ -z "$PAGES_IMAGE" ] || PAGES_RECORD="$(printf '{"ref": "%s", "id": "%s"}' "$PAGES_IMAGE" "$NEW_PAGES_ID")"
record newImages "{\"console\": {\"ref\": \"$IMAGE\", \"id\": \"$NEW_ID\"}, \"pages\": $PAGES_RECORD}"

# The migrations of the new image must extend, in order, the ones the database has applied: the same ones first, then new.
log "checking the migrations of the new image"
docker run --rm --network none --entrypoint cat "$NEW_ID" /app/drizzle/meta/_journal.json >"$ATTEMPT/journal.json" \
  || fail "could not read the migrations of $IMAGE. The installation still runs."
compose exec -T postgres psql -U postgres -d console -Atc 'select created_at from drizzle.__drizzle_migrations order by created_at' \
  >"$ATTEMPT/applied.txt" || fail "could not read the migrations the database has applied. The installation still runs."
python3 -I - "$ATTEMPT/journal.json" "$ATTEMPT/applied.txt" <<'PY' || fail "the new image's migrations do not extend the database's (above). The installation still runs."
import json, sys
whens = [int(e["when"]) for e in json.load(open(sys.argv[1]))["entries"]]
applied = [int(line) for line in open(sys.argv[2]).read().split()]
if whens != sorted(whens):
    sys.exit("the new image's migrations are not in order")
if whens[:len(applied)] != applied:
    sys.exit(f"the database applied {len(applied)} migrations that are not the first ones of the new image's {len(whens)}")
print(f"{len(whens) - len(applied)} new migration(s)")
PY

# Loading the images used space the estimate could only guess (an archive unpacks to more than twice its size): the room
# for the backup is measured again, still before anything stops.
free_backup=$(($(stat -f -c '%a * %S' "$UPGRADES")))
[ "$free_backup" -ge "$need_backup" ] \
  || fail "after loading the new images $UPGRADES has $free_backup bytes free; the backup needs about $need_backup. The installation still runs."

# -------------------------------------------------------------- the stop: from here the installation stays stopped
log "stopping the installation"
set_state stopping
record cutAt "\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\""
compose stop
stop_everything || fail "the installation did not stop: $(project_running | tr '\n' ' ')"

log "backing up the stopped installation"
set_state backing-up
"$HERE/backup.sh" --root "$ROOT" --out "$BACKUP" || fail "the backup failed"
[ -z "$(project_running)" ] || fail "a service of the installation runs again after the backup"
SUM="$(sha256sum "$BACKUP" | cut -d' ' -f1)"
[ "$SUM" = "$(cut -d' ' -f1 "$BACKUP.sha256")" ] || fail "the backup's sha256 does not match $BACKUP.sha256"
if ! { sync "$BACKUP" "$BACKUP.sha256" && sync "$ATTEMPT"; }; then fail "could not write the backup to disk"; fi
record backup "{\"path\": \"$BACKUP\", \"sha256\": \"$SUM\"}"

# -------------------------------------------------------------- the new version
log "migrating the Console database"
set_state migrating
python3 -I -c 'import json,sys; json.dump(json.load(open(sys.argv[1]))["compose"], open(sys.argv[2], "w"), indent=2)' \
  "$ATTEMPT/plan.json" "$ATTEMPT/compose.new.json" || fail "could not write the new Compose file"
put_file "$ATTEMPT/compose.new.json" "$ROOT/compose.json" || fail "could not install the new Compose file"
compose config --quiet || fail "the new Compose file is not valid"
compose up -d --wait --wait-timeout 420 postgres keycloak || fail "Postgres and Keycloak did not start"
compose run --rm -T --no-deps console bun scripts/migrate-with-lock.ts || fail "the Console migrations failed"
compose exec -T postgres psql -U postgres -d console -Atc 'select created_at from drizzle.__drizzle_migrations order by created_at' \
  >"$ATTEMPT/applied-after.txt" || fail "could not read the migrations after migrating"
python3 -I -c 'import json,sys
whens = [int(e["when"]) for e in json.load(open(sys.argv[1]))["entries"]]
applied = [int(line) for line in open(sys.argv[2]).read().split()]
sys.exit(0 if applied == whens else f"the database has {len(applied)} migrations after migrating, the new image {len(whens)}")' \
  "$ATTEMPT/journal.json" "$ATTEMPT/applied-after.txt" || fail "the migrations did not all apply"
compose run --rm -T --no-deps console node node_modules/@workflow/world-postgres/bin/setup.js || fail "the workflow schema setup failed"

log "starting the new version"
set_state starting
if [ -n "$PAGES_DOMAIN" ]; then
  compose up -d --wait --wait-timeout 300 resolver s3 capture console scheduler pages proxy || fail "the services did not start"
else
  compose up -d --wait --wait-timeout 240 console scheduler proxy || fail "the services did not start"
fi
# Every container runs the image the plan says: the new Console and Pages images, the others the ones they ran before.
while IFS=$'\t' read -r service _; do
  [ -n "$service" ] || continue
  container="$(compose ps -q "$service")"
  [ -n "$container" ] || fail "$service has no container after starting"
  ran="$(docker inspect --format '{{.Image}}' "$container")"
  case "$service" in
    console | scheduler) want="$NEW_ID" ;;
    pages | capture) want="$NEW_PAGES_ID" ;;
    *) want="$(python3 -I -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]]["id"])' "$PINS" "$service")" ;;
  esac
  [ "$ran" = "$want" ] || fail "$service runs $ran, not $want"
done <"$ATTEMPT/services.tsv"
wait_for_http() {
  local url="$1" ok_codes="$2" code="" i
  for ((i = 0; i < 60; i++)); do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$ROOT/secrets/tls/ca.crt" -m 5 "$url" 2>/dev/null || true)"
    case " $ok_codes " in *" $code "*) return 0 ;; esac
    sleep 3
  done
  echo "$url answered '$code', expected one of: $ok_codes" >&2
  return 1
}
wait_for_http "https://${ADDRESS}/login" "200 302 303 307 308" || fail "the Console does not answer"
wait_for_http "https://${ADDRESS}:8443/realms/ravi/.well-known/openid-configuration" "200" || fail "the identity provider does not answer"
[ -z "$PAGES_DOMAIN" ] || wait_for_http "https://${ADDRESS}:9443/pages/" "403" || fail "the Pages storage does not answer as expected"

# -------------------------------------------------------------- the record of the new version
log "recording the new version"
set_state publishing
python3 -I - "$ATTEMPT/plan.json" "$ROOT" <<'PY' || fail "could not write the manifests of the new version"
import json, os, sys
manifest, root = json.load(open(sys.argv[1]))["manifest"], sys.argv[2]
for name in ("installation.json", "installed.json"):
    path = os.path.join(root, name)
    tmp = path + ".upgrade-tmp"
    with open(tmp, "w") as f:
        f.write(json.dumps(manifest, indent=2) + "\n")
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, os.stat(path).st_mode & 0o7777)
    os.replace(tmp, path)
fd = os.open(root, os.O_RDONLY)
os.fsync(fd)
os.close(fd)
PY
set_state "done"
log "upgraded to $IMAGE${PAGES_IMAGE:+ and $PAGES_IMAGE}"
printf '\nThe backup taken before the upgrade is %s (sha256 %s). Keep it until you are sure of the new version; the\n' "$BACKUP" "$SUM"
printf 'README (Upgrade) says how to remove it and the tags of this attempt (ravi-standalone-pin/*:%s).\n' "$ATTEMPT_ID"
