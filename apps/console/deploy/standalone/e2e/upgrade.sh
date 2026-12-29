#!/usr/bin/env bash
# The upgrade, end to end, on the installation the workflow built (run as root, after e2e/backup.sh):
#
#   sudo bash deploy/standalone/e2e/upgrade.sh <bundle>/deploy/standalone <root> <work dir>
#
# The new version is a Console image derived from the installed one with one more migration (a table and a row), and the
# Pages image under a new tag (same id). What it proves is listed in the README, Upgrade, "What the end-to-end workflow
# proves"; the README's blocks run as written (only the attempt is filled in), each from the bundle.
set -euo pipefail

BUNDLE="${1:?usage: upgrade.sh <bundle>/deploy/standalone <root> <work dir>}"
ROOT="${2:?root}"
WORK="${3:?work dir}"
PROJECT=ravi-standalone
UPGRADES=/var/lib/ravi-standalone/upgrade
README="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/README.md"

compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }
fail() { printf 'e2e/upgrade.sh: %s\n' "$*" >&2; exit 1; }
step() { printf '\n=== %s\n' "$*"; }
json() { python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."):
    d = d[k] if not isinstance(d, list) else d[int(k)]
print(d if not isinstance(d, (dict, list)) else json.dumps(d))' "$1" "$2"; }
# containers: every container of the installation, its id, image and start time, one line each, sorted.
containers() {
  docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '{{.ID}}' | sort \
    | while read -r id; do docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.Id}} {{.Image}} {{.State.Status}} {{.State.StartedAt}}' "$id"; done | sort
}
running() { docker ps -q --filter "label=com.docker.compose.project=$PROJECT"; }
# none_running <what>: Docker answered, and no container of the installation runs.
none_running() {
  local left
  left="$(running)" || fail "Docker did not list the containers ($1)"
  [ -z "$left" ] || fail "containers of the installation run $1: $(tr '\n' ' ' <<<"$left")"
}
# attempt_of <output>: the attempt upgrade.sh said it created ("==> attempt <dir>").
attempt_of() {
  local dir
  dir="$(sed -n 's/^==> attempt //p' "$1")"
  if [ -z "$dir" ] || [ "$(printf '%s\n' "$dir" | wc -l)" -ne 1 ] || [ ! -d "$dir" ]; then fail "no single attempt in $1"; fi
  printf '%s\n' "$dir"
}
login_code() {
  curl -sS -o /dev/null -w '%{http_code}' --cacert "$ROOT/secrets/tls/ca.crt" -m 10 "https://$(json "$ROOT/installed.json" address)/login" || true
}
pins_left() { docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -F ":$1" | grep -c '^ravi-standalone-pin/' || true; }

