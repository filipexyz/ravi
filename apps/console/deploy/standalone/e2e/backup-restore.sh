#!/usr/bin/env bash
# Backup and restore of a running standalone installation, as root:
#
#   sudo bash deploy/standalone/e2e/backup-restore.sh <deploy/standalone dir> <root> <scratch dir> [part ...]
#
# Parts, in this order when none is given:
#   backup     seed an authority document, back up the running installation: mode 0600, the .sha256 next to it, a
#              SHA-256 for every file
#   refusals   restore.sh refuses each altered copy of the archive (e2e/alter-backup.py) and a wrong .sha256, and the
#              installation runs exactly as before: the same containers, no directory moved, no copy left
#   lock       while a backup runs, a second backup, a restore and a certificate renewal are refused, changing nothing
#   putback    a restore whose services do not start puts the previous installation back and starts it
#   restore    stop the installation, remove data/, restore: every service runs, the root is 0700 with logs/, every
#              authority document has an epoch above the highest one at backup time, and the installation before the
#              restore is kept
# The standalone-e2e workflow runs it on a fresh installation with Pages, and reads the published page after it.
set -euo pipefail

DIR="${1:?deploy/standalone directory}"
ROOT="${2:?installation root}"
SCRATCH="${3:?scratch directory}"
shift 3
PARTS=("$@")
[ "${#PARTS[@]}" -gt 0 ] || PARTS=(backup refusals lock putback restore)

PROJECT=ravi-standalone
# The scripts under test come from <deploy/standalone dir> (the unpacked bundle); the alterer lives next to this script,
# because the bundle leaves e2e/ out.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ARCHIVE="$SCRATCH/backup/ravi-standalone-backup.tar.gz"
PARENT="$(dirname "$ROOT")"
BASE="$(basename "$ROOT")"
mkdir -p "$SCRATCH/backup" "$SCRATCH/altered"
chmod 700 "$SCRATCH"

say() { printf '\n--- %s\n' "$*"; }
die() { printf 'backup-restore.sh: %s\n' "$*" >&2; exit 1; }
compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }

# Every service of compose.json runs, and none is unhealthy.
# A Docker command that fails is a failed check, never an empty answer: each one is read on its own.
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

# What a refused run must leave as it was: the containers (by id, so nothing was restarted) and the names next to the root.
state() {
  local ids
  ids="$(docker ps -q --no-trunc --filter "label=com.docker.compose.project=$PROJECT")" || die "docker ps failed"
  sort <<<"$ids"
  find "$PARENT" -maxdepth 1 \( -name "$BASE.*" -o -name ".$BASE.*" \) | sort
}

# refused <expected message> <command...>: the command fails with the message and changes nothing.
refused() {
  local want="$1" before after
  shift
  before="$(state)"
  if "$@" >"$SCRATCH/refused.txt" 2>&1; then cat "$SCRATCH/refused.txt"; die "expected a refusal: $want"; fi
  grep -qF -- "$want" "$SCRATCH/refused.txt" || { cat "$SCRATCH/refused.txt"; die "expected: $want"; }
  after="$(state)"
  [ "$before" = "$after" ] || { printf 'before:\n%s\nafter:\n%s\n' "$before" "$after"; die "a refused run changed the installation: $want"; }
  services_run || die "the services do not all run after a refused run: $want"
  echo "refused as expected: $want"
}

psql_console() { compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d console -tA "$@"; }

