#!/usr/bin/env bash
# The Ravi daemon keeps working with its way out to the internet cut, as the invoking user (sudo only for iptables and
# systemctl):
#
#   bash deploy/standalone/e2e/daemon-offline.sh <expected Ravi version>
#
# The daemon runs under PM2, and PM2 runs in the `pm2-<user>` systemd unit, so everything the daemon starts is in that
# unit's cgroup. This script:
#   - starts a probe under the same PM2, checks from /proc that the probe runs in the unit's cgroup, and that it reaches
#     1.1.1.1:443 (positive control: a probe that cannot run, or a network that was already cut, is never read as
#     isolation);
#   - drops, in the host's OUTPUT chain, every packet a socket of that cgroup sends out of the external interface (and the
#     same for IPv6 when the host has an IPv6 default route), and leaves the rule in place for the rest of the job;
#   - checks that a new probe in the cgroup is blocked, and that a probe outside it (this shell) still reaches the address,
#     so the rule is the unit's and not the whole host's;
#   - checks that the daemon is still ready (its own readiness receipt, the expected version, identity verified), then
#     restarts it under PM2 and checks that the new daemon process becomes ready with no way out.
# The loopback, where NATS and the local Console address answer, and the Docker bridges are not the external interface and
# are not touched. Not checked here: a turn with a model (no model credential in this run), DNS from the daemon (the probe
# uses an address, so no resolver decides the result), and that nothing the daemon does later needs the internet.
set -euo pipefail

VERSION="${1:?expected Ravi version}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="$HOME/.ravi/distribution/current/bin:$HOME/.bun/bin:$PATH"
work="$(mktemp -d)"
trap 'pm2 delete egress-probe >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

die() {
  printf 'e2e/daemon-offline.sh: %s\n' "$*" >&2
  ravi daemon logs --tail 60 >&2 || true
  exit 1
}

unit="pm2-$(id -un).service"
systemctl is-active --quiet "$unit" || die "$unit is not active"
cgroup="$(systemctl show -p ControlGroup --value "$unit")"
case "$cgroup" in /*/*) ;; *) die "the cgroup of $unit is '$cgroup', not a path" ;; esac
iface="$(ip -4 route show default | awk '{ print $5; exit }')"
[ -n "$iface" ] || die "no IPv4 default route"

# The probe: a raw TCP connection to an address, so neither DNS nor an HTTP client decides the result. It writes its own
# cgroup and `reached` or `blocked <code>` to the file it is given, and nothing else.
cat >"$work/probe.js" <<'EOF'
const fs = require("fs");
const out = process.argv[2];
const cgroup = fs.readFileSync("/proc/self/cgroup", "utf8").trim().split("\n").find((l) => l.startsWith("0::"));
const done = (verdict) => { fs.writeFileSync(out, `${cgroup}\n${verdict}\n`); process.exit(0); };
const s = require("net").connect(443, "1.1.1.1");
s.setTimeout(8000);
s.on("connect", () => { s.destroy(); done("reached"); });
s.on("timeout", () => { s.destroy(); done("blocked timeout"); });
s.on("error", (e) => done(`blocked ${e.code}`));
EOF

# One probe under the PM2 of the unit; prints its verdict after checking it ran in the unit's cgroup.
probe_in_unit() {
  local out="$work/probe-$1"
  rm -f "$out"
  pm2 delete egress-probe >/dev/null 2>&1 || true
  pm2 start "$work/probe.js" --name egress-probe --interpreter node --no-autorestart -- "$out" >/dev/null
  for _ in $(seq 1 30); do [ -s "$out" ] && break; sleep 1; done
  pm2 delete egress-probe >/dev/null 2>&1 || true
  [ -s "$out" ] || die "$1: the probe under PM2 wrote nothing in 30 s"
  [ "$(sed -n 1p "$out")" = "0::$cgroup" ] || die "$1: the probe ran in $(sed -n 1p "$out"), not in the cgroup of $unit ($cgroup)"
  sed -n 2p "$out"
}
probe_here() {
  node "$work/probe.js" "$work/probe-here" && sed -n 2p "$work/probe-here"
}

before="$(probe_in_unit before)"
echo "a process of $unit before the rule: $before"
[ "$before" = reached ] || die "before the rule a process of $unit does not reach the internet ($before); nothing would be proven"

path="${cgroup#/}"
sudo iptables -I OUTPUT -o "$iface" -m cgroup --path "$path" -j DROP
sudo iptables -C OUTPUT -o "$iface" -m cgroup --path "$path" -j DROP || die "the IPv4 rule is not in OUTPUT"
if [ -n "$(ip -6 route show default 2>/dev/null)" ]; then
  iface6="$(ip -6 route show default | awk '{ print $5; exit }')"
  sudo ip6tables -I OUTPUT -o "$iface6" -m cgroup --path "$path" -j DROP
  sudo ip6tables -C OUTPUT -o "$iface6" -m cgroup --path "$path" -j DROP || die "the IPv6 rule is not in OUTPUT"
  echo "IPv6: the same rule on $iface6"
else
  echo "IPv6: no default route on this host; no IPv6 rule"
fi
echo "rule: OUTPUT -o $iface -m cgroup --path $path -j DROP"

after="$(probe_in_unit after)"
echo "a process of $unit after the rule: $after"
# The rule drops silently, so the probe can only time out; a socket error (an unreachable network, say) would be another
# cause and is not read as the rule.
[ "$after" = "blocked timeout" ] || die "after the rule a process of $unit gave '$after', not the timeout the rule causes"
outside="$(probe_here)"
echo "this shell, outside $unit, after the rule: $outside"
[ "$outside" = reached ] || die "the rule cut more than $unit: this shell does not reach the internet ($outside)"

# The daemon that was running when the way out was cut, then a new daemon process that starts with no way out.
bash "$HERE/daemon.sh" --wait "$VERSION" >"$work/ready-1" || die "the daemon is not ready with its way out cut"
first="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).ravi)' "$work/ready-1")"
echo "the running daemon (pid $first) is still ready with its way out cut"
pm2 restart ravi >/dev/null
# The readiness receipt counts only when the process PM2 runs now wrote it after it started, so the receipt of the daemon
# before the restart does not pass this wait.
bash "$HERE/daemon.sh" --wait "$VERSION" >"$work/ready-2" || die "after pm2 restart ravi the daemon is not ready with its way out cut"
second="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).ravi)' "$work/ready-2")"
[ "$second" != "$first" ] || die "after pm2 restart ravi the ready daemon is still pid $first"
[ "$(ravi --version)" = "$VERSION" ] || die "ravi --version is not $VERSION"
again="$(probe_in_unit restarted)"
[ "$again" = "blocked timeout" ] || die "after the restart a process of $unit gave '$again', not the timeout the rule causes"
echo "after pm2 restart ravi: a new daemon (pid $second, was $first) wrote its own readiness receipt with its way out cut; a process of $unit is still blocked ($again)"
