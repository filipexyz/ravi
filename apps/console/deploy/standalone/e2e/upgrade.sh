#!/usr/bin/env bash
# The upgrade, end to end, on the installation the workflow built (run as root, after e2e/backup.sh):
#
#   sudo bash deploy/standalone/e2e/upgrade.sh <bundle>/deploy/standalone <root> <work dir>
#
# The new version is a Console image derived from the installed one with one more migration (a table and a row), and the
# Pages image under a new tag (same id). In order:
#   1. a refusal after the images were recorded: a new image whose migrations do not start with the database's, shipped
#      under the installed Console tag. The same containers run since the same time, compose.json is byte for byte the
#      same, the installed tag names the installed image again, no tag of the attempt is left, the attempt is "refused";
#   2. a migration that fails after the stop (a docker stand-in fails `migrate-with-lock.ts`): no container of the
#      installation runs, the attempt is "failed:migrating", its backup matches its SHA-256 and reads back, and backup.sh
#      and upgrade.sh refuse while it is open;
#   3. the code block of the README, "Going back by hand", run as written: the previous images run again, the attempt is
#      "restored";
#   4. the upgrade that goes through: the new migration and its row, every container on its planned image, both manifests
#      on the new image, the attempt "done".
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
# latest_attempt: attempts are named by their UTC start time, so the last name is the newest.
latest_attempt() { printf '%s/%s\n' "$UPGRADES" "$(find "$UPGRADES" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort | tail -n 1)"; }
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

# ------------------------------------------------------------------------------------------------ 1. refused after the record
step "1. a new image whose migrations do not extend the database's is refused, with the installation unchanged"
containers >"$WORK/containers-before.txt"
sha256sum "$ROOT/compose.json" "$ROOT/installed.json" "$ROOT/installation.json" >"$WORK/manifests-before.sha256"
set +e
"$BUNDLE/upgrade.sh" --root "$ROOT" --image-tar "$WORK/console-bad.tar.gz" --pages-image ravi-pages:e2e-b >"$WORK/refused.txt" 2>&1
status=$?
set -e
cat "$WORK/refused.txt"
[ "$status" -ne 0 ] || fail "upgrade.sh accepted an image whose migrations do not extend the database's"
grep -q "migrations do not extend" "$WORK/refused.txt" || fail "the refusal does not name the migrations"
ATTEMPT="$(latest_attempt)"
[ "$(cat "$ATTEMPT/state")" = refused ] || fail "the refused attempt is $(cat "$ATTEMPT/state"), not refused"
grep -q '"pins"' "$ATTEMPT/attempt.json" || fail "the refusal came before the images were recorded; it must come after"
[ "$(pins_left "$(basename "$ATTEMPT")")" = 0 ] || fail "tags of the refused attempt are left"
containers >"$WORK/containers-after-refusal.txt"
diff -u "$WORK/containers-before.txt" "$WORK/containers-after-refusal.txt" || fail "the containers changed after a refusal"
sha256sum -c "$WORK/manifests-before.sha256" || fail "compose.json or a manifest changed after a refusal"
[ "$(docker image inspect --format '{{.Id}}' "$A_CONSOLE")" = "$A_ID" ] || fail "after the refusal $A_CONSOLE does not name the installed image"
docker rmi "$BAD_ID" >/dev/null

# ------------------------------------------------------------------------------------------------ 2. failure after the stop
step "2. a migration that fails after the stop leaves the installation stopped and the backup good"
SHIM="$WORK/shim"
mkdir -p "$SHIM"
REAL_DOCKER="$(command -v docker)"
cat >"$SHIM/docker" <<EOF
#!/bin/sh
for arg in "\$@"; do
  case "\$arg" in scripts/migrate-with-lock.ts) echo "e2e: this migration fails on purpose" >&2; exit 1 ;; esac
done
exec "$REAL_DOCKER" "\$@"
EOF
chmod 0755 "$SHIM/docker"
set +e
PATH="$SHIM:$PATH" "$BUNDLE/upgrade.sh" --root "$ROOT" --image-tar "$WORK/console-b.tar.gz" --pages-image ravi-pages:e2e-b \
  >"$WORK/failed.txt" 2>&1
status=$?
set -e
cat "$WORK/failed.txt"
[ "$status" -ne 0 ] || fail "upgrade.sh succeeded with a failing migration"
grep -q "this migration fails on purpose" "$WORK/failed.txt" || fail "the injected failure did not run"
grep -q 'Going back by hand' "$WORK/failed.txt" || fail "upgrade.sh did not point at the README's way back"
ATTEMPT="$(latest_attempt)"
[ "$(cat "$ATTEMPT/state")" = "failed:migrating" ] || fail "the attempt is $(cat "$ATTEMPT/state"), not failed:migrating"
none_running "after the failure"
(cd "$ATTEMPT" && sha256sum -c backup.tar.gz.sha256) || fail "the backup does not match its SHA-256"
[ "$(cut -d' ' -f1 "$ATTEMPT/backup.tar.gz.sha256")" = "$(json "$ATTEMPT/attempt.json" backup.sha256)" ] \
  || fail "the backup's .sha256 is not the one attempt.json recorded"