part_backup() {
  say "backup"
  rm -f "$ARCHIVE" "$ARCHIVE.sha256"
  # An authority document for the restore to raise: a fresh installation has none until a daemon asks for one. Seeded
  # once, for an installation named after this script; the highest epoch at backup time is what the restore must exceed.
  psql_console -q <<'SQL'
INSERT INTO local_installations (organization_id, user_id, name)
SELECT o.id, (SELECT id FROM users ORDER BY created_at LIMIT 1), 'e2e backup-restore' FROM organizations o
 WHERE NOT EXISTS (SELECT 1 FROM local_installations WHERE name = 'e2e backup-restore') ORDER BY o.created_at LIMIT 1;
INSERT INTO authority_documents (installation_id, organization_id, version, epoch, content, content_hash)
SELECT li.id, li.organization_id, nextval('authority_document_version_seq'), 1, '{}'::jsonb, 'e2e-backup-restore'
  FROM local_installations li
 WHERE li.name = 'e2e backup-restore' AND NOT EXISTS (SELECT 1 FROM authority_documents d WHERE d.installation_id = li.id);
SQL
  psql_console -c 'select max(epoch) from authority_documents' >"$SCRATCH/epoch-at-backup"
  # A file with two names (a hard link) is archived as two regular files, which restore.sh accepts.
  printf 'hard link\n' >"$ROOT/data/.backup-e2e-link-a"
  ln -f "$ROOT/data/.backup-e2e-link-a" "$ROOT/data/.backup-e2e-link-b"
  echo "authority epoch at backup: $(cat "$SCRATCH/epoch-at-backup")"
  bash "$DIR/backup.sh" --root "$ROOT/" --out "$ARCHIVE"
  [ "$(stat -c '%a' "$ARCHIVE")" = 600 ] || die "the archive is not mode 0600"
  (cd "$(dirname "$ARCHIVE")" && sha256sum -c "$(basename "$ARCHIVE").sha256") || die "the .sha256 does not match"
  tar -xzf "$ARCHIVE" -C "$SCRATCH" backup.json
  python3 -I - "$SCRATCH/backup.json" "$ROOT" <<'PY' || die "backup.json is not what restore.sh needs"
import json, sys
b = json.load(open(sys.argv[1]))
assert b["format"] == 2, b["format"]
assert b["root"] == sys.argv[2], b["root"]
assert b["contents"] == ["installation.json", "installed.json", "compose.json", "config", "secrets", "data"], b["contents"]
assert len(b["files"]) > 100, len(b["files"])
assert all(len(v) == 64 for v in b["files"].values())
assert "config/jobs.json" in b["files"] and "installed.json" in b["files"]
assert b["images"] and all(v.startswith("sha256:") for v in b["images"].values()), b["images"]
print(f"backup.json: {len(b['files'])} files, {len(b['links'])} links, {len(b['images'])} images")
PY
  services_run || die "the services do not all run after the backup"
  refused "already exists" bash "$DIR/backup.sh" --root "$ROOT" --out "$ARCHIVE"
}

part_refusals() {
  say "refusals"
  [ -f "$ARCHIVE" ] || part_backup
  local case want
  while IFS='|' read -r case want; do
    # Altered once per archive: a run of this part again (a mutant of restore.sh, say) reuses the copies.
    [ "$SCRATCH/altered/$case.tar.gz" -nt "$ARCHIVE" ] || python3 -I "$HERE/alter-backup.py" "$ARCHIVE" "$SCRATCH/altered/$case.tar.gz" "$case"
    refused "$want" bash "$DIR/restore.sh" --root "$ROOT" --from "$SCRATCH/altered/$case.tar.gz"
  done <<'EOF'
drop-data|the archive does not hold data
changed-file|do not match their SHA-256 in backup.json, first config/jobs.json
extra-file|backup.json does not list, first data/extra-file
outside-name|holds names outside the installation layout
dotdot|holds a '..' path
device|holds an entry that is not a file, a directory or a symbolic link
hardlink|holds an entry that is not a file, a directory or a symbolic link
address|the archive is for address '198.51.100.77'
image-id|the archive was made with sha256:0000
root|the archive was made from root '/opt/another-ravi'
format|the archive has format 1
EOF
  # The archive itself against the .sha256 next to it.
  cp -p "$ARCHIVE" "$SCRATCH/altered/sum.tar.gz"
  printf '%064d  sum.tar.gz\n' 0 >"$SCRATCH/altered/sum.tar.gz.sha256"
  refused "does not match $SCRATCH/altered/sum.tar.gz.sha256" bash "$DIR/restore.sh" --root "$ROOT" --from "$SCRATCH/altered/sum.tar.gz"
  rm -f "$SCRATCH/altered/sum.tar.gz.sha256"
  # Another installation named by the host record.
  # Globals and an EXIT trap: a refusal that fails must not leave the host record naming another installation.
  HOST_RECORD_FILE=/etc/ravi-standalone-root
  SAVED_HOST_RECORD="$(cat "$HOST_RECORD_FILE")"
  trap 'printf "%s\n" "$SAVED_HOST_RECORD" >"$HOST_RECORD_FILE"' EXIT
  printf '/opt/another-ravi\n' >"$HOST_RECORD_FILE"
  refused "this host's installation is /opt/another-ravi" bash "$DIR/restore.sh" --root "$ROOT" --from "$ARCHIVE"
  refused "this host's installation is /opt/another-ravi" bash "$DIR/backup.sh" --root "$ROOT" --out "$SCRATCH/altered/other.tar.gz"
  printf '%s\n' "$SAVED_HOST_RECORD" >"$HOST_RECORD_FILE"
  trap - EXIT
  # The root written with slashes is the same installation; a missing archive is refused.
  refused "is not a file" bash "$DIR/restore.sh" --root "$ROOT//" --from "$SCRATCH/does-not-exist.tar.gz"
}