install -d -m 0700 "$WORK"
A_CONSOLE="$(json "$ROOT/installed.json" consoleImage)"
A_PAGES="$(json "$ROOT/installed.json" pages.image)"
A_ID="$(docker image inspect --format '{{.Id}}' "$A_CONSOLE")"
A_PAGES_ID="$(docker image inspect --format '{{.Id}}' "$A_PAGES")"
echo "installed: $A_CONSOLE ($A_ID), $A_PAGES ($A_PAGES_ID)"
stat -c '%a %U %n' "$ROOT" "$ROOT/secrets" "$ROOT/secrets/tls" "$ROOT/data" "$ROOT"/secrets/tls/* "$ROOT/config"

# derive <tag> <journal file> <sql file or empty>: a Console image from the installed one, with that journal and migration.
derive() {
  local tag="$1" journal="$2" sql="$3" box
  box="$(docker create --network none "$A_ID")"
  docker cp "$journal" "$box:/app/drizzle/meta/_journal.json"
  [ -z "$sql" ] || docker cp "$sql" "$box:/app/drizzle/$(basename "$sql")"
  docker commit "$box" "$tag" >/dev/null
  docker rm "$box" >/dev/null
}
docker run --rm --network none --entrypoint cat "$A_ID" /app/drizzle/meta/_journal.json >"$WORK/journal-a.json"
cat >"$WORK/9990_upgrade_e2e_marker.sql" <<'SQL'
CREATE TABLE "upgrade_e2e_marker" ("id" integer PRIMARY KEY NOT NULL, "note" text NOT NULL);
--> statement-breakpoint
INSERT INTO "upgrade_e2e_marker" ("id", "note") VALUES (1, 'upgraded');
SQL
python3 -I - "$WORK/journal-a.json" "$WORK/journal-b.json" "$WORK/journal-bad.json" <<'PY'
import json, sys
a = json.load(open(sys.argv[1]))
last = a["entries"][-1]
b = dict(a, entries=a["entries"] + [{"idx": last["idx"] + 1, "version": last["version"], "when": last["when"] + 1000,
                                       "tag": "9990_upgrade_e2e_marker", "breakpoints": True}])
json.dump(b, open(sys.argv[2], "w"), indent=2)
bad = json.loads(json.dumps(a))
bad["entries"][0]["when"] += 1
json.dump(bad, open(sys.argv[3], "w"), indent=2)
PY
derive ravi-console:e2e-b "$WORK/journal-b.json" "$WORK/9990_upgrade_e2e_marker.sql"
derive ravi-console:e2e-bad "$WORK/journal-bad.json" ""
docker tag "$A_PAGES_ID" ravi-pages:e2e-b
docker save ravi-console:e2e-b | gzip >"$WORK/console-b.tar.gz"
# The refused image ships under the installed Console tag, as a new version may: loading it moves that tag, and the
# refusal must point it back at the installed image.
docker tag ravi-console:e2e-bad "$A_CONSOLE"
docker save "$A_CONSOLE" | gzip >"$WORK/console-bad.tar.gz"
docker tag "$A_ID" "$A_CONSOLE"
BAD_ID="$(docker image inspect --format '{{.Id}}' ravi-console:e2e-bad)"
docker rmi ravi-console:e2e-b ravi-console:e2e-bad >/dev/null
B_ID="$(docker load -i "$WORK/console-b.tar.gz" | sed -n 's/^Loaded image: //p' | head -n 1 | xargs docker image inspect --format '{{.Id}}')"
docker rmi ravi-console:e2e-b >/dev/null
[ "$B_ID" != "$A_ID" ] || fail "the derived image has the installed image's id"

# shim <name> <body>: a directory with a docker stand-in that runs <body> (sh) and otherwise the real docker.
REAL_DOCKER="$(command -v docker)"
shim() {
  mkdir -p "$WORK/$1"
  { printf '#!/bin/sh\n'; printf '%s\n' "$2"; printf 'exec %s "$@"\n' "$REAL_DOCKER"; } >"$WORK/$1/docker"
  chmod 0755 "$WORK/$1/docker"
  printf '%s' "$WORK/$1"
}
# upgrade <output> <console archive> [PATH prefix]: upgrade.sh's status, its output in <output>.
upgrade() {
  local out="$1" tar="$2" prefix="${3:-}" status
  set +e
  PATH="${prefix:+$prefix:}$PATH" "$BUNDLE/upgrade.sh" --root "$ROOT" --image-tar "$tar" --pages-image ravi-pages:e2e-b >"$out" 2>&1
  status=$?
  set -e
  cat "$out"
  return "$status"
}
# block <heading> <attempt> <file>: the README's code block under "### <heading>", with only the attempt filled in.
block() {
  awk -v h="### $1" '$0==h{f=1;next} f&&/^```$/{n++; if(n==2) exit; next} f&&n==1' "$README" >"$3"
  grep -q '^A=/var/lib/ravi-standalone/upgrade/<attempt>$' "$3" || fail "the README's \"$1\" does not set A"
  sed -i "s|^A=.*|A=$2|" "$3"
}
# run_block <heading> <attempt> <log> [bundle root] [PATH prefix]: its status, run from the bundle.
run_block() {
  local file dir="${4:-$BUNDLE/../..}" prefix="${5:-}" status
  file="$(mktemp "$WORK/block.XXXXXX")"
  block "$1" "$2" "$file"
  set +e
  (cd "$dir" && PATH="${prefix:+$prefix:}$PATH" bash -x "$file") >"$3" 2>&1
  status=$?
  set -e
  tail -n 40 "$3"
  return "$status"
}
# unchanged <what>: the containers and the manifests are as before the refusals.
unchanged() {
  containers >"$WORK/containers-now.txt"
  diff -u "$WORK/containers-before.txt" "$WORK/containers-now.txt" || fail "the containers changed after $1"
  sha256sum -c --quiet "$WORK/manifests-before.sha256" || fail "compose.json or a manifest changed after $1"
}
psql_root() { compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d console -Atc "$1"; }
started() { docker inspect --format '{{.State.StartedAt}}' "$(compose ps -aq "$1")"; }
# shellcheck disable=SC2016 # expanded by the stand-in
LISTING_FAILS='[ "$1 $2 $3 $4" = "ps -q --filter label=com.docker.compose.project=ravi-standalone" ] && [ $# -eq 4 ] && { echo "e2e: the listing fails on purpose" >&2; exit 1; }'

# ------------------------------------------------------------------------------------------------ 1. refusals before the stop
step "1. refusals before the stop leave the installation unchanged"
containers >"$WORK/containers-before.txt"
sha256sum "$ROOT/compose.json" "$ROOT/installed.json" "$ROOT/installation.json" "$ROOT/secrets/console.env" >"$WORK/manifests-before.sha256"

# installation.json a symbolic link (the same content): what the backup would refuse after the stop is refused here.
cp -p "$ROOT/installation.json" "$WORK/installation.json"
ln -sf installed.json "$ROOT/installation.json"
if upgrade "$WORK/refused-link.txt" "$WORK/console-b.tar.gz"; then fail "upgrade.sh accepted a manifest that is a link"; fi
grep -q 'installation.json is a symbolic link' "$WORK/refused-link.txt" || fail "the refusal does not name the link"
rm "$ROOT/installation.json"
cp -p "$WORK/installation.json" "$ROOT/installation.json"
[ "$(cat "$(attempt_of "$WORK/refused-link.txt")/state")" = refused ] || fail "the attempt of the link is not refused"
unchanged "a link refused"

# A signing key without a value.
cp -p "$ROOT/secrets/console.env" "$WORK/console.env"
sed -i 's/^RAVI_AUTHORITY_SIGNING_KEY=.*/RAVI_AUTHORITY_SIGNING_KEY=""/' "$ROOT/secrets/console.env"
if upgrade "$WORK/refused-key.txt" "$WORK/console-b.tar.gz"; then fail "upgrade.sh accepted a signing key without a value"; fi
grep -q 'holds no RAVI_AUTHORITY_SIGNING_KEY' "$WORK/refused-key.txt" || fail "the refusal does not name the key"
cp -p "$WORK/console.env" "$ROOT/secrets/console.env"
unchanged "an empty key refused"

