#!/usr/bin/env bash
# The part of the Ravi daemon bring-up that the end-to-end run cannot see: a GitHub runner already has a recent Node.js and
# every tool the installer asks for, a stock Ubuntu 24.04 image has none of them, and the installer then takes the `nodejs`
# of the distribution (18.x). This script runs inside a bare ubuntu:24.04 container, as root, with deploy/standalone mounted
# read-only at /standalone:
#
#   docker run --rm -v "$PWD/deploy/standalone:/standalone:ro" ubuntu:24.04 bash /standalone/e2e/bare-ubuntu-pm2.sh
#
# It calls the installer's own functions, not a copy of what they do: sourcing install.sh with RAVI_STANDALONE_LIB=1 defines
# them and runs nothing. So the apt packages (ensure_packages), Node.js 18+ (ensure_node) and the pinned, checksummed
# nats-server (ensure_nats) are the real ones, followed by what the daemon step does with them: the installer of Bun, PM2 from
# Bun, and NATS with JetStream under PM2 on the loopback. What it cannot reach is Docker (get.docker.com needs a host).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

# shellcheck source=deploy/standalone/install.sh
RAVI_STANDALONE_LIB=1 . /standalone/install.sh

ensure_packages
for tool in curl python3 openssl ip unzip; do
  command -v "$tool" >/dev/null 2>&1 || { echo "$tool is still missing after ensure_packages"; exit 1; }
done

if command -v node >/dev/null 2>&1; then echo "a bare image should have no node, found $(node --version)"; exit 1; fi
ensure_node
node_version="$(node --version)"
echo "node $node_version"
case "$node_version" in v18.* | v2[0-9].*) ;; *) echo "unexpected node $node_version"; exit 1 ;; esac

curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1
export PATH="$HOME/.bun/bin:$PATH"
echo "bun $(bun --version)"
bun add -g pm2 >/dev/null
echo "pm2 $(pm2 --version)"

ensure_nats
test -x "$NATS_BIN"

mkdir -p "$HOME/.ravi/jetstream"
pm2 start "$NATS_BIN" --name nats --interpreter none -- -js -sd "$HOME/.ravi/jetstream" -a 127.0.0.1 -p 4222 >/dev/null
for _ in $(seq 1 30); do
  if (exec 3<>/dev/tcp/127.0.0.1/4222) 2>/dev/null; then break; fi
  sleep 1
done
(exec 3<>/dev/tcp/127.0.0.1/4222) 2>/dev/null || { echo "NATS did not answer on 127.0.0.1:4222"; pm2 logs nats --nostream --lines 30 || true; exit 1; }

# PM2 says what it holds, and keeps it across a save: what `pm2 resurrect` brings back after a reboot.
status="$(pm2 jlist | node -e 'let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => { const list = JSON.parse(s.slice(s.indexOf("["))); console.log(list.filter((p) => p.name === "nats").map((p) => p.pm2_env.status).join(",")); });')"
echo "nats under PM2: $status"
test "$status" = online
pm2 save >/dev/null
test -s "$HOME/.pm2/dump.pm2"
echo "ok: node $node_version, PM2 $(pm2 --version), NATS under PM2 on the loopback, state saved"
