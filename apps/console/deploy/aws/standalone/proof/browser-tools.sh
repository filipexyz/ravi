#!/usr/bin/env bash
# The browser that the proof's scripted flows need, on the machine: a Node.js of their own, Playwright and Chromium.
#
#   browser-tools.sh <path to flows.mjs>
#
# Playwright 1.64.1 needs Node.js 20 or newer. The installer puts on the machine only what PM2 needs, which on Ubuntu
# 24.04 is the distribution's Node.js 18, and PM2 and the daemon must keep it. So the flows run on a Node.js of their
# own: the official release, checked against the SHA-256 written below, unpacked under ~/ravi-proof/node.
#
# Everything it creates is under ~/ravi-proof (RAVI_PROOF_HOME to move it) and nothing outside it is ever removed.
# Run it as the user who will run the flows, with sudo for apt (the libraries of Chromium). Safe to run again.
set -euo pipefail

NODE_VERSION=v22.23.5
NODE_SHA256_X64=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
NODE_SHA256_ARM64=2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09
PLAYWRIGHT_VERSION=1.64.1

PROOF_HOME="${RAVI_PROOF_HOME:-$HOME/ravi-proof}"
NODE_DIR="$PROOF_HOME/node"
PW_DIR="$PROOF_HOME/pw"

log() { printf '==> %s\n' "$*"; }
fail() { printf 'browser-tools.sh: %s\n' "$*" >&2; exit 1; }

FLOWS="${1:-}"
[ -n "$FLOWS" ] || fail "usage: browser-tools.sh <path to flows.mjs>"
[ -f "$FLOWS" ] || fail "no such file: $FLOWS"
[ "$(id -u)" -ne 0 ] || fail "run it as the user who will run the flows, not as root"
[ "$(uname -s)" = Linux ] || fail "Linux only"
command -v curl >/dev/null 2>&1 || fail "curl is missing"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is missing"

case "$(uname -m)" in
  x86_64) arch=x64; sha="$NODE_SHA256_X64" ;;
  aarch64 | arm64) arch=arm64; sha="$NODE_SHA256_ARM64" ;;
  *) fail "no Node.js release is pinned for $(uname -m)" ;;
esac

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

ensure_node() {
  if [ "$("$NODE_DIR/bin/node" -v 2>/dev/null || true)" = "$NODE_VERSION" ]; then
    log "Node.js $NODE_VERSION is already in $NODE_DIR"
    return 0
  fi
  if ! command -v xz >/dev/null 2>&1; then
    log "installing xz-utils, to unpack the Node.js release"
    sudo apt-get update -qq
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xz-utils
  fi
  log "downloading Node.js $NODE_VERSION ($arch)"
  curl -fsSL -o "$WORK/node.tar.xz" "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-${arch}.tar.xz"
  printf '%s  %s\n' "$sha" "$WORK/node.tar.xz" | sha256sum -c - >/dev/null \
    || fail "the Node.js archive does not match the SHA-256 pinned in this script: nothing was unpacked"
  mkdir -p "$PROOF_HOME"
  rm -rf "$NODE_DIR"
  mkdir -p "$NODE_DIR"
  tar -xJf "$WORK/node.tar.xz" -C "$NODE_DIR" --strip-components=1
  [ "$("$NODE_DIR/bin/node" -v)" = "$NODE_VERSION" ] || fail "the unpacked Node.js is not $NODE_VERSION"
}

ensure_playwright() {
  export PATH="$NODE_DIR/bin:$PATH"
  mkdir -p "$PW_DIR"
  cd "$PW_DIR"
  [ -f package.json ] || npm init -y >/dev/null
  npm install --no-audit --no-fund "playwright@${PLAYWRIGHT_VERSION}"
  npx playwright install --with-deps chromium
  cp "$FLOWS" "$PW_DIR/flows.mjs"
}

# A headless Chromium that loads a page: the proof that the three pieces above work together on this machine.
self_check() {
  cat >"$PW_DIR/smoke.cjs" <<'EOF'
const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent("<title>ready</title>");
  const title = await page.title();
  await browser.close();
  if (title !== "ready") throw new Error(`unexpected page title: ${title}`);
  console.log("headless Chromium loads a page");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
EOF
  node "$PW_DIR/smoke.cjs"
  node --check "$PW_DIR/flows.mjs"
}

ensure_node
ensure_playwright
self_check

cat <<EOF

Ready. In every shell that runs the flows:

  export PATH="$NODE_DIR/bin:\$PATH"
  cd $PW_DIR

The system Node.js, the one PM2 and the daemon use, was not touched.
EOF