# A new image whose migrations do not extend the database's, under the installed tag, when pointing the tag back fails.
TAG_FAILS="$(shim tagfails "[ \"\$1 \$2 \$3\" = \"tag $A_ID $A_CONSOLE\" ] && { echo 'e2e: the tag fails on purpose' >&2; exit 1; }")"
if upgrade "$WORK/refused-tag.txt" "$WORK/console-bad.tar.gz" "$TAG_FAILS"; then fail "upgrade.sh accepted an image whose migrations do not extend the database's"; fi
ATTEMPT="$(attempt_of "$WORK/refused-tag.txt")"
[ "$(cat "$ATTEMPT/state")" = "refused:tags-pending" ] || fail "the attempt is $(cat "$ATTEMPT/state"), not refused:tags-pending"
grep -qF "docker tag $A_ID $A_CONSOLE" "$WORK/refused-tag.txt" || fail "the refusal does not print the command that points the tag back"
[ "$(docker image inspect --format '{{.Id}}' "$A_CONSOLE")" = "$BAD_ID" ] || fail "the stand-in did not keep the tag on the refused image"
[ "$(pins_left "$(basename "$ATTEMPT")")" != 0 ] || fail "the tags of the attempt were removed with a tag pending"
python3 -I -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))["retagPending"] == [{"ref": sys.argv[2], "id": sys.argv[3]}] else "retagPending is not the reference that failed")' \
  "$ATTEMPT/attempt.json" "$A_CONSOLE" "$A_ID" || fail "retagPending does not name the reference that failed"
