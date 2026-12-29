#!/usr/bin/env bash
# Backup of a running standalone installation, as root:
#
#   sudo bash deploy/standalone/e2e/backup.sh <deploy/standalone dir> <root> <scratch dir> [part ...]
#
# Parts, in this order when none is given:
#   backup     back up the running installation (given with a trailing slash): mode 0600, the .sha256 next to it, a
#              SHA-256 for every file, every service with its image and the image its container ran, a hard-linked file
#              archived under both names as regular files, and config/ and secrets/ equal to the installation's
#   refusals   backup.sh refuses an existing archive or .sha256 (also as a dangling link), a missing directory, a
#              destination inside the root, a directory others can write or root does not own, a backup.sh without
#              verify-backup.py next to it, another installation in the host record, an installation missing what its
#              profile needs, a needed file that is a link to a file outside the root, and a directory where a needed
#              file should be; each time the installation runs exactly as before (the same containers, the same start
#              times) and no archive is left
#   lock       while a backup runs, a second backup and a certificate renewal are refused, changing nothing; the lock
#              is in a directory only root can open, and an unprivileged user cannot open it
#   verify     a tar that leaves one file out: the backup reads its archive back, refuses it, keeps nothing and the
#              services run again; an archive cut before its gzip trailer, one with a file whose bytes changed and one
#              with a file added fail the check
#   stopped    a service stopped before the backup stays stopped, never started, after a backup that succeeds and
#              after one whose writing fails; the others run again
#   resume     when the services do not come back, a good archive is kept and the backup fails saying so
#   swap       another user who owns the directory above the destination renames it away while the backup runs: the
#              archive lands in the directory that was checked, nothing in the one put in its place
# The standalone-e2e workflow runs it on a fresh installation with Pages, and reads the published page after it.
set -euo pipefail

DIR="${1:?deploy/standalone directory}"
ROOT="${2:?installation root}"
SCRATCH="${3:?scratch directory}"
shift 3
PARTS=("$@")
[ "${#PARTS[@]}" -gt 0 ] || PARTS=(backup refusals lock verify stopped resume swap)

PROJECT=ravi-standalone
ARCHIVE="$SCRATCH/backup/ravi-standalone-backup.tar.gz"
HOST_RECORD_FILE=/etc/ravi-standalone-root
mkdir -p "$SCRATCH/backup" "$SCRATCH/refused"
chmod 700 "$SCRATCH"

say() { printf '\n--- %s\n' "$*"; }
die() { printf 'e2e/backup.sh: %s\n' "$*" >&2; exit 1; }
compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }
running_sorted() { compose ps --services --status running | sort; }
started_at() {
  local id
  id="$(compose ps -aq "$1")" || die "compose ps failed"
  [ -n "$id" ] || die "no container for $1"
  docker inspect --format '{{.State.StartedAt}}' "$id" || die "docker inspect failed"
}

# Every service of compose.json runs, and none is unhealthy. A Docker command that fails is a failed check, never an
# empty answer: each one is read on its own.
services_run() {
  local want have health
  want="$(compose config --services)" || { echo "compose config failed" >&2; return 1; }
  have="$(compose ps --services --status running)" || { echo "compose ps failed" >&2; return 1; }
  health="$(compose ps --format '{{.Health}}')" || { echo "compose ps failed" >&2; return 1; }
  want="$(sort <<<"$want")"
  have="$(sort <<<"$have")"
  [ -n "$want" ] || { echo "compose.json lists no service" >&2; return 1; }
  [ "$want" = "$have" ] || { echo "services: want [$want] running [$have]" >&2; return 1; }
  ! grep -q unhealthy <<<"$health"
}

# The containers by id and start time (a stop and start keeps the id, not the start time) and the files in the scratch
# directory.
state() {
  local ids
  ids="$(docker ps -q --no-trunc --filter "label=com.docker.compose.project=$PROJECT")" || die "docker ps failed"
  if [ -n "$ids" ]; then
    local -a list
    readarray -t list <<<"$ids"
    docker inspect --format '{{.Id}} {{.State.StartedAt}}' "${list[@]}" | sort || die "docker inspect failed"
  fi
  find "$SCRATCH/refused" -type f | sort
}

