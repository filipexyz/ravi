#!/usr/bin/env bash
# The Ravi daemon keeps working with its direct way out to the internet cut. For a disposable CI runner only: the rules it
# adds stay in the host's firewall after it exits, on success and on failure, until the machine goes away. Run as the
# user the installer started the daemon for (sudo only for iptables and ip6tables):
#
#   bash deploy/standalone/e2e/daemon-offline.sh <expected Ravi version>
#
# The daemon runs under PM2, and PM2 runs in the `pm2-<user>` systemd unit, so a process PM2 starts is in that unit's
# cgroup. This script:
#   - reads the uid, the cgroup and the start time of the PM2 daemon, nats and the Ravi daemon, and stops unless each runs
#     as this user in the unit's cgroup; it reads them again at every check below, and the Ravi daemon must stay the same
#     process (pid and start time) until the test restarts it on purpose;
#   - starts a probe under the same PM2 (it must run as this user in the unit's cgroup too) and checks that it reaches
#     1.1.1.1:443 (positive control: a probe that cannot run, or a network that was already cut, is never read as
#     isolation);
#   - drops, in the host's OUTPUT chain, what a socket of that cgroup sends out of the interface of the IPv4 default route
#     (it stops if there is more than one default route): one rule for the probe's address and port, one for everything
#     else; the rules stay for the rest of the job;
#   - for every blocked probe: the probe must time out (the rule drops silently, so a socket error is another cause), the
#     packet counter of the probe's rule must go up during the probe (a timeout without dropped packets is not the rule),
#     and a probe from this shell, outside the unit, started at the same moment, must reach the same address (so the
#     address was reachable, and the rule is the unit's, not the host's);
#   - checks that the Ravi daemon is ready (its own readiness receipt, exact version, verified identity) right after the
#     cut and again after a second blocked probe, then restarts it under PM2 and checks that a new process becomes ready
#     with the way out still cut, and is still the same process at the end.
# What is cut: direct connections from the unit's cgroup out of that one interface. Not cut: the loopback (NATS, the local
# Console address), the Docker bridges, other interfaces, and processes outside the unit. In particular a name the daemon
# looks up through the host's resolver (on the loopback, in another cgroup) can still be resolved through it. IPv6: when
# the host has no IPv6 default route nothing about IPv6 is exercised; when it has one, the same rules and checks run
# against 2606:4700:4700::1111. Not checked here: a turn with a model (no model credential in this run), and that nothing
# the daemon does later needs the internet.
set -euo pipefail

VERSION="${1:?expected Ravi version}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="$HOME/.ravi/distribution/current/bin:$HOME/.bun/bin:$PATH"
work="$(mktemp -d)"
trap 'pm2 delete egress-probe >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
COMMENT_PROBE="ravi-e2e-daemon-offline-probe"
COMMENT_ALL="ravi-e2e-daemon-offline"

die() {
  printf 'e2e/daemon-offline.sh: %s\n' "$*" >&2
  ravi daemon logs --tail 60 >&2 || true
  exit 1
}