if "$BUNDLE/renew-tls.sh" --root "$ROOT" >"$WORK/renew-pending.txt" 2>&1; then fail "renew-tls.sh ran with a refusal pending"; fi
grep -q 'is not closed' "$WORK/renew-pending.txt" || { cat "$WORK/renew-pending.txt"; fail "renew-tls.sh did not name the open attempt"; }
run_block "A refusal that left a tag behind" "$ATTEMPT" "$WORK/block-tag.txt" || fail "\"A refusal that left a tag behind\" failed"
[ "$(cat "$ATTEMPT/state")" = refused ] || fail "the attempt is $(cat "$ATTEMPT/state") after the block"
[ "$(docker image inspect --format '{{.Id}}' "$A_CONSOLE")" = "$A_ID" ] || fail "after the block $A_CONSOLE does not name the installed image"
[ "$(pins_left "$(basename "$ATTEMPT")")" = 0 ] || fail "tags of the attempt are left after the block"
unchanged "a refusal with a tag pending"

# The same refusal when the list of references to point back cannot be made: nothing is taken for an empty list.
REAL_PYTHON="$(command -v python3)"
mkdir -p "$WORK/nolist"
{
  printf '#!/bin/sh\n'
  # shellcheck disable=SC2016 # expanded by the stand-in
  printf 'for a in "$@"; do case "$a" in *"json.loads(sys.argv[1]).values()"*) echo "e2e: the list fails on purpose" >&2; exit 1 ;; esac; done\n'
  printf 'exec %s "$@"\n' "$REAL_PYTHON"
} >"$WORK/nolist/python3"
chmod 0755 "$WORK/nolist/python3"
if upgrade "$WORK/refused-nolist.txt" "$WORK/console-bad.tar.gz" "$WORK/nolist"; then fail "upgrade.sh accepted an image whose migrations do not extend the database's"; fi
ATTEMPT="$(attempt_of "$WORK/refused-nolist.txt")"
grep -q "the list fails on purpose" "$WORK/refused-nolist.txt" || fail "the injected failure of the list did not run"
[ "$(cat "$ATTEMPT/state")" = "refused:tags-pending" ] || fail "a list that could not be made gave $(cat "$ATTEMPT/state"), not refused:tags-pending"
[ "$(json "$ATTEMPT/attempt.json" retagPending)" = "the references of the attempt could not be listed" ] || fail "retagPending does not say the list failed"
[ "$(pins_left "$(basename "$ATTEMPT")")" != 0 ] || fail "the tags of the attempt were removed when the list failed"
[ "$(docker image inspect --format '{{.Id}}' "$A_CONSOLE")" = "$BAD_ID" ] || fail "something pointed the tag back without a list"
run_block "A refusal that left a tag behind" "$ATTEMPT" "$WORK/block-nolist.txt" || fail "\"A refusal that left a tag behind\" failed after a list that failed"
[ "$(cat "$ATTEMPT/state")" = refused ] || fail "the attempt is $(cat "$ATTEMPT/state") after the block"
[ "$(docker image inspect --format '{{.Id}}' "$A_CONSOLE")" = "$A_ID" ] || fail "after the block $A_CONSOLE does not name the installed image"
unchanged "a refusal whose list failed"

# The same refusal when the tag is pointed back.
if upgrade "$WORK/refused.txt" "$WORK/console-bad.tar.gz"; then fail "upgrade.sh accepted an image whose migrations do not extend the database's"; fi
grep -q "migrations do not extend" "$WORK/refused.txt" || fail "the refusal does not name the migrations"
ATTEMPT="$(attempt_of "$WORK/refused.txt")"
[ "$(cat "$ATTEMPT/state")" = refused ] || fail "the refused attempt is $(cat "$ATTEMPT/state"), not refused"
grep -q '"pins"' "$ATTEMPT/attempt.json" || fail "the refusal came before the images were recorded; it must come after"
[ "$(pins_left "$(basename "$ATTEMPT")")" = 0 ] || fail "tags of the refused attempt are left"
[ "$(docker image inspect --format '{{.Id}}' "$A_CONSOLE")" = "$A_ID" ] || fail "after the refusal $A_CONSOLE does not name the installed image"
unchanged "a refusal"
docker rmi "$BAD_ID" >/dev/null