# refused <expected message> <command...>: the command fails with the message and changes nothing.
refused() {
  local want="$1" before after
  shift
  before="$(state)"
  if "$@" >"$SCRATCH/refused.txt" 2>&1; then cat "$SCRATCH/refused.txt"; die "expected a refusal: $want"; fi
  grep -qF -- "$want" "$SCRATCH/refused.txt" || { cat "$SCRATCH/refused.txt"; die "expected: $want"; }
  if grep -q '^==> stopping the services' "$SCRATCH/refused.txt"; then cat "$SCRATCH/refused.txt"; die "refused only after stopping the services: $want"; fi
  after="$(state)"
  [ "$before" = "$after" ] || { printf 'before:\n%s\nafter:\n%s\n' "$before" "$after"; die "a refused run changed the installation: $want"; }
  services_run || die "the services do not all run after a refused run: $want"
  echo "refused as expected: $want"
}

part_backup() {
  say "backup"
  rm -f "$ARCHIVE" "$ARCHIVE.sha256"
  # A file with two names (a hard link) is archived under both, as regular files.
  printf 'hard link\n' >"$ROOT/data/.backup-e2e-link-a"
  ln -f "$ROOT/data/.backup-e2e-link-a" "$ROOT/data/.backup-e2e-link-b"
  bash "$DIR/backup.sh" --root "$ROOT/" --out "$ARCHIVE" | tee "$SCRATCH/backup.txt"
  rm -f "$ROOT/data/.backup-e2e-link-a" "$ROOT/data/.backup-e2e-link-b"
  grep -q '^==> checking the archive against backup.json' "$SCRATCH/backup.txt" || die "the backup did not check its archive"
  [ "$(stat -c '%a' "$ARCHIVE")" = 600 ] || die "the archive is not mode 0600"
  (cd "$(dirname "$ARCHIVE")" && sha256sum -c "$(basename "$ARCHIVE").sha256") || die "the .sha256 does not match"
  tar -tvzf "$ARCHIVE" >"$SCRATCH/listing"
  for name in data/.backup-e2e-link-a data/.backup-e2e-link-b; do
    grep -Eq "^-.* ${name//./\\.}\$" "$SCRATCH/listing" || die "$name is not a regular file in the archive"
  done
  rm -rf "$SCRATCH/extracted"
  mkdir -m 700 "$SCRATCH/extracted"
  tar -xzf "$ARCHIVE" -C "$SCRATCH/extracted" backup.json config secrets
  # config/ and secrets/ do not change while the services run: the archive holds them as they are.
  # -q: names only, never the contents of secrets/ in the evidence.
  diff -rq "$ROOT/config" "$SCRATCH/extracted/config" || die "config/ in the archive differs from the installation"
  diff -rq "$ROOT/secrets" "$SCRATCH/extracted/secrets" || die "secrets/ in the archive differs from the installation"
  python3 -I - "$SCRATCH/extracted/backup.json" "$ROOT" "$ROOT/compose.json" <<'PY' || die "backup.json is not what was promised"
import json, sys
b = json.load(open(sys.argv[1]))
compose = json.load(open(sys.argv[3]))
assert b["format"] == 2, b["format"]
assert b["root"] == sys.argv[2], b["root"]
assert b["contents"] == ["installation.json", "installed.json", "compose.json", "config", "secrets", "data"], b["contents"]
assert len(b["files"]) > 100, len(b["files"])
assert all(len(v) == 64 for v in b["files"].values())
for name in ("config/jobs.json", "installed.json", "secrets/console.env", "data/postgres/PG_VERSION", "data/pages/runtime.sqlite"):
    assert name in b["files"], name
assert b["files"]["data/.backup-e2e-link-a"] == b["files"]["data/.backup-e2e-link-b"]
assert sorted(b["services"]) == sorted(compose["services"]), (sorted(b["services"]), sorted(compose["services"]))
for name, entry in b["services"].items():
    assert entry["image"] == compose["services"][name]["image"], name
    assert entry["imageId"].startswith("sha256:"), name
    # Every service runs: its container ran the image its reference names here.
    assert entry["containerImageId"] == entry["imageId"], (name, entry)
print(f"backup.json: {len(b['files'])} files, {len(b['links'])} links, {len(b['services'])} services")
PY
  services_run || die "the services do not all run after the backup"
}