mkdir "$WORK/verify" && tar -xzf "$ATTEMPT/backup.tar.gz" -C "$WORK/verify" backup.json
python3 -I "$BUNDLE/verify-backup.py" "$ATTEMPT/backup.tar.gz" "$WORK/verify/backup.json" || fail "the backup does not read back"
# The backup is of the installation as it ran: every service, on the images of before.
python3 -I - "$WORK/verify/backup.json" "$A_ID" <<'PY' || fail "the backup does not record the installed images"
import json, sys
services = json.load(open(sys.argv[1]))["services"]
assert services["console"]["containerImageId"] == sys.argv[2], services["console"]
PY
install -d -m 0700 "$WORK/refused-out"
if "$BUNDLE/backup.sh" --root "$ROOT" --out "$WORK/refused-out/b.tar.gz" >"$WORK/backup-open.txt" 2>&1; then fail "backup.sh ran with an open upgrade"; fi
grep -q 'is not closed' "$WORK/backup-open.txt" || { cat "$WORK/backup-open.txt"; fail "backup.sh did not name the open upgrade"; }
if "$BUNDLE/upgrade.sh" --root "$ROOT" --image-tar "$WORK/console-b.tar.gz" --pages-image ravi-pages:e2e-b >"$WORK/upgrade-open.txt" 2>&1; then
  fail "upgrade.sh ran with an open upgrade"
fi
grep -q 'is not closed' "$WORK/upgrade-open.txt" || { cat "$WORK/upgrade-open.txt"; fail "upgrade.sh did not name the open upgrade"; }
none_running "after the refused commands"

# ------------------------------------------------------------------------------------------------ 3. the README's way back
step "3. Going back by hand, the README's code block as written"
awk '/^### Going back by hand/{f=1} f&&/^```$/{n++; if(n==2) exit; next} f&&n==1' "$README" >"$WORK/way-back.sh"
grep -q '^A=/var/lib/ravi-standalone/upgrade/<attempt>$' "$WORK/way-back.sh" || fail "the README's way back does not start with A=..."
grep -q '^ROOT=/opt/ravi-standalone$' "$WORK/way-back.sh" || fail "the README's way back does not set ROOT"
sed -i -e "s|^A=.*|A=$ATTEMPT|" -e "s|^ROOT=.*|ROOT=$ROOT|" "$WORK/way-back.sh"
cat "$WORK/way-back.sh"
(cd "$BUNDLE/../.." && bash -euo pipefail -x "$WORK/way-back.sh") 2>&1 | tee "$WORK/way-back.txt"
[ "$(cat "$ATTEMPT/state")" = restored ] || fail "the attempt is $(cat "$ATTEMPT/state") after the way back"
[ -d "$ROOT.failed-upgrade-$(basename "$ATTEMPT")" ] || fail "the failed root was not kept aside"
for service in console scheduler pages capture; do
  ran="$(docker inspect --format '{{.Image}}' "$(compose ps -q "$service")")"
  case "$service" in console | scheduler) want="$A_ID" ;; *) want="$A_PAGES_ID" ;; esac
  [ "$ran" = "$want" ] || fail "$service runs $ran after the way back, not $want"
done
[ "$(compose ps --services --status running | sort)" = "$(python3 -I -c 'import json,sys; print("\n".join(sorted(json.load(open(sys.argv[1]))["services"])))' "$ROOT/compose.json")" ] \
  || fail "not every service runs after the way back"
case "$(login_code)" in 200 | 302 | 303 | 307 | 308) ;; *) fail "the Console does not answer after the way back" ;; esac
compose exec -T postgres psql -U postgres -d console -Atc "select to_regclass('public.upgrade_e2e_marker') is null" | grep -qx t \
  || fail "the way back kept a table of the new version"
rm -rf "$ROOT.failed-upgrade-$(basename "$ATTEMPT")"

# ------------------------------------------------------------------------------------------------ 4. the upgrade
step "4. the upgrade goes through"
"$BUNDLE/upgrade.sh" --root "$ROOT" --image-tar "$WORK/console-b.tar.gz" --pages-image ravi-pages:e2e-b 2>&1 | tee "$WORK/upgraded.txt"
ATTEMPT="$(latest_attempt)"
[ "$(cat "$ATTEMPT/state")" = "done" ] || fail "the attempt is $(cat "$ATTEMPT/state"), not done"
for service in $(python3 -I -c 'import json,sys; print(" ".join(sorted(json.load(open(sys.argv[1]))["services"])))' "$ROOT/compose.json"); do
  ran="$(docker inspect --format '{{.Image}}' "$(compose ps -q "$service")")"
  case "$service" in
    console | scheduler) want="$B_ID" ;;
    pages | capture) want="$A_PAGES_ID" ;;
    *) want="$(json "$ATTEMPT/attempt.json" "pins.$service.id")" ;;
  esac
  [ "$ran" = "$want" ] || fail "$service runs $ran after the upgrade, not $want"
done
compose exec -T postgres psql -U postgres -d console -Atc "select note from upgrade_e2e_marker where id = 1" | grep -qx upgraded \
  || fail "the new migration did not apply"
[ "$(compose exec -T postgres psql -U postgres -d console -Atc 'select count(*) from drizzle.__drizzle_migrations' | tr -d '[:space:]')" \
  = "$(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["entries"]))' "$WORK/journal-b.json")" ] \
  || fail "the database does not hold every migration of the new image"
for manifest in installed.json installation.json; do
  [ "$(json "$ROOT/$manifest" consoleImage)" = ravi-console:e2e-b ] || fail "$manifest does not name the new Console image"
  [ "$(json "$ROOT/$manifest" pages.image)" = ravi-pages:e2e-b ] || fail "$manifest does not name the new Pages image"
done
case "$(login_code)" in 200 | 302 | 303 | 307 | 308) ;; *) fail "the Console does not answer after the upgrade" ;; esac
echo "upgraded: console $B_ID, attempt $(basename "$ATTEMPT")"