me="$(id -u)"
unit="pm2-$(id -un).service"
systemctl is-active --quiet "$unit" || die "$unit is not active"
cgroup="$(systemctl show -p ControlGroup --value "$unit")"
case "$cgroup" in /*/*) ;; *) die "the cgroup of $unit is '$cgroup', not a path" ;; esac
path="${cgroup#/}"

# The one interface of a family's default route. An error of `ip` is not "no route", and two default routes stop here.
default_iface() {
  local routes count
  routes="$(ip "$1" route show default)" || die "ip $1 route show default failed"
  count="$(grep -c . <<<"$routes" || true)"
  [ "$count" -le 1 ] || die "the host has $count $1 default routes; this script cuts one interface: $(tr '\n' ';' <<<"$routes")"
  [ "$count" -eq 1 ] || return 0
  awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }' <<<"$routes"
}
iface4="$(default_iface -4)"
[ -n "$iface4" ] || die "no IPv4 default route"
iface6="$(default_iface -6)"

# uid, cgroup v2 and start time (field 22 of /proc/<pid>/stat, after the command name) of a pid, on one line.
identity() {
  local pid="$1" uid cg start
  uid="$(awk '/^Uid:/ { print $3 }' "/proc/$pid/status" 2>/dev/null)" || return 1
  cg="$(grep '^0::' "/proc/$pid/cgroup" 2>/dev/null)" || return 1
  start="$(sed 's/.*) //' "/proc/$pid/stat" 2>/dev/null | awk '{ print $20 }')" || return 1
  [ -n "$uid" ] && [ -n "$cg" ] && [ -n "$start" ] || return 1
  printf '%s %s %s\n' "$uid" "$cg" "$start"
}

# The daemon PM2 runs now, ready, through daemon.sh's judge; then the PM2 daemon, nats and ravi each as this user in the
# unit's cgroup. Leaves the Ravi daemon's pid and start time in $ravi_pid and $ravi_start.
check_daemon() {
  local label="$1" verdict="$work/verdict-$1" pid id god
  bash "$HERE/daemon.sh" --wait "$VERSION" >"$verdict" || die "$label: the daemon is not ready"
  god="$(cat "$HOME/.pm2/pm2.pid")" || die "$label: cannot read the PM2 daemon pid"
  for pid in "$god" \
    "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).nats)' "$verdict")" \
    "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).ravi)' "$verdict")"; do
    [[ "$pid" =~ ^[1-9][0-9]*$ ]] || die "$label: '$pid' is not a pid"
    id="$(identity "$pid")" || die "$label: cannot read the uid, cgroup and start time of pid $pid"
    [ "${id%% *}" = "$me" ] || die "$label: pid $pid runs as uid ${id%% *}, not $me"
    [ "$(cut -d' ' -f2 <<<"$id")" = "0::$cgroup" ] || die "$label: pid $pid is in $(cut -d' ' -f2 <<<"$id"), not in $cgroup"
    echo "$label: pid $pid uid ${id%% *} $(cut -d' ' -f2 <<<"$id") start $(cut -d' ' -f3 <<<"$id")"
  done
  ravi_pid="$pid"
  ravi_start="$(cut -d' ' -f3 <<<"$id")"
  [ "$(ravi --version)" = "$VERSION" ] || die "$label: ravi --version is not $VERSION"
}
same_daemon() {
  check_daemon "$1"
  [ "$ravi_pid $ravi_start" = "$2" ] || die "$1: the Ravi daemon is pid $ravi_pid started at $ravi_start, not the same process ($2)"
}

# The probe: a raw TCP connection to an address, so neither DNS nor an HTTP client decides the result. It writes its
# effective uid, its cgroup and `reached` or `blocked <code>` to the file it is given, and nothing else.
cat >"$work/probe.js" <<'EOF'
const fs = require("fs");
const [out, host] = process.argv.slice(2);
const cgroup = fs.readFileSync("/proc/self/cgroup", "utf8").trim().split("\n").find((l) => l.startsWith("0::"));
const done = (verdict) => { fs.writeFileSync(out, `${process.geteuid()}\n${cgroup}\n${verdict}\n`); process.exit(0); };
const s = require("net").connect(443, host);
s.setTimeout(8000);
s.on("connect", () => { s.destroy(); done("reached"); });
s.on("timeout", () => { s.destroy(); done("blocked timeout"); });
s.on("error", (e) => done(`blocked ${e.code}`));
EOF

# One probe under the PM2 of the unit, checked to run as this user in the unit's cgroup; leaves its verdict in the file.
probe_in_unit() {
  local out="$work/probe-$1" host="$2"
  rm -f "$out"
  pm2 delete egress-probe >/dev/null 2>&1 || true
  pm2 start "$work/probe.js" --name egress-probe --interpreter node --no-autorestart -- "$out" "$host" >/dev/null
  for _ in $(seq 1 30); do [ -s "$out" ] && [ "$(wc -l <"$out")" -ge 3 ] && break; sleep 1; done
  pm2 delete egress-probe >/dev/null 2>&1 || true
  [ -s "$out" ] || die "$1: the probe under PM2 wrote nothing in 30 s"
  [ "$(sed -n 1p "$out")" = "$me" ] || die "$1: the probe ran as uid $(sed -n 1p "$out"), not $me"
  [ "$(sed -n 2p "$out")" = "0::$cgroup" ] || die "$1: the probe ran in $(sed -n 2p "$out"), not in the cgroup of $unit ($cgroup)"
}

# The packet counter of a rule, found by its comment.
counter() {
  local tool="$1" comment="$2" line
  line="$(sudo "$tool" -w -L OUTPUT -n -v -x | grep -F "/* $comment */")" || die "$tool: no rule with comment $comment"
  [ "$(grep -c . <<<"$line")" = 1 ] || die "$tool: more than one rule with comment $comment"
  awk '{ print $1 }' <<<"$line"
}