# A root with only what backup.sh reads before anything stops, for the refusals that must not touch the installation.
fake_root() {
  local fake="$SCRATCH/fake-root"
  rm -rf "$fake"
  mkdir -p "$fake/config" "$fake/secrets/tls" "$fake/data/postgres" "$fake/data/keycloak" "$fake/data/pages" "$fake/data/s3"
  cp "$ROOT/installation.json" "$ROOT/installed.json" "$ROOT/compose.json" "$fake/"
  printf 'RAVI_AUTHORITY_SIGNING_KEY="test"\n' >"$fake/secrets/console.env"
  for file in secrets/postgres.env secrets/keycloak.env secrets/tls/ca.crt data/postgres/PG_VERSION data/pages/runtime.sqlite secrets/pages.env secrets/s3.env; do
    : >"$fake/$file"
  done
  printf '%s' "$fake"
}

part_refusals() {
  say "refusals"
  local out="$SCRATCH/refused/archive.tar.gz" fake
  : >"$out"
  refused "$out already exists" bash "$DIR/backup.sh" --root "$ROOT" --out "$out"
  rm -f "$out"
  : >"$out.sha256"
  refused "$out.sha256 already exists" bash "$DIR/backup.sh" --root "$ROOT" --out "$out"
  rm -f "$out.sha256"
  # A dangling link where the archive or the .sha256 will go: root must not write through it.
  ln -s "$SCRATCH/refused/nowhere" "$out"
  refused "$out already exists" bash "$DIR/backup.sh" --root "$ROOT" --out "$out"
  [ ! -e "$SCRATCH/refused/nowhere" ] || die "the backup wrote through a link"
  rm -f "$out"
  ln -s "$SCRATCH/refused/nowhere" "$out.sha256"
  refused "$out.sha256 already exists" bash "$DIR/backup.sh" --root "$ROOT" --out "$out"
  [ ! -e "$SCRATCH/refused/nowhere" ] || die "the backup wrote through a link"
  rm -f "$out.sha256"
  refused "does not exist" bash "$DIR/backup.sh" --root "$ROOT" --out "$SCRATCH/refused/missing/archive.tar.gz"
  refused "--out must be outside" bash "$DIR/backup.sh" --root "$ROOT" --out "$ROOT/config/archive.tar.gz"
  # A destination directory another user can write: a name there could be swapped for a link while root writes.
  mkdir -p "$SCRATCH/refused/open"
  chmod 0777 "$SCRATCH/refused/open"
  refused "can be written by users other than root" bash "$DIR/backup.sh" --root "$ROOT" --out "$SCRATCH/refused/open/archive.tar.gz"
  chmod 1777 "$SCRATCH/refused/open"
  refused "can be written by users other than root" bash "$DIR/backup.sh" --root "$ROOT" --out "$SCRATCH/refused/open/archive.tar.gz"
  chown nobody "$SCRATCH/refused/open"
  chmod 0700 "$SCRATCH/refused/open"
  refused "is not owned by root" bash "$DIR/backup.sh" --root "$ROOT" --out "$SCRATCH/refused/open/archive.tar.gz"
  rm -rf "$SCRATCH/refused/open"
  [ ! -e "$ROOT/config/archive.tar.gz" ] || die "an archive was written inside the installation"
  # backup.sh copied away from the bundle: the check it reads the archive back with is missing, found before anything stops.
  rm -rf "$SCRATCH/alone"
  mkdir -p "$SCRATCH/alone"
  cp "$DIR/backup.sh" "$SCRATCH/alone/"
  refused "verify-backup.py, which reads the archive back, is missing" bash "$SCRATCH/alone/backup.sh" --root "$ROOT" --out "$out"
  rm -rf "$SCRATCH/alone"
  # Globals and an EXIT trap: a refusal that fails must not leave the host record naming another installation.
  SAVED_HOST_RECORD="$(cat "$HOST_RECORD_FILE")"
  trap 'printf "%s\n" "$SAVED_HOST_RECORD" >"$HOST_RECORD_FILE"' EXIT
  printf '/opt/another-ravi\n' >"$HOST_RECORD_FILE"
  refused "this host's installation is /opt/another-ravi" bash "$DIR/backup.sh" --root "$ROOT" --out "$out"
  # What the profile needs, one item missing at a time, on a root the host record names for the moment.
  fake="$(fake_root)"
  printf '%s\n' "$fake" >"$HOST_RECORD_FILE"
  rm "$fake/data/pages/runtime.sqlite"
  refused "$fake/data/pages/runtime.sqlite is missing; this installation needs it" bash "$DIR/backup.sh" --root "$fake" --out "$out"
  : >"$fake/data/pages/runtime.sqlite"
  rm "$fake/data/postgres/PG_VERSION"
  refused "$fake/data/postgres/PG_VERSION is missing; this installation needs it" bash "$DIR/backup.sh" --root "$fake" --out "$out"
  : >"$fake/data/postgres/PG_VERSION"
  : >"$fake/secrets/console.env"
  refused "holds no RAVI_AUTHORITY_SIGNING_KEY" bash "$DIR/backup.sh" --root "$fake" --out "$out"
  # The signing key in a file outside the root, reached by a link: the check would read it and the archive hold only the link.
  printf 'RAVI_AUTHORITY_SIGNING_KEY="test"\n' >"$SCRATCH/outside.env"
  rm "$fake/secrets/console.env"
  ln -s "$SCRATCH/outside.env" "$fake/secrets/console.env"
  refused "$fake/secrets/console.env is a symbolic link" bash "$DIR/backup.sh" --root "$fake" --out "$out"
  rm "$fake/secrets/console.env" "$SCRATCH/outside.env"
  printf 'RAVI_AUTHORITY_SIGNING_KEY="test"\n' >"$fake/secrets/console.env"
  # A directory where a needed file should be.
  rm "$fake/data/pages/runtime.sqlite"
  mkdir "$fake/data/pages/runtime.sqlite"
  refused "$fake/data/pages/runtime.sqlite is not a regular file" bash "$DIR/backup.sh" --root "$fake" --out "$out"
  rmdir "$fake/data/pages/runtime.sqlite"
  printf '%s\n' "$SAVED_HOST_RECORD" >"$HOST_RECORD_FILE"
  trap - EXIT
  rm -rf "$fake"
}