# ------------------------------------------------------------------------------------------------ 2. a listing that fails
step "2. a Docker listing that fails after the backup: no migration, the stop not confirmed, then Starting again"
# The listing fails once the backup of a backing-up attempt is written, and from then on while that attempt is open.
AFTER_BACKUP="$(shim afterbackup "for d in $UPGRADES/*/; do [ \"\$(cat \"\$d/state\" 2>/dev/null)\" = backing-up ] && [ -f \"\$d/backup.tar.gz.sha256\" ] && { $LISTING_FAILS; }; done")"
if upgrade "$WORK/failed-listing.txt" "$WORK/console-b.tar.gz" "$AFTER_BACKUP"; then fail "upgrade.sh went on after a listing that failed"; fi
ATTEMPT="$(attempt_of "$WORK/failed-listing.txt")"
[ "$(cat "$ATTEMPT/state")" = "failed:backing-up" ] || fail "the attempt is $(cat "$ATTEMPT/state"), not failed:backing-up"
grep -q "Docker did not list the containers after the backup" "$WORK/failed-listing.txt" || fail "the failure is not the listing"
grep -q "the stop is NOT confirmed" "$WORK/failed-listing.txt" || fail "upgrade.sh did not say the stop is not confirmed"
[ "$(json "$ATTEMPT/attempt.json" stopConfirmed)" = False ] || fail "attempt.json does not record the stop as not confirmed"
sha256sum -c --quiet "$WORK/manifests-before.sha256" || fail "compose.json changed: the upgrade went on to migrate"
none_running "after the listing failed"
run_block "Starting again after a failure before the new version" "$ATTEMPT" "$WORK/block-start.txt" || fail "\"Starting again\" failed"
[ "$(cat "$ATTEMPT/state")" = refused ] || fail "the attempt is $(cat "$ATTEMPT/state") after Starting again"
ran="$(docker inspect --format '{{.Image}}' "$(compose ps -q console)")"
[ "$ran" = "$A_ID" ] || fail "the console runs $ran after Starting again, not $A_ID"
case "$(login_code)" in 200 | 302 | 303 | 307 | 308) ;; *) fail "the Console does not answer after Starting again" ;; esac

# ------------------------------------------------------------------------------------------------ 3. failure before the acceptance
step "3. a failure after the migration and the start of the internal services, before the acceptance"
PROXY_BEFORE="$(started proxy)"
SCHEDULER_BEFORE="$(started scheduler)"
# The internal start runs, then fails: the migration was written and the Console of the new version ran.
INTERNAL_FAILS="$(shim internalfails "case \" \$* \" in *' up '*' --no-deps '*' console '*) case \" \$* \" in *' proxy '*|*' postgres '*) ;; *) $REAL_DOCKER \"\$@\"; echo 'e2e: the start fails on purpose' >&2; exit 1 ;; esac ;; esac")"
if upgrade "$WORK/failed.txt" "$WORK/console-b.tar.gz" "$INTERNAL_FAILS"; then fail "upgrade.sh succeeded with a failing start"; fi
grep -q "the start fails on purpose" "$WORK/failed.txt" || fail "the injected failure did not run"
grep -q 'Going back by hand' "$WORK/failed.txt" || fail "upgrade.sh did not point at the README's way back"
ATTEMPT="$(attempt_of "$WORK/failed.txt")"
[ "$(cat "$ATTEMPT/state")" = "failed:starting" ] || fail "the attempt is $(cat "$ATTEMPT/state"), not failed:starting"
[ "$(json "$ATTEMPT/attempt.json" stopConfirmed)" = True ] || fail "the stop after the failure is not confirmed"
if grep -q '"acceptedAt"' "$ATTEMPT/attempt.json"; then fail "the attempt was accepted"; fi
none_running "after the failure"
[ "$(started proxy)" = "$PROXY_BEFORE" ] || fail "the proxy was started before the acceptance"
[ "$(started scheduler)" = "$SCHEDULER_BEFORE" ] || fail "the scheduler was started before the acceptance"
(cd "$ATTEMPT" && sha256sum -c backup.tar.gz.sha256) || fail "the backup does not match its SHA-256"
[ "$(cut -d' ' -f1 "$ATTEMPT/backup.tar.gz.sha256")" = "$(json "$ATTEMPT/attempt.json" backup.sha256)" ] \
  || fail "the backup's .sha256 is not the one attempt.json recorded"
mkdir "$WORK/verify"
tar -xzf "$ATTEMPT/backup.tar.gz" -C "$WORK/verify" backup.json
python3 -I "$BUNDLE/verify-backup.py" "$ATTEMPT/backup.tar.gz" "$WORK/verify/backup.json" || fail "the backup does not read back"
# The backup is of the installation as it ran: every service, on the images of before.
python3 -I -c 'import json, sys
services = json.load(open(sys.argv[1]))["services"]
for name, pin in json.load(open(sys.argv[2]))["pins"].items():
    assert services[name]["containerImageId"] == pin["id"], (name, services[name], pin)' \
  "$WORK/verify/backup.json" "$ATTEMPT/attempt.json" || fail "the backup does not record the installed images"
install -d -m 0700 "$WORK/refused-out"
if "$BUNDLE/backup.sh" --root "$ROOT" --out "$WORK/refused-out/b.tar.gz" >"$WORK/backup-open.txt" 2>&1; then fail "backup.sh ran with an open upgrade"; fi
grep -q 'is not closed' "$WORK/backup-open.txt" || { cat "$WORK/backup-open.txt"; fail "backup.sh did not name the open upgrade"; }
if "$BUNDLE/upgrade.sh" --root "$ROOT" --image-tar "$WORK/console-b.tar.gz" --pages-image ravi-pages:e2e-b >"$WORK/upgrade-open.txt" 2>&1; then
  fail "upgrade.sh ran with an open upgrade"
fi
grep -q 'is not closed' "$WORK/upgrade-open.txt" || { cat "$WORK/upgrade-open.txt"; fail "upgrade.sh did not name the open upgrade"; }
none_running "after the refused commands"

# ------------------------------------------------------------------------------------------------ 4. the README's way back
step "4. Going back by hand, the README's block as written: refused, stopped half way and run again"
# The new version's database is given a high epoch, as a migration of it could: the way back must go above it.
compose up -d --wait --wait-timeout 420 postgres
psql_root "select to_regclass('public.upgrade_e2e_marker') is not null" | grep -qx t || fail "the new migration did not apply before the failure"
psql_root "alter table authority_documents alter column epoch set default 40000000; update authority_documents set epoch = 40000000;"
# From a bundle without a helper, and with a listing that fails: refused before the root moves.
rm -rf "$WORK/bundle-missing"
cp -a "$BUNDLE/../.." "$WORK/bundle-missing"
rm "$WORK/bundle-missing/deploy/standalone/raise-authority-epoch.sql"
if run_block "Going back by hand" "$ATTEMPT" "$WORK/way-back-missing.txt" "$WORK/bundle-missing"; then fail "the way back ran from a bundle without its helper"; fi
if [ ! -d "$ROOT" ] || [ -e "$ROOT.failed-upgrade-$(basename "$ATTEMPT")" ]; then fail "the way back moved the root without its helper"; fi
LISTING="$(shim listing "$LISTING_FAILS")"
if run_block "Going back by hand" "$ATTEMPT" "$WORK/way-back-listing.txt" "" "$LISTING"; then fail "the way back went on after a listing that failed"; fi
grep -q 'the listing fails on purpose' "$WORK/way-back-listing.txt" || fail "the way back failed for another reason"
if [ ! -d "$ROOT" ] || [ -e "$ROOT.failed-upgrade-$(basename "$ATTEMPT")" ]; then fail "the way back moved the root after a listing that failed"; fi
[ "$(cat "$ATTEMPT/state")" = "failed:starting" ] || fail "a refused way back changed the attempt"
# The last start leaves a service stopped: the attempt stays open.
ONE_STOPPED="$(shim onestopped "case \" \$* \" in *' up -d --wait --wait-timeout 420 ') $REAL_DOCKER \"\$@\" || exit 1; $REAL_DOCKER stop \$($REAL_DOCKER ps -q --filter label=com.docker.compose.project=ravi-standalone --filter label=com.docker.compose.service=resolver) >/dev/null; exit 0 ;; esac")"
if run_block "Going back by hand" "$ATTEMPT" "$WORK/way-back-partial.txt" "" "$ONE_STOPPED"; then fail "the way back closed with a service stopped"; fi
grep -q 'not running on its image of before: resolver' "$WORK/way-back-partial.txt" || fail "the way back did not name the stopped service"
[ "$(cat "$ATTEMPT/state")" = "failed:starting" ] || fail "a way back with a service stopped closed the attempt"
[ -e "$ATTEMPT/way-back.moved" ] || fail "the way back did not record that the root moved"
# Run again with a Console that answers 500: it does not move the root again, and the attempt stays open.
FAKE_CURL="$WORK/curl500"
mkdir -p "$FAKE_CURL"
printf '#!/bin/sh\nprintf 500\n' >"$FAKE_CURL/curl"
chmod 0755 "$FAKE_CURL/curl"
if run_block "Going back by hand" "$ATTEMPT" "$WORK/way-back-500.txt" "" "$FAKE_CURL"; then fail "the way back closed with a Console that answers 500"; fi
grep -q "the Console answers '500'" "$WORK/way-back-500.txt" || fail "the way back did not stop at the Console's answer"
if grep -q '+ mv -T' "$WORK/way-back-500.txt"; then fail "a run after the move moved the root again"; fi
[ "$(cat "$ATTEMPT/state")" = "failed:starting" ] || fail "a Console that answers 500 closed the attempt"
# Run again: it closes the attempt.
run_block "Going back by hand" "$ATTEMPT" "$WORK/way-back.txt" || fail "Going back by hand failed"
[ "$(cat "$ATTEMPT/state")" = restored ] || fail "the attempt is $(cat "$ATTEMPT/state") after the way back"
[ -d "$ROOT.failed-upgrade-$(basename "$ATTEMPT")" ] || fail "the failed root was not kept aside"
for service in $(python3 -I -c 'import json,sys; print(" ".join(sorted(json.load(open(sys.argv[1]))["services"])))' "$ROOT/compose.json"); do
  ran="$(docker inspect --format '{{.Image}}' "$(compose ps -q "$service")")"
  want="$(json "$ATTEMPT/attempt.json" "pins.$service.id")"
  [ "$ran" = "$want" ] || fail "$service runs $ran after the way back, not $want"
done
[ "$(compose ps --services --status running | sort)" = "$(python3 -I -c 'import json,sys; print("\n".join(sorted(json.load(open(sys.argv[1]))["services"])))' "$ROOT/compose.json")" ] \
  || fail "not every service runs after the way back"
psql_root "select to_regclass('public.upgrade_e2e_marker') is null" | grep -qx t || fail "the way back kept a table of the new version"
[ "$(psql_root 'select count(*) from authority_documents where epoch <= 40000000')" = 0 ] || fail "an authority document is not above the new version's epoch"
default="$(psql_root "select column_default from information_schema.columns where table_schema = 'public' and table_name = 'authority_documents' and column_name = 'epoch'")"
[ "$default" -gt 40000000 ] || fail "the epoch default $default is not above the new version's epoch"
echo "authority epoch default after the way back: $default"
case "$(login_code)" in 200 | 302 | 303 | 307 | 308) ;; *) fail "the Console does not answer after the way back" ;; esac
rm -rf "${ROOT:?}.failed-upgrade-$(basename "$ATTEMPT")"

# ------------------------------------------------------------------------------------------------ 5. the upgrade
step "5. the upgrade: the lock against a way back, the Pages store failing after the acceptance, then done"
# The Pages store answers 500 to upgrade.sh: the failure comes after the acceptance.
REAL_CURL="$(command -v curl)"
mkdir -p "$WORK/pages500"
printf '#!/bin/sh\ncase "$*" in *:9443/*) printf 500; exit 0 ;; esac\nexec %s "$@"\n' "$REAL_CURL" >"$WORK/pages500/curl"
chmod 0755 "$WORK/pages500/curl"
PATH="$WORK/pages500:$PATH" "$BUNDLE/upgrade.sh" --root "$ROOT" --image-tar "$WORK/console-b.tar.gz" --pages-image ravi-pages:e2e-b \
  >"$WORK/upgraded.txt" 2>&1 &
UPGRADE_PID=$!
# While it runs and holds the lock, "Going back by hand" on its attempt stops at the lock and changes nothing.
RACED=""
for _ in $(seq 1 600); do
  ATTEMPT="$(sed -n 's/^==> attempt //p' "$WORK/upgraded.txt")"
  if [ -n "$ATTEMPT" ] && [ -f "$ATTEMPT/state" ]; then
    case "$(cat "$ATTEMPT/state")" in migrating | starting | publishing) RACED="$(cat "$ATTEMPT/state")"; break ;; esac
  fi
  kill -0 "$UPGRADE_PID" 2>/dev/null || break
  sleep 0.5
done
[ -n "$RACED" ] || { cat "$WORK/upgraded.txt"; fail "the upgrade never reached a state the way back handles"; }
if run_block "Going back by hand" "$ATTEMPT" "$WORK/way-back-race.txt"; then fail "the way back ran while the upgrade held the lock"; fi
[ "$(grep '^+' "$WORK/way-back-race.txt" | tail -n 1)" = "+ flock -n 9" ] || fail "the way back did not stop at the lock"
if [ -e "$ATTEMPT/way-back.floor" ] || [ -e "$ROOT.failed-upgrade-$(basename "$ATTEMPT")" ]; then fail "the way back acted while the upgrade ran"; fi
echo "as expected: the way back stopped at the lock while the upgrade was $RACED"
set +e
wait "$UPGRADE_PID"
status=$?
set -e
cat "$WORK/upgraded.txt"
[ "$status" -ne 0 ] || fail "the upgrade succeeded with the Pages store answering 500"
[ "$(cat "$ATTEMPT/state")" = "failed:after-accept" ] || fail "the attempt is $(cat "$ATTEMPT/state"), not failed:after-accept"
grep -q 'A failure after the new version was accepted' "$WORK/upgraded.txt" || fail "upgrade.sh did not point at the section after the acceptance"
for service in postgres keycloak resolver s3 capture console pages scheduler proxy; do
  [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$service")" ] \
    || fail "the accepted version was stopped: $service does not run"
done
if run_block "A failure after the new version was accepted" "$ATTEMPT" "$WORK/after-accept-500.txt" "" "$WORK/pages500"; then
  fail "the block closed the attempt with the Pages store answering 500"
fi
[ "$(cat "$ATTEMPT/state")" = "failed:after-accept" ] || fail "a Pages store answering 500 closed the attempt"
run_block "A failure after the new version was accepted" "$ATTEMPT" "$WORK/after-accept.txt" || fail "\"A failure after the new version was accepted\" failed"
[ "$(cat "$ATTEMPT/state")" = "done" ] || fail "the attempt is $(cat "$ATTEMPT/state"), not done"
grep -q '"acceptedAt"' "$ATTEMPT/attempt.json" || fail "the acceptance was not recorded"
for service in $(python3 -I -c 'import json,sys; print(" ".join(sorted(json.load(open(sys.argv[1]))["services"])))' "$ROOT/compose.json"); do
  ran="$(docker inspect --format '{{.Image}}' "$(compose ps -q "$service")")"
  case "$service" in
    console | scheduler) want="$B_ID" ;;
    pages | capture) want="$A_PAGES_ID" ;;
    *) want="$(json "$ATTEMPT/attempt.json" "pins.$service.id")" ;;
  esac
  [ "$ran" = "$want" ] || fail "$service runs $ran after the upgrade, not $want"
done
psql_root "select note from upgrade_e2e_marker where id = 1" | grep -qx upgraded || fail "the new migration did not apply"
[ "$(psql_root 'select count(*) from drizzle.__drizzle_migrations' | tr -d '[:space:]')" \
  = "$(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["entries"]))' "$WORK/journal-b.json")" ] \
  || fail "the database does not hold every migration of the new image"
for manifest in installed.json installation.json; do
  [ "$(json "$ROOT/$manifest" consoleImage)" = ravi-console:e2e-b ] || fail "$manifest does not name the new Console image"
  [ "$(json "$ROOT/$manifest" pages.image)" = ravi-pages:e2e-b ] || fail "$manifest does not name the new Pages image"
done
case "$(login_code)" in 200 | 302 | 303 | 307 | 308) ;; *) fail "the Console does not answer after the upgrade" ;; esac
echo "upgraded: console $B_ID, attempt $(basename "$ATTEMPT")"
