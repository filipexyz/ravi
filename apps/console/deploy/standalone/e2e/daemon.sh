#!/usr/bin/env bash
# The Ravi daemon the installer started, as the invoking user (sudo only for systemctl):
#
#   bash deploy/standalone/e2e/daemon.sh <expected Ravi version> <private CA path>
#   bash deploy/standalone/e2e/daemon.sh --wait <expected Ravi version>     (only the wait for a ready daemon; for the checks)
#
# It checks, once after the install and once after PM2 is killed and its systemd unit started again (what a reboot does to
# PM2, without rebooting the runner):
#   - PM2 holds exactly one `nats` and one `ravi`, both online, and the daemon PM2 runs is ready: the process wrote its own
#     readiness receipt after PM2 started it (e2e/daemon-state.mjs), so a log line or a receipt left by an earlier process
#     does not count; after the restart the daemon is a new process;
#   - the CLI is exactly the expected version, and `ravi daemon status` says the running daemon is that version, its
#     identity is verified, it matches the CLI and it is not stale;
#   - NATS listens on 127.0.0.1:4222 and on no other address;
#   - the daemon process received NODE_EXTRA_CA_CERTS pointing at the installation's private CA (the environment entry, read
#     from /proc; that the daemon trusts the CA in a TLS call is not checked here);
#   - the same nats and ravi processes are still there at the end of the checks;
#   - after the restart, the systemd unit is active and its main pid is the PM2 daemon.
set -euo pipefail

MODE="full"
if [ "${1:-}" = --wait ]; then MODE="wait"; shift; fi
VERSION="${1:?expected Ravi version}"
CA=""
if [ "$MODE" = full ]; then CA="${2:?private CA path}"; fi
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE="${RAVI_STATE_DIR:-$HOME/.ravi}"
TRIES="${DAEMON_WAIT_TRIES:-90}"
INTERVAL="${DAEMON_WAIT_INTERVAL:-2}"
export PATH="$HOME/.ravi/distribution/current/bin:$HOME/.bun/bin:$PATH"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

die() {
  printf 'e2e/daemon.sh: %s\n' "$*" >&2
  if [ "$MODE" = full ]; then ravi daemon logs --tail 60 >&2 || true; fi
  exit 1
}

# One observation of PM2 and the daemon status, judged by daemon-state.mjs; the verdict is left in $work/verdict.
observe() {
  pm2 jlist >"$work/jlist" 2>/dev/null || : >"$work/jlist"
  ravi daemon status --json >"$work/status" 2>/dev/null || true
  node "$HERE/daemon-state.mjs" "$work/jlist" "$work/status" "$STATE" "$VERSION" >"$work/verdict"
}
field() { node -e 'const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(v[process.argv[2]] ?? "");' "$work/verdict" "$1"; }

wait_ready() {
  local i
  for ((i = 0; i < TRIES; i++)); do
    if observe; then return 0; fi
    if [ "$INTERVAL" != 0 ]; then sleep "$INTERVAL"; fi
  done
  return 1
}

if [ "$MODE" = wait ]; then
  if wait_ready; then cat "$work/verdict"; exit 0; fi
  printf 'e2e/daemon.sh: the daemon is not ready: %s\n' "$(cat "$work/verdict")" >&2
  exit 1
fi

check_up() {
  local label="$1" version listeners
  wait_ready || die "$label: the daemon is not ready after $TRIES checks: $(cat "$work/verdict")"
  ravi_pid="$(field ravi)"
  nats_pid="$(field nats)"
  version="$(ravi --version)"
  [ "$version" = "$VERSION" ] || die "$label: ravi --version says $version, expected exactly $VERSION"
  listeners="$(ss -Hltn 'sport = :4222' | awk '{print $4}')"
  [ -n "$listeners" ] || die "$label: nothing listens on port 4222"
  if grep -qv '^127\.0\.0\.1:4222$' <<<"$listeners"; then die "$label: NATS listens beyond the loopback: $(tr '\n' ' ' <<<"$listeners")"; fi
  [ -f "$CA" ] || die "$label: the private CA $CA is not a file"
  grep -Fzxq "NODE_EXTRA_CA_CERTS=$CA" "/proc/$ravi_pid/environ" \
    || die "$label: the daemon (pid $ravi_pid) did not receive NODE_EXTRA_CA_CERTS=$CA"
  observe || die "$label: the daemon is no longer ready at the end of the checks: $(cat "$work/verdict")"
  if [ "$(field ravi)" != "$ravi_pid" ] || [ "$(field nats)" != "$nats_pid" ]; then
    die "$label: nats or ravi changed during the checks (nats $nats_pid -> $(field nats), ravi $ravi_pid -> $(field ravi))"
  fi
  echo "$label: daemon $VERSION ready (pid $ravi_pid, its own readiness receipt), identity verified and matching the CLI," \
    "nats (pid $nats_pid) and ravi online under PM2, NATS only on 127.0.0.1:4222, NODE_EXTRA_CA_CERTS=$CA in the daemon's environment"
}

check_up "after the install"
first_ravi="$ravi_pid"

unit="pm2-$(id -un)"
systemctl is-enabled --quiet "$unit" || die "the systemd unit $unit that brings PM2 back is not enabled"
# What a reboot does to PM2, without rebooting the runner: PM2 and everything it runs go away, and the unit brings them back.
# Any pm2 command starts a PM2 daemon when none runs, outside the unit; `pm2 resurrect` would then fill that daemon and the
# unit would fail with a PID that is not its own. So nothing here calls pm2 between the kill and the unit start: the old
# processes are taken from a valid observation just before the kill and checked in the process table.
observe || die "the daemon is not ready just before the kill: $(cat "$work/verdict")"
god="$(cat "$HOME/.pm2/pm2.pid")" || die "cannot read the PM2 daemon pid from $HOME/.pm2/pm2.pid"
[[ "$god" =~ ^[1-9][0-9]*$ ]] || die "the PM2 daemon pid in $HOME/.pm2/pm2.pid is not a pid: $god"
before="$(field nats) $(field ravi) $god"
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
[ "$ravi_pid" != "$first_ravi" ] || die "the daemon after the restart is still pid $first_ravi"
systemctl is-active --quiet "$unit" || die "$unit is not active after the restart"
main_pid="$(systemctl show -p MainPID --value "$unit")"
god="$(cat "$HOME/.pm2/pm2.pid")" || die "cannot read the PM2 daemon pid after the restart"
[ "$main_pid" = "$god" ] || die "the main pid of $unit is $main_pid, the PM2 daemon is $god"
echo "after the restart: $unit active, its main pid $main_pid is the PM2 daemon; ravi is a new process (pid $ravi_pid, was $first_ravi)"