# A blocked probe: the probe in the unit times out, its rule's counter goes up, and this shell reaches the address at
# the same moment.
blocked() {
  local label="$1" tool="$2" host="$3" c0 c1 here
  c0="$(counter "$tool" "$COMMENT_PROBE")"
  rm -f "$work/here-$label"
  node "$work/probe.js" "$work/here-$label" "$host" &
  local here_pid=$!
  probe_in_unit "$label" "$host"
  wait "$here_pid" || die "$label: the probe from this shell failed"
  c1="$(counter "$tool" "$COMMENT_PROBE")"
  here="$(sed -n 3p "$work/here-$label")"
  echo "$label: in $unit $(sed -n 3p "$work/probe-$label"); this shell at the same moment $here; dropped by the probe's rule $c0 -> $c1"
  [ "$(sed -n 3p "$work/probe-$label")" = "blocked timeout" ] \
    || die "$label: the probe in $unit gave '$(sed -n 3p "$work/probe-$label")', not the timeout the rule causes"
  [ "$here" = reached ] || die "$label: this shell did not reach $host at the same moment ($here); the timeout is not the rule's"
  [ "$c1" -gt "$c0" ] || die "$label: the probe's rule dropped nothing during the probe ($c0 -> $c1); the timeout is not the rule's"
}

families=("-4 iptables $iface4 1.1.1.1")
if [ -n "$iface6" ]; then families+=("-6 ip6tables $iface6 2606:4700:4700::1111"); fi

check_daemon "before the rule"
first="$ravi_pid $ravi_start"
for family in "${families[@]}"; do
  read -r flag tool iface host <<<"$family"
  probe_in_unit "before$flag" "$host"
  before="$(sed -n 3p "$work/probe-before$flag")"
  echo "before the rule ($flag): a process of $unit $before"
  [ "$before" = reached ] || die "before the rule a process of $unit does not reach $host ($before); nothing would be proven"
  sudo "$tool" -w -I OUTPUT -o "$iface" -m cgroup --path "$path" -m comment --comment "$COMMENT_ALL" -j DROP
  sudo "$tool" -w -I OUTPUT -o "$iface" -d "$host" -p tcp --dport 443 -m cgroup --path "$path" \
    -m comment --comment "$COMMENT_PROBE" -j DROP
  echo "rules ($tool): OUTPUT -o $iface -m cgroup --path $path -j DROP, and the same for $host:443 alone, first"
done
if [ -z "$iface6" ]; then echo "IPv6: no default route on this host; nothing about IPv6 is exercised"; fi

for family in "${families[@]}"; do
  read -r flag tool iface host <<<"$family"
  blocked "after the rule ($flag)" "$tool" "$host"
done
same_daemon "right after the cut" "$first"
blocked "a second probe (-4)" iptables 1.1.1.1
same_daemon "after a second probe" "$first"
echo "the running daemon ($first) is the same process, ready, at both reads with its way out cut"

pm2 restart ravi >/dev/null
# The readiness receipt counts only when the process PM2 runs now wrote it after it started, so the receipt of the daemon
# before the restart does not pass this wait.
check_daemon "after pm2 restart ravi"
second="$ravi_pid $ravi_start"
[ "$second" != "$first" ] || die "after pm2 restart ravi the ready daemon is still $first"
for family in "${families[@]}"; do
  read -r flag tool iface host <<<"$family"
  blocked "after the restart ($flag)" "$tool" "$host"
done
same_daemon "at the end" "$second"
echo "after pm2 restart ravi: a new daemon ($second, was $first) wrote its own readiness receipt and is the same process at the end, with its way out cut"
for family in "${families[@]}"; do
  read -r flag tool iface host <<<"$family"
  echo "packets the unit sent out of $iface outside the probe's address ($tool): $(counter "$tool" "$COMMENT_ALL")"
done