part_lock() {
  say "lock"
  local running="$SCRATCH/backup/running.tar.gz" second="$SCRATCH/refused/second.tar.gz" pid i
  rm -f "$running" "$running.sha256" "$second" "$second.sha256"
  bash "$DIR/backup.sh" --root "$ROOT" --out "$running" >"$SCRATCH/running-backup.txt" 2>&1 &
  pid=$!
  # The running backup says it stops the services after taking the lock. Not probed with flock, which would take the
  # lock itself for an instant and could make the running backup refuse.
  for ((i = 0; i < 600; i++)); do
    grep -q '^==> stopping the services' "$SCRATCH/running-backup.txt" && break
    kill -0 "$pid" 2>/dev/null || { cat "$SCRATCH/running-backup.txt"; die "the running backup ended before it stopped the services"; }
    sleep 0.1
  done
  grep -q '^==> stopping the services' "$SCRATCH/running-backup.txt" || die "the running backup never stopped the services"
  if bash "$DIR/backup.sh" --root "$ROOT" --out "$second" >"$SCRATCH/lock.txt" 2>&1; then die "a second backup ran beside the first"; fi
  grep -qF "another backup, certificate renewal or upgrade is running" "$SCRATCH/lock.txt" || { cat "$SCRATCH/lock.txt"; die "backup: wrong refusal"; }
  [ ! -e "$second" ] || die "the refused backup wrote $second"
  if bash "$DIR/renew-tls.sh" --root "$ROOT" --force >"$SCRATCH/lock.txt" 2>&1; then die "a renewal ran beside a backup"; fi
  grep -qF "another backup, certificate renewal or upgrade is running" "$SCRATCH/lock.txt" || { cat "$SCRATCH/lock.txt"; die "renew-tls: wrong refusal"; }
  wait "$pid" || { cat "$SCRATCH/running-backup.txt"; die "the running backup failed"; }
  # The lock is in a directory only root can open: another user cannot open it, so cannot hold it.
  [ "$(stat -c '%u %a' /run/ravi-standalone)" = "0 700" ] || die "the lock directory is not root's own 0700 directory"
  [ -f /run/ravi-standalone/lock ] || die "the backup took no lock in /run/ravi-standalone"
  if runuser -u nobody -- sh -c 'exec 9</run/ravi-standalone/lock' 2>/dev/null; then die "an unprivileged user opened the host lock"; fi
  echo "refused as expected: an unprivileged user cannot open the host lock"
  echo "refused as expected: a second backup and a renewal during a backup"
  services_run || die "the services do not all run after the backup"
  rm -f "$running" "$running.sha256"
}