part_lock() {
  say "lock"
  [ -f "$ARCHIVE" ] || part_backup
  local second="$SCRATCH/backup/second.tar.gz" pid i
  rm -f "$second" "$second.sha256" "$SCRATCH/backup/running.tar.gz" "$SCRATCH/backup/running.tar.gz.sha256"
  bash "$DIR/backup.sh" --root "$ROOT" --out "$SCRATCH/backup/running.tar.gz" >"$SCRATCH/running-backup.txt" 2>&1 &
  pid=$!
  # Wait until the running backup holds the lock: it says so when it stops the services, after taking it. Not probed with
  # flock, which would take the lock itself for an instant and could make the running backup refuse.
  for ((i = 0; i < 600; i++)); do
    grep -q '^==> stopping the services' "$SCRATCH/running-backup.txt" && break
    kill -0 "$pid" 2>/dev/null || { cat "$SCRATCH/running-backup.txt"; die "the running backup ended before it stopped the services"; }
    sleep 0.1
  done
  grep -q '^==> stopping the services' "$SCRATCH/running-backup.txt" || die "the running backup never stopped the services"
  # While it runs: the services are stopping or stopped, so only "nothing changed" by these runs is checked, by file.
  local before after
  before="$(find "$PARENT" -maxdepth 1 \( -name "$BASE.*" -o -name ".$BASE.*" \) | sort)"
  if bash "$DIR/backup.sh" --root "$ROOT" --out "$second" >"$SCRATCH/lock.txt" 2>&1; then die "a second backup ran beside the first"; fi
  grep -qF "another backup, restore or certificate renewal is running" "$SCRATCH/lock.txt" || { cat "$SCRATCH/lock.txt"; die "backup: wrong refusal"; }
  [ ! -e "$second" ] || die "the refused backup wrote $second"
  if bash "$DIR/restore.sh" --root "$ROOT" --from "$ARCHIVE" >"$SCRATCH/lock.txt" 2>&1; then die "a restore ran beside a backup"; fi
  grep -qF "another backup, restore or certificate renewal is running" "$SCRATCH/lock.txt" || { cat "$SCRATCH/lock.txt"; die "restore: wrong refusal"; }
  if bash "$DIR/renew-tls.sh" --root "$ROOT" --force >"$SCRATCH/lock.txt" 2>&1; then die "a renewal ran beside a backup"; fi
  grep -qF "another backup, restore or certificate renewal is running" "$SCRATCH/lock.txt" || { cat "$SCRATCH/lock.txt"; die "renew-tls: wrong refusal"; }
  after="$(find "$PARENT" -maxdepth 1 \( -name "$BASE.*" -o -name ".$BASE.*" \) | sort)"
  [ "$before" = "$after" ] || die "a refused run moved something next to the root"
  wait "$pid" || { cat "$SCRATCH/running-backup.txt"; die "the running backup failed"; }
  echo "refused as expected: a second backup, a restore and a renewal during a backup"
  services_run || die "the services do not all run after the backup"
  rm -f "$SCRATCH/backup/running.tar.gz" "$SCRATCH/backup/running.tar.gz.sha256"
}

