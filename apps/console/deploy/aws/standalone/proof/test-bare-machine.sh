#!/usr/bin/env bash
# The proof's browser tools on a bare machine. It runs INSIDE a bare ubuntu:24.04 container, as root; the workflow
# .github/workflows/console-standalone-proof-tools.yml starts it:
#
#   docker run --rm -v "$PWD:/repo:ro" ubuntu:24.04 bash /repo/apps/console/deploy/aws/standalone/proof/test-bare-machine.sh /repo
#
# A CI runner already has a recent Node.js, which is exactly what hides the problem browser-tools.sh solves, so this
# rebuilds the EC2 as the proof finds it: the installer has left the distribution's Node.js (for PM2), the user is a
# sudoer, and nothing else is there. Then it checks that:
#   1. the distribution's Node.js is older than 20 (the premise), and PM2, set up as install.sh does, runs a process on it;
#   2. without the script, Playwright 1.64.1 refuses to run on it (the failure the script exists for);
#   3. a wrong SHA-256 in the script stops it before anything is unpacked;
#   4. with the script, the Node.js it brings is the pinned one and a headless Chromium loads a page;
#   5. the system Node.js is what it was, and a second run changes nothing.
#
# The single quotes in the calls to as_ubuntu are on purpose: those scripts run in another shell, as another user.
# shellcheck disable=SC2016
set -euo pipefail

REPO="${1:?usage: test-bare-machine.sh <path of the repository>}"
SCRIPT="$REPO/apps/console/deploy/aws/standalone/proof/browser-tools.sh"
FLOWS="$REPO/apps/console/deploy/standalone/e2e/flows.mjs"
export DEBIAN_FRONTEND=noninteractive

step() { printf '\n==> %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
pass() { printf 'ok: %s\n' "$*"; }
# as_ubuntu '<script>' [args...]: the script runs as the user "ubuntu", with the args as $1, $2...
as_ubuntu() { sudo -u ubuntu -H bash -euo pipefail -c "$1" bash "${@:2}"; }

step "the machine as the installer leaves it"
apt-get update -qq
apt-get install -y -qq nodejs npm curl ca-certificates sudo >/dev/null
# The ubuntu:24.04 image already has the user "ubuntu", as the EC2 image does.
id ubuntu >/dev/null 2>&1 || useradd -m -s /bin/bash ubuntu
mkdir -p /home/ubuntu
chown ubuntu:ubuntu /home/ubuntu
printf 'ubuntu ALL=(ALL) NOPASSWD:ALL\n' >/etc/sudoers.d/ubuntu
chmod 0440 /etc/sudoers.d/ubuntu
system_node="$(node -v)"
major="${system_node#v}"
major="${major%%.*}"
[ "$major" -lt 20 ] || fail "the distribution's Node.js is now $system_node: the premise of browser-tools.sh has changed, revisit it"
pass "the distribution's Node.js is $system_node"

# The only thing the installer needs that Node.js for is PM2 (the Ravi daemon itself runs on Bun). CI never ran PM2 on
# it: the runner has a recent Node.js and install.sh returns before it installs one. So it is set up here as a real
# machine has it: Bun from its own installer (the prerequisite of a signed-release Ravi, docs/start/install), then PM2
# with Bun, as install.sh does when PM2 is missing.
step "PM2 runs a process on that Node.js"
apt-get install -y -qq unzip jq >/dev/null
as_ubuntu '
  curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1
  export PATH="$HOME/.bun/bin:$PATH"
  bun add -g pm2 >/dev/null 2>&1
  pm2 start /usr/bin/sleep --name probe --interpreter none -- 600 >/dev/null
  status="$(pm2 jlist | jq -r ".[] | select(.name==\"probe\") | .pm2_env.status")"
  pm2 delete probe >/dev/null
  pm2 kill >/dev/null
  [ "$status" = online ]
' || fail "PM2 did not run a process on the distribution's Node.js $system_node: the installer leaves a machine the daemon cannot be supervised on"
pass "PM2 runs a process on Node.js $system_node"

step "without the script, Playwright refuses this Node.js"
as_ubuntu '
  mkdir -p ~/control && cd ~/control
  npm init -y >/dev/null
  npm install --no-audit --no-fund playwright@1.64.1 >/dev/null 2>&1
  if npx playwright --version >out.txt 2>&1; then cat out.txt; exit 1; fi
  cat out.txt
  grep -qi "node.js 20" out.txt
' || fail "Playwright 1.64.1 did not refuse the distribution's Node.js with a Node.js 20 message: revisit browser-tools.sh"
pass "Playwright 1.64.1 refuses Node.js $system_node"

step "a wrong SHA-256 stops the script before it unpacks anything"
zeros="0000000000000000000000000000000000000000000000000000000000000000"
sed -e "s/^NODE_SHA256_X64=.*/NODE_SHA256_X64=$zeros/" -e "s/^NODE_SHA256_ARM64=.*/NODE_SHA256_ARM64=$zeros/" "$SCRIPT" >/tmp/browser-tools-wrong-hash.sh
if as_ubuntu 'bash /tmp/browser-tools-wrong-hash.sh "$1" >/tmp/wrong-hash.log 2>&1' "$FLOWS"; then
  fail "the script went on with a Node.js archive that does not match its SHA-256"
fi
grep -q "does not match the SHA-256" /tmp/wrong-hash.log || { cat /tmp/wrong-hash.log; fail "the script failed, but not on the SHA-256 check"; }
[ ! -e /home/ubuntu/ravi-proof/node ] || fail "the script unpacked Node.js although its SHA-256 did not match"
pass "a wrong SHA-256 is refused and nothing is unpacked"

step "the script"
as_ubuntu 'bash "$1" "$2"' "$SCRIPT" "$FLOWS"

step "what it left"
want="$(sed -n 's/^NODE_VERSION=//p' "$SCRIPT")"
got="$(as_ubuntu '"$HOME/ravi-proof/node/bin/node" -v')"
[ "$got" = "$want" ] || fail "the Node.js of the flows is $got, expected $want"
[ "$(node -v)" = "$system_node" ] || fail "the system Node.js changed"
pass "the flows run on Node.js $got, the system keeps $system_node"

step "a second run changes nothing"
as_ubuntu 'bash "$1" "$2" >"$HOME/second-run.log" 2>&1' "$SCRIPT" "$FLOWS"
grep -q "already in" /home/ubuntu/second-run.log || { cat /home/ubuntu/second-run.log; fail "the second run did not recognise the Node.js it had unpacked"; }
pass "the second run keeps what is there"

printf '\nAll checks passed.\n'