part_verify() {
  say "verify"
  local out="$SCRATCH/refused/short.tar.gz" fake="$SCRATCH/fakebin" real
  real="$(command -v tar)"
  mkdir -p "$fake"
  # A tar that leaves config/jobs.json out when it writes an archive: the archive no longer matches backup.json.
  # shellcheck disable=SC2016 # "$@" and "$a" belong to the fake tar, not to this script.
  printf '#!/bin/sh\nfor a in "$@"; do case "$a" in -c*) exec %s --exclude=config/jobs.json "$@" ;; esac; done\nexec %s "$@"\n' \
    "$real" "$real" >"$fake/tar"
  chmod +x "$fake/tar"
  if PATH="$fake:$PATH" bash "$DIR/backup.sh" --root "$ROOT" --out "$out" >"$SCRATCH/verify.txt" 2>&1; then
    cat "$SCRATCH/verify.txt"; die "a backup missing config/jobs.json was kept"
  fi
  grep -qF "first config/jobs.json" "$SCRATCH/verify.txt" || { cat "$SCRATCH/verify.txt"; die "the check did not name the missing file"; }
  grep -qF "nothing was kept at $out" "$SCRATCH/verify.txt" || { cat "$SCRATCH/verify.txt"; die "the refusal did not say nothing was kept"; }
  if [ -e "$out" ] || [ -e "$out.sha256" ]; then die "a refused backup left $out"; fi
  [ -z "$(find "$SCRATCH/refused" -name '.ravi-standalone-backup*')" ] || die "a temporary file was left"
  services_run || die "the services do not all run after a refused backup"
  echo "refused as expected: an archive that does not match backup.json"
  # An archive cut before its gzip trailer: the tar part reads whole, the stream does not.
  [ -f "$ARCHIVE" ] || part_backup
  tar -xzf "$ARCHIVE" -C "$SCRATCH" backup.json
  head -c "$(($(stat -c %s "$ARCHIVE") - 4))" "$ARCHIVE" >"$SCRATCH/cut.tar.gz"
  if python3 -I "$DIR/verify-backup.py" "$SCRATCH/cut.tar.gz" "$SCRATCH/backup.json" >"$SCRATCH/cut.txt" 2>&1; then
    cat "$SCRATCH/cut.txt"; die "an archive cut before its gzip trailer passed the check"
  fi
  grep -qF "not a complete gzip stream" "$SCRATCH/cut.txt" || { cat "$SCRATCH/cut.txt"; die "the cut archive was refused for another reason"; }
  python3 -I "$DIR/verify-backup.py" "$ARCHIVE" "$SCRATCH/backup.json" >/dev/null || die "the whole archive did not pass the check"
  echo "refused as expected: an archive cut before its gzip trailer"
  # The same archive, with the same backup.json inside, rewritten with one file's bytes changed, and with one file added:
  # the check compares every file's SHA-256 and the set of names, not the names alone.
  python3 -I - "$ARCHIVE" "$SCRATCH/changed.tar.gz" "$SCRATCH/extra.tar.gz" <<'PY' || die "could not rewrite the archive"
import io, sys, tarfile
src, changed, extra = sys.argv[1:]
def rewrite(dst, change, add):
    seen = False
    with tarfile.open(src, "r:gz") as tin, tarfile.open(dst, "w:gz") as tout:
        for member in tin:
            data = tin.extractfile(member).read() if member.isfile() else None
            if change and member.isfile() and member.name.removeprefix("./") == "config/jobs.json":
                data, seen = data + b" ", True
                member.size = len(data)
            tout.addfile(member, io.BytesIO(data) if data is not None else None)
        if add:
            info = tarfile.TarInfo("config/extra-e2e")
            info.size = 1
            tout.addfile(info, io.BytesIO(b"x"))
            seen = True
    assert seen, dst
rewrite(changed, True, False)
rewrite(extra, False, True)
PY
  if python3 -I "$DIR/verify-backup.py" "$SCRATCH/changed.tar.gz" "$SCRATCH/backup.json" >"$SCRATCH/changed.txt" 2>&1; then
    cat "$SCRATCH/changed.txt"; die "an archive with a file whose bytes changed passed the check"
  fi
  grep -qF "1 changed, first config/jobs.json" "$SCRATCH/changed.txt" || { cat "$SCRATCH/changed.txt"; die "the changed file was refused for another reason"; }
  echo "refused as expected: an archive with a file whose bytes changed"
  if python3 -I "$DIR/verify-backup.py" "$SCRATCH/extra.tar.gz" "$SCRATCH/backup.json" >"$SCRATCH/extra.txt" 2>&1; then
    cat "$SCRATCH/extra.txt"; die "an archive with a file added passed the check"
  fi
  grep -qF "1 extra, 0 changed, first config/extra-e2e" "$SCRATCH/extra.txt" || { cat "$SCRATCH/extra.txt"; die "the added file was refused for another reason"; }
  echo "refused as expected: an archive with a file added"
  rm -f "$SCRATCH/changed.tar.gz" "$SCRATCH/extra.tar.gz"
}