part_putback() {
  say "putback"
  [ -f "$ARCHIVE" ] || part_backup
  # A file only the current installation has: after the put-back it must be the one in the root.
  local sentinel="$ROOT/config/.putback-sentinel" fake="$SCRATCH/fakebin" real before_aside
  printf 'current\n' >"$sentinel"
  real="$(command -v docker)"
  mkdir -p "$fake"
  # The restored services fail to start, once: `up` of every service (not of postgres alone, which raises the epoch).
  # shellcheck disable=SC2016 # "$@" and "$a" belong to the fake docker, not to this script.
  printf '#!/bin/sh\nfor a in "$@"; do [ "$a" = postgres ] && exec %s "$@"; done\nfor a in "$@"; do\n  if [ "$a" = up ] && [ -e %s ]; then rm -f %s; exit 1; fi\ndone\nexec %s "$@"\n' \
    "$real" "$SCRATCH/fail-up-once" "$SCRATCH/fail-up-once" "$real" >"$fake/docker"
  chmod +x "$fake/docker"
  touch "$SCRATCH/fail-up-once"
  before_aside="$(find "$PARENT" -maxdepth 1 -name "$BASE.pre-restore-*" | sort)"
  if PATH="$fake:$PATH" bash "$DIR/restore.sh" --root "$ROOT" --from "$ARCHIVE" >"$SCRATCH/putback.txt" 2>&1; then
    cat "$SCRATCH/putback.txt"; die "the restore succeeded with services that do not start"
  fi
  cat "$SCRATCH/putback.txt"
  grep -qF "the previous installation is running again" "$SCRATCH/putback.txt" || die "the put-back did not report the previous installation running"
  [ ! -e "$SCRATCH/fail-up-once" ] || die "the failing up never ran"
  [ "$(cat "$sentinel")" = current ] || die "the root is not the previous installation"
  [ "$(find "$PARENT" -maxdepth 1 -name "$BASE.pre-restore-*" | sort)" = "$before_aside" ] || die "a .pre-restore copy was left: the previous installation was not moved back"
  local failed
  failed="$(find "$PARENT" -maxdepth 1 -name "$BASE.failed-restore-*" -newer "$SCRATCH/fakebin/docker" | head -1)"
  if [ -z "$failed" ] || [ ! -e "$failed/restored-from.json" ]; then die "the restored files were not kept in a .failed-restore copy"; fi
  [ -z "$(find "$PARENT" -maxdepth 1 -name ".$BASE.restore.*")" ] || die "an extracted copy was left"
  services_run || die "the previous installation does not run after the put-back"
  # The restored Console was started before it failed: the previous database must serve an epoch above the restored one.
  local restored_max previous_min
  restored_max="$(sed -n 's/^==> authority documents raised: [0-9]*, highest epoch now \([0-9]*\)$/\1/p' "$SCRATCH/putback.txt" | head -1)"
  previous_min="$(psql_console -c 'select min(epoch) from authority_documents')"
  case "$restored_max$previous_min" in '' | *[!0-9]*) die "authority epochs not readable: restored '$restored_max', previous '$previous_min'" ;; esac
  [ "$previous_min" -gt "$restored_max" ] || die "the previous installation serves epoch $previous_min, not above the restored $restored_max"
  echo "authority epoch after the put-back: lowest $previous_min, above the restored $restored_max"
  rm -f "$sentinel"
}

part_restore() {
  say "restore"
  [ -f "$ARCHIVE" ] || part_backup
  # Lose everything the installation stores: stop it and remove data/ (Postgres, Keycloak, the store, Pages).
  compose down --remove-orphans
  rm -rf "$ROOT/data"
  local before_aside mark_before mark_after mark=/var/lib/ravi-standalone/authority-epoch-high
  before_aside="$(find "$PARENT" -maxdepth 1 -name "$BASE.pre-restore-*" | sort)"
  mark_before="$(cat "$mark" 2>/dev/null || echo 0)"
  bash "$DIR/restore.sh" --root "$ROOT" --from "$ARCHIVE" | tee "$SCRATCH/restore.txt"
  services_run || die "the restored services do not all run"
  [ "$(stat -c '%a' "$ROOT")" = 700 ] || die "the restored root is not 0700"
  if [ ! -d "$ROOT/logs" ] || [ "$(stat -c '%a' "$ROOT/logs")" != 700 ]; then die "the restored root has no logs/ with mode 0700"; fi
  [ -e "$ROOT/data" ] || die "data/ did not come back"
  if [ -f "$ROOT/data/.backup-e2e-link-a" ]; then
    cmp -s "$ROOT/data/.backup-e2e-link-a" "$ROOT/data/.backup-e2e-link-b" || die "the hard-linked file did not come back under both names"
    rm -f "$ROOT/data/.backup-e2e-link-a" "$ROOT/data/.backup-e2e-link-b"
  fi
  grep -q '^==> authority documents raised: ' "$SCRATCH/restore.txt" || die "the restore did not raise the authority epoch"
  local lowest at_backup
  lowest="$(psql_console -c 'select min(epoch) from authority_documents')"
  at_backup="$(cat "$SCRATCH/epoch-at-backup")"
  case "$lowest$at_backup" in '' | *[!0-9]*) die "authority epochs not readable: lowest '$lowest', at backup '$at_backup'" ;; esac
  [ "$lowest" -gt "$at_backup" ] || die "an authority document has epoch $lowest, not above the $at_backup it had at backup time"
  # The database before this restore was stopped (unreadable), maybe in the same minute as the put-back's restore: the
  # host high-water mark still makes this epoch higher than any an earlier restore let a Console serve.
  mark_after="$(cat "$mark")"
  if [ "$mark_after" -le "$mark_before" ] || [ "$lowest" -le "$mark_before" ]; then die "the epoch $lowest is not above the host mark $mark_before"; fi
  echo "authority epoch: lowest $lowest after the restore, highest $at_backup at backup time"
  [ "$(find "$PARENT" -maxdepth 1 -name "$BASE.pre-restore-*" | sort)" != "$before_aside" ] || die "the installation before the restore was not kept"
}

for part in "${PARTS[@]}"; do
  case "$part" in
    backup | refusals | lock | putback | restore) "part_$part" ;;
    *) die "unknown part $part" ;;
  esac
done
echo "backup-restore: ${PARTS[*]} passed"
