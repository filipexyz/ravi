#!/usr/bin/env bash
# The Ravi daemon the installer started, as the invoking user (sudo only for systemctl):
#
#   bash deploy/standalone/e2e/daemon.sh <expected Ravi version> <private CA path>
#
# It checks that the daemon runs the release that was installed and is ready; that PM2 holds `nats` and `ravi`, both online;
# that NATS listens on 127.0.0.1:4222 and on no other address; that the daemon process was started with the installation's
# private CA in NODE_EXTRA_CA_CERTS; and that, after PM2 and everything it runs is killed, the systemd unit `pm2 startup`
# installed brings `nats` and `ravi` back and the daemon is ready again (what a reboot does, without rebooting the runner).
set -euo pipefail

VERSION="${1:?expected Ravi version}"
CA="${2:?private CA path}"
export PATH="$HOME/.ravi/distribution/current/bin:$HOME/.bun/bin:$PATH"

die() { printf 'e2e/daemon.sh: %s\n' "$*" >&2; ravi daemon logs --tail 60 >&2 || true; exit 1; }

pm2_status() { # pm2_status <name>: the PM2 status of that process, empty when PM2 does not hold it
  pm2 jlist 2>/dev/null | node -e 'let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => { let list = []; try { list = JSON.parse(s.slice(s.indexOf("["))); } catch {} console.log(list.filter((p) => p.name === process.argv[1]).map((p) => p.pm2_env.status).join(",")); });' "$1"
}
pm2_pid() {
  pm2 jlist 2>/dev/null | node -e 'let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => { let list = []; try { list = JSON.parse(s.slice(s.indexOf("["))); } catch {} console.log(list.filter((p) => p.name === process.argv[1]).map((p) => p.pid).join(",")); });' "$1"
}
daemon_ready() {
  local logs
  logs="$(ravi daemon logs --tail 300 2>/dev/null || true)"
  [[ "$logs" == *'Daemon ready'* ]] || return 1
  ravi daemon status --json 2>/dev/null | node -e 'let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => { try { process.exit(JSON.parse(s).ravi?.running === true ? 0 : 1); } catch { process.exit(1); } });'
}
wait_ready() {
  local i
  for ((i = 0; i < 90; i++)); do
    if [ "$(pm2_status nats)" = online ] && [ "$(pm2_status ravi)" = online ] && daemon_ready; then return 0; fi
    sleep 2
  done
  return 1
}
check_up() {
  local label="$1" pid listeners
  wait_ready || die "$label: nats and ravi are not both online with the daemon ready (nats=$(pm2_status nats) ravi=$(pm2_status ravi))"
  version="$(ravi --version)"
  case "$version" in *"$VERSION"*) ;; *) die "$label: ravi says $version, expected $VERSION" ;; esac
  listeners="$(ss -Hltn 'sport = :4222' | awk '{print $4}')"
  [ -n "$listeners" ] || die "$label: nothing listens on port 4222"
  if grep -qv '^127\.0\.0\.1:4222$' <<<"$listeners"; then die "$label: NATS listens beyond the loopback: $(tr '\n' ' ' <<<"$listeners")"; fi
  pid="$(pm2_pid ravi)"
  if [ -z "$pid" ] || [ "$pid" = 0 ]; then die "$label: PM2 gives no pid for ravi"; fi
  tr '\0' '\n' <"/proc/$pid/environ" | grep -qx "NODE_EXTRA_CA_CERTS=$CA" \
    || die "$label: the daemon (pid $pid) was not started with NODE_EXTRA_CA_CERTS=$CA"
  echo "$label: daemon $VERSION ready, nats and ravi online under PM2, NATS only on 127.0.0.1:4222, daemon started with the private CA"
}

check_up "after the install"

unit="pm2-$(id -un)"
systemctl is-enabled --quiet "$unit" || die "the systemd unit $unit that brings PM2 back is not enabled"
# What a reboot does to PM2, without rebooting the runner: PM2 and everything it runs go away, and the unit brings them back.
# Any pm2 command starts a PM2 daemon when none runs, outside the unit; `pm2 resurrect` would then fill that daemon and the
# unit would fail with a PID that is not its own. So nothing here calls pm2 between the kill and the unit start: the old
# processes are checked in the process table.
before="$(pm2_pid nats) $(pm2_pid ravi) $(cat "$HOME/.pm2/pm2.pid" 2>/dev/null || true)"
pm2 kill >/dev/null
for p in $before; do
  for _ in $(seq 1 30); do kill -0 "$p" 2>/dev/null || break; sleep 1; done
  if kill -0 "$p" 2>/dev/null; then die "pm2 kill left pid $p running"; fi
done
if ! sudo systemctl restart "$unit"; then
  sudo systemctl status "$unit" --no-pager -l >&2 || true
  sudo journalctl -u "$unit" --no-pager -n 60 >&2 || true
  die "systemctl restart $unit failed"
fi
check_up "after PM2 was killed and $unit started again"