# A leaf service (nothing depends on it) stopped by the operator before the backup.
STOPPED_SERVICE=scheduler

part_stopped() {
  say "stopped"
  local out="$SCRATCH/backup/stopped.tar.gz" fake="$SCRATCH/failbin" real want before
  rm -f "$out" "$out.sha256"
  compose stop "$STOPPED_SERVICE"
  want="$(running_sorted)" || die "compose ps failed"
  if grep -qx "$STOPPED_SERVICE" <<<"$want"; then die "$STOPPED_SERVICE still runs after compose stop"; fi
  before="$(started_at "$STOPPED_SERVICE")"
  bash "$DIR/backup.sh" --root "$ROOT" --out "$out" | tee "$SCRATCH/stopped.txt"
  [ -f "$out" ] || die "the backup with a stopped service kept no archive"
  [ "$(running_sorted)" = "$want" ] || die "after the backup the running services are [$(running_sorted | tr '\n' ' ')], before [$(tr '\n' ' ' <<<"$want")]"
  [ "$(started_at "$STOPPED_SERVICE")" = "$before" ] || die "the backup started $STOPPED_SERVICE, which was stopped"
  echo "as expected: $STOPPED_SERVICE stayed stopped after a backup"
  rm -f "$out" "$out.sha256"
  # Writing fails while the services are stopped: the trap brings back only those that ran.
  real="$(command -v tar)"
  mkdir -p "$fake"
  # shellcheck disable=SC2016 # "$@" and "$a" belong to the fake tar, not to this script.
  printf '#!/bin/sh\nfor a in "$@"; do case "$a" in -c*) echo "fake tar: no space left" >&2; exit 2 ;; esac; done\nexec %s "$@"\n' \
    "$real" >"$fake/tar"
  chmod +x "$fake/tar"
  if PATH="$fake:$PATH" bash "$DIR/backup.sh" --root "$ROOT" --out "$out" >"$SCRATCH/stopped-fail.txt" 2>&1; then
    cat "$SCRATCH/stopped-fail.txt"; die "a backup whose writing failed said it was done"
  fi
  grep -q '^==> stopping the services' "$SCRATCH/stopped-fail.txt" || { cat "$SCRATCH/stopped-fail.txt"; die "the failing backup did not reach the write"; }
  grep -qF "fake tar: no space left" "$SCRATCH/stopped-fail.txt" || { cat "$SCRATCH/stopped-fail.txt"; die "the backup failed for another reason"; }
  if [ -e "$out" ] || [ -e "$out.sha256" ]; then die "a backup whose writing failed left $out"; fi
  [ -z "$(find "$SCRATCH/backup" -name '.ravi-standalone-backup*')" ] || die "a temporary file was left"
  [ "$(running_sorted)" = "$want" ] || die "after a failed write the running services are [$(running_sorted | tr '\n' ' ')], before [$(tr '\n' ' ' <<<"$want")]"
  [ "$(started_at "$STOPPED_SERVICE")" = "$before" ] || die "the failed backup started $STOPPED_SERVICE, which was stopped"
  echo "as expected: $STOPPED_SERVICE stayed stopped after a backup whose writing failed"
  compose up -d --wait --wait-timeout 420 "$STOPPED_SERVICE"
  services_run || die "the services do not all run after $STOPPED_SERVICE started again"
}

part_resume() {
  say "resume"
  local out="$SCRATCH/backup/resume.tar.gz" fake="$SCRATCH/upfails" real
  rm -f "$out" "$out.sha256"
  real="$(command -v docker)"
  mkdir -p "$fake"
  # A docker whose compose up fails: the services do not come back after the archive is written.
  # shellcheck disable=SC2016 # "$@" and "$a" belong to the fake docker, not to this script.
  printf '#!/bin/sh\nfor a in "$@"; do if [ "$a" = up ]; then echo "fake docker: up failed" >&2; exit 1; fi; done\nexec %s "$@"\n' \
    "$real" >"$fake/docker"
  chmod +x "$fake/docker"
  if PATH="$fake:$PATH" bash "$DIR/backup.sh" --root "$ROOT" --out "$out" >"$SCRATCH/resume.txt" 2>&1; then
    cat "$SCRATCH/resume.txt"; die "a backup whose services did not come back said all was well"
  fi
  grep -qF "the backup is good and kept at $out" "$SCRATCH/resume.txt" || { cat "$SCRATCH/resume.txt"; die "the failure did not say the backup is good"; }
  [ -f "$out" ] || die "the good archive was not kept"
  (cd "$(dirname "$out")" && sha256sum -c "$(basename "$out").sha256") || die "the kept archive does not match its .sha256"
  compose up -d --wait --wait-timeout 420
  services_run || die "the services do not all run again"
  echo "as expected: a good archive kept when the services did not come back"
  rm -f "$out" "$out.sha256"
}

part_swap() {
  say "swap"
  local parent pid i
  parent="$(mktemp -d /tmp/ravi-backup-swap.XXXXXX)"
  chown nobody "$parent"
  chmod 0755 "$parent"
  install -d -m 0755 "$parent/out"
  bash "$DIR/backup.sh" --root "$ROOT" --out "$parent/out/archive.tar.gz" >"$SCRATCH/swap.txt" 2>&1 &
  pid=$!
  for ((i = 0; i < 600; i++)); do
    grep -q '^==> stopping the services' "$SCRATCH/swap.txt" && break
    kill -0 "$pid" 2>/dev/null || { cat "$SCRATCH/swap.txt"; die "the backup ended before it stopped the services"; }
    sleep 0.1
  done
  grep -q '^==> stopping the services' "$SCRATCH/swap.txt" || die "the backup never stopped the services"
  # The owner of the parent puts a directory of its own in place of the one that was checked, with files of its own
  # under the names of the temporaries, open to it.
  # shellcheck disable=SC2016 # "$1" belongs to the inner shell.
  runuser -u nobody -- sh -c 'mv "$1/out" "$1/checked" && mkdir "$1/out" && for f in "$1"/checked/.ravi-standalone-backup*; do : >"$1/out/${f##*/}" && chmod 666 "$1/out/${f##*/}"; done' sh "$parent" \
    || die "nobody could not swap the directory"
  [ -n "$(ls -A "$parent/out")" ] || die "no temporary was planted"
  wait "$pid" || { cat "$SCRATCH/swap.txt"; die "the backup failed"; }
  [ -f "$parent/checked/archive.tar.gz" ] || die "the archive is not in the directory that was checked"
  # Root's own file: never one another user planted and keeps open.
  [ "$(stat -c '%u %a' "$parent/checked/archive.tar.gz")" = "0 600" ] || die "the archive is not root's own 0600 file"
  (cd "$parent/checked" && sha256sum -c archive.tar.gz.sha256) || die "the archive does not match its .sha256"
  [ -z "$(find "$parent/out" -mindepth 1 \( ! -type f -o -size +0 -o -name 'archive.tar.gz*' \))" ] \
    || { ls -la "$parent/out"; die "root wrote into the directory another user put in its place"; }
  echo "as expected: the archive landed in the directory that was checked"
  rm -rf "$parent"
  services_run || die "the services do not all run after the backup"
}

for part in "${PARTS[@]}"; do
  case "$part" in
    backup | refusals | lock | verify | stopped | resume | swap) "part_$part" ;;
    *) die "unknown part $part" ;;
  esac
done
echo "e2e/backup.sh: ${PARTS[*]} passed"
