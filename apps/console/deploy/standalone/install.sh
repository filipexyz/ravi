#!/usr/bin/env bash
# Install a standalone Ravi Console on THIS machine: one organization, reached by IP.
#
#   sudo ./deploy/standalone/install.sh --image-tar console.tar --address 203.0.113.10
#
# It brings up Console, Postgres, Keycloak, a scheduler and a Caddy proxy with Docker,
# bootstraps the organization and its owner, and starts the Ravi daemon of the invoking user next
# to it (PM2 and a NATS server on 127.0.0.1, no wizard, no Omni). Nothing leaves the machine and no DNS is needed.
# The Ravi CLI itself is not installed here: Ravi comes as signed GitHub releases (docs/start/install), and the
# invoking user must already have it, or pass --skip-ravi.
#
# With --pages-domain (and the Pages image) it also runs Pages: every site on https://<site>.<pages-domain>/, which
# the browsers that open them must resolve to the address (a wildcard record in your DNS, or a hosts entry per site).
#
# It refuses to run over an existing installation and never deletes one. After a failure,
# every step after the files are generated is safe to run again with the same command.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_ROOT="$(cd "$HERE/../.." && pwd)"
ROOT=/opt/ravi-standalone
ADDRESS=""
IMAGE=""
IMAGE_TAR=""
PAGES_DOMAIN=""
PAGES_IMAGE=""
PAGES_IMAGE_TAR=""
OWNER_EMAIL="owner@ravi.local"
ORG_NAME="Ravi Standalone"
INSTALL_DOCKER=1
INSTALL_RAVI=1
INSTALL_DAEMON=1
PROJECT=ravi-standalone
CA_SYSTEM_PATH=/usr/local/share/ca-certificates/ravi-standalone.crt

# The NATS server the daemon needs. This is the version Ravi runs against in production today; the
# release asset is checked against the official SHA256SUMS of that release, pinned here.
NATS_VERSION=v2.12.5
NATS_SHA256_AMD64=f1967bea3fbf6c86273f1a2edf5be65165d795716ae1ac2a14824f19cdc35c20
NATS_SHA256_ARM64=85caf0500b011a31b105fb04992cb350236e2d5935a4d2ea7cc1efe9203aafc2
NATS_INSTALL_PATH=/usr/local/bin/nats-server
NATS_BIN=""

usage() {
  cat <<'EOF'
Usage: install.sh [options]

  --address <ipv4>       The IP the browser reaches (default: the EC2 public IPv4, else the default-route source)
  --image <ref>          Console image already known to Docker (or pullable)
  --image-tar <file>     Console image archive (docker save); --image is then optional
  --pages-domain <name>  Also run Pages, with sites on <site>.<name> (e.g. pages.ravi.internal); needs the Pages image.
                         Pick a name you control or a private one: the installation's CA may sign for it
  --pages-image <ref>    Pages image already known to Docker (built from workers/pages/Dockerfile)
  --pages-image-tar <f>  Pages image archive (docker save); --pages-image is then optional
  --root <dir>           Installation directory, must not exist (default: /opt/ravi-standalone)
  --owner-email <email>  Owner of the organization (default: owner@ravi.local)
  --org-name <name>      Organization name (default: Ravi Standalone)
  --no-docker-install    Fail instead of installing Docker when it is missing
  --skip-ravi            Do not use the Ravi CLI of this machine (and so no daemon): install the Console only
  --skip-daemon          Use the Ravi CLI that is already installed but do not start the Ravi daemon (PM2, NATS)
  -h, --help             This text

The Ravi CLI is not installed by this script: Ravi is distributed as signed GitHub releases, not through npm. Without
--skip-ravi, the invoking user must already have a working Ravi (install it from a signed release: docs/start/install);
the script checks that one runs before it changes anything on the host, and warns when it is not the launcher a signed
release leaves. It does not verify where that Ravi came from.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --address) ADDRESS="${2:?--address needs a value}"; shift 2 ;;
    --image) IMAGE="${2:?--image needs a value}"; shift 2 ;;
    --image-tar) IMAGE_TAR="${2:?--image-tar needs a value}"; shift 2 ;;
    --pages-domain) PAGES_DOMAIN="${2:?--pages-domain needs a value}"; shift 2 ;;
    --pages-image) PAGES_IMAGE="${2:?--pages-image needs a value}"; shift 2 ;;
    --pages-image-tar) PAGES_IMAGE_TAR="${2:?--pages-image-tar needs a value}"; shift 2 ;;
    --root) ROOT="${2:?--root needs a value}"; shift 2 ;;
    --owner-email) OWNER_EMAIL="${2:?--owner-email needs a value}"; shift 2 ;;
    --org-name) ORG_NAME="${2:?--org-name needs a value}"; shift 2 ;;
    --no-docker-install) INSTALL_DOCKER=0; shift ;;
    --skip-ravi) INSTALL_RAVI=0; shift ;;
    --skip-daemon) INSTALL_DAEMON=0; shift ;;
    --ravi-channel)
      echo "install.sh: --ravi-channel selected an npm tag of ravi.bot, and Ravi is no longer installed from npm. Install Ravi from a signed GitHub release (docs/start/install) and run this again." >&2
      exit 64 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "install.sh: unknown option $1" >&2; usage >&2; exit 64 ;;
  esac
done

log() { printf '==> %s\n' "$*"; }
fail() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }
# canonical_root <path>: one slash between the parts and none at the end ("/" stays "/"). The host record is compared
# as text, so "/opt/ravi-standalone/", "/opt//ravi-standalone" and "/opt/ravi-standalone" must name the same directory.
canonical_root() {
  local path="$1"
  while :; do case "$path" in *//*) path="${path%%//*}/${path#*//}" ;; *) break ;; esac; done
  while [ "${#path}" -gt 1 ] && [ "${path%/}" != "$path" ]; do path="${path%/}"; done
  printf '%s' "$path"
}

[ "$(id -u)" -eq 0 ] || fail "run as root (sudo ./deploy/standalone/install.sh ...)"
[ "$(uname -s)" = Linux ] || fail "Linux only"
case "$ROOT" in /*) ;; *) fail "--root must be an absolute path" ;; esac
ROOT="$(canonical_root "$ROOT")"
if [ -e "$ROOT/installed.json" ]; then
  fail "$ROOT is already installed. Nothing was changed. To upgrade it, run deploy/standalone/upgrade.sh from the new bundle (README, Upgrade); removal is not automated yet."
fi
# One installation per host. The Compose project, ports 443 and 8443, the address unit and the Ravi processes belong to
# the host, not to --root: a second installation in another directory would take them over and stop the first one.
# The record names the directory that owns them; only that directory may resume an unfinished installation.
HOST_RECORD=/etc/ravi-standalone-root
if [ -e "$HOST_RECORD" ] && [ "$(canonical_root "$(cat "$HOST_RECORD")")" != "$ROOT" ]; then
  fail "this host already has an installation at $(cat "$HOST_RECORD"); one per host. Nothing was changed. Only after that installation is gone, remove $HOST_RECORD."
fi

# Steps after `prepare` log to a file under the installation; the failing step prints its tail.
# A step runs inside `if !`, where bash ignores `set -e`: every function it calls must say `|| return 1`
# after each command that can fail, or a failure in the middle would be swallowed.
LOG_DIR=""
step() {
  local name="$1"; shift
  local started=$SECONDS
  local out=/dev/stderr
  if [ -n "$LOG_DIR" ]; then out="$LOG_DIR/$name.log"; fi
  log "$name"
  if ! "$@" >"$out" 2>&1; then
    if [ -n "$LOG_DIR" ]; then
      printf '\n--- last lines of %s ---\n' "$out" >&2
      tail -n 40 "$out" >&2
    fi
    fail "step '$name' failed (log: $out). Fix the cause and run the same command again."
  fi
  log "$name ok ($((SECONDS - started))s)"
}

# ---------------------------------------------------------------- host requirements
ensure_packages() {
  local missing=()
  # unzip: the stock Ubuntu cloud images do not have it.
  for tool in curl python3 openssl ip unzip; do command -v "$tool" >/dev/null 2>&1 || missing+=("$tool"); done
  [ ${#missing[@]} -eq 0 ] && return 0
  command -v apt-get >/dev/null 2>&1 || fail "missing ${missing[*]} and no apt-get to install them"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq || return 1
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl python3 openssl iproute2 ca-certificates unzip || return 1
}

ensure_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then return 0; fi
  [ "$INSTALL_DOCKER" -eq 1 ] || fail "Docker with the compose plugin is required (--no-docker-install was given)"
  curl -fsSL https://get.docker.com | sh || return 1
  docker compose version >/dev/null 2>&1 || fail "Docker was installed but the compose plugin is missing"
}

# ---------------------------------------------------------------- the address
valid_ipv4() {
  [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  local octet
  for octet in "${BASH_REMATCH[@]:1}"; do [ "$octet" -le 255 ] || return 1; done
}

detect_address() {
  local token="" found=""
  # EC2 (IMDSv2): the public address is not on any interface of the instance.
  token="$(curl -fsS -m 2 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null || true)"
  if [ -n "$token" ]; then
    found="$(curl -fsS -m 2 -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/public-ipv4 2>/dev/null || true)"
  fi
  if [ -z "$found" ]; then
    found="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}')"
  fi
  printf '%s' "$found"
}

address_is_local() { ip -4 -o addr show | awk '{print $4}' | cut -d/ -f1 | grep -qx "$1"; }

# A public IP behind NAT (EC2) is not local, so the Console and the Ravi CLI of this very machine could not
# reach it at that address. Assigning it to the loopback makes the host answer for it itself, which is
# also how the Console container reaches the IdP at the issuer URL the browser uses.
ensure_local_address() {
  if address_is_local "$ADDRESS"; then return 0; fi
  if [ -d /run/systemd/system ]; then
    cat >/etc/systemd/system/ravi-standalone-address.service <<EOF
[Unit]
Description=Answer locally for the public address of the Ravi standalone installation
After=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/sbin/ip addr add ${ADDRESS}/32 dev lo
ExecStop=/sbin/ip addr del ${ADDRESS}/32 dev lo

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload || return 1
    systemctl enable --now ravi-standalone-address.service || return 1
  else
    ip addr add "${ADDRESS}/32" dev lo || return 1
  fi
  address_is_local "$ADDRESS" || fail "could not make $ADDRESS local to this machine"
}

# ---------------------------------------------------------------- image
load_image() {
  if [ -n "$IMAGE_TAR" ]; then
    [ -f "$IMAGE_TAR" ] || fail "--image-tar $IMAGE_TAR does not exist"
    local loaded
    loaded="$(docker load -i "$IMAGE_TAR" | sed -n 's/^Loaded image: //p' | tail -n 1)" || return 1
    IMAGE="${IMAGE:-$loaded}"
  fi
  [ -n "$IMAGE" ] || fail "give --image or --image-tar"
  docker image inspect "$IMAGE" >/dev/null 2>&1 || docker pull "$IMAGE" || return 1
}

load_pages_image() {
  if [ -n "$PAGES_IMAGE_TAR" ]; then
    [ -f "$PAGES_IMAGE_TAR" ] || fail "--pages-image-tar $PAGES_IMAGE_TAR does not exist"
    local loaded
    loaded="$(docker load -i "$PAGES_IMAGE_TAR" | sed -n 's/^Loaded image: //p' | tail -n 1)" || return 1
    PAGES_IMAGE="${PAGES_IMAGE:-$loaded}"
  fi
  [ -n "$PAGES_IMAGE" ] || fail "--pages-domain needs --pages-image or --pages-image-tar"
  docker image inspect "$PAGES_IMAGE" >/dev/null 2>&1 || docker pull "$PAGES_IMAGE" || return 1
}

# ---------------------------------------------------------------- the stack
compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.json" "$@"; }

wait_for_http() {
  local url="$1" ok_codes="$2" tries="${3:-60}" code="" i
  for ((i = 0; i < tries; i++)); do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$ROOT/secrets/tls/ca.crt" -m 5 "$url" 2>/dev/null || true)"
    case " $ok_codes " in *" $code "*) return 0 ;; esac
    sleep 3
  done
  echo "$url answered '$code', expected one of: $ok_codes" >&2
  return 1
}

verify_stack() {
  wait_for_http "https://${ADDRESS}/login" "200 302 303 307 308" || return 1
  wait_for_http "https://${ADDRESS}:8443/realms/ravi/.well-known/openid-configuration" "200" || return 1
}

# A site that does not exist still answers through the proxy, the Pages runtime and its certificate; the storage answers an
# unsigned request with a refusal. Neither needs DNS here: curl is told the address of the site's host.
verify_pages() {
  local code="" i probe="standalone-probe.${INSTALLED_PAGES_DOMAIN}"
  for ((i = 0; i < 60; i++)); do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$ROOT/secrets/tls/ca.crt" -m 5 \
      --resolve "${probe}:443:${ADDRESS}" "https://${probe}/" 2>/dev/null || true)"
    case "$code" in 2?? | 3?? | 4??) break ;; esac
    sleep 3
  done
  case "$code" in 2?? | 3?? | 4??) ;; *) echo "https://${probe}/ answered '$code' through the proxy" >&2; return 1 ;; esac
  # The store must refuse an unsigned request for the Pages bucket: a 200 would mean it serves without credentials.
  wait_for_http "https://${ADDRESS}:9443/pages/" "403" || return 1
}

# prepare.py's own rules and normalization (one implementation): prints the domain as it will be recorded, or refuses.
checked_pages_domain() {
  python3 "$HERE/prepare.py" --check-pages-domain "$1"
}

installed_pages_domain() {
  python3 -c 'import json,sys; print((json.load(open(sys.argv[1])).get("pages") or {}).get("domain", ""))' "$ROOT/installation.json"
}

trust_ca() {
  cp "$ROOT/secrets/tls/ca.crt" "$CA_SYSTEM_PATH" || return 1
  chmod 644 "$CA_SYSTEM_PATH" || return 1
  if command -v update-ca-certificates >/dev/null 2>&1; then update-ca-certificates >/dev/null || return 1; fi
  cat >/etc/profile.d/ravi-standalone.sh <<EOF
# The private CA of the Ravi standalone installation on this machine.
export NODE_EXTRA_CA_CERTS=${CA_SYSTEM_PATH}
EOF
}

# The PATH where a Ravi of the invoking user lives: the signed-release layout (~/.ravi/distribution/current/bin, which
# `ravi-bootstrap.js --fresh` does not put on the PATH) and Bun's global bin (PM2 is installed there).
# shellcheck disable=SC2016 # expanded later, by the login shell of the invoking user
RAVI_USER_PATH='$HOME/.ravi/distribution/current/bin:$HOME/.bun/bin:$PATH'

# Ravi is not installed from npm any more: a published `ravi.bot` is not ours (the publishing account was blocked and a
# release was flagged as malware). This installer never installs the Ravi CLI; it needs a `ravi` that runs for the
# invoking user, and refuses before it changes anything when there is none. It does NOT verify where that `ravi` came
# from: the one under ~/.ravi/distribution/current/bin is the launcher a signed release leaves, any other path only gets
# a warning, and the operator is the one who knows which release they installed.
require_ravi() {
  local user="${SUDO_USER:-root}" where version managed
  where="$(as_user "export PATH=\"${RAVI_USER_PATH}\"; command -v ravi" 2>/dev/null)" || where=""
  version=""
  [ -z "$where" ] || version="$(as_user "export PATH=\"${RAVI_USER_PATH}\"; ravi --version" 2>/dev/null)" || version=""
  if [ -z "$where" ]; then
    fail "no Ravi CLI found for ${user}. This installer does not install it: Ravi is distributed as signed GitHub releases, not through npm.
  Install Ravi as ${user} from a signed release, then run this command again (docs/start/install: download the release files, check the
  trust anchor, ravi-stage-from-dir.js, then ravi-bootstrap.js --next --fresh --execute); or pass --skip-ravi to install the Console
  without the Ravi CLI. Nothing was changed."
  fi
  if [ -z "$version" ]; then
    fail "the ravi of ${user} at ${where} does not run (ravi --version failed). Fix or reinstall it from a signed release (docs/start/install), then run this command again. Nothing was changed."
  fi
  # shellcheck disable=SC2016 # expanded by the login shell of the invoking user
  managed="$(as_user 'printf %s "$HOME/.ravi/distribution/current/bin/ravi"' 2>/dev/null)" || managed=""
  log "Ravi CLI of ${user}: ${version} (${where})"
  if [ "$where" != "$managed" ]; then
    log "WARNING: that ravi is not the launcher of a signed release (${managed:-~/.ravi/distribution/current/bin/ravi}). This script does not verify where it came from; make sure it is a release you installed from the signed GitHub releases."
  fi
}

# The same check as a step of the installation, so the log of a resumed run says which Ravi the daemon uses.
check_ravi() {
  as_user "export PATH=\"${RAVI_USER_PATH}\"; ravi --version" || return 1
}

# ---------------------------------------------------------------- the Ravi daemon on this host
# The documented path for a host that uses neither WhatsApp nor Omni (docs/start/install.mdx, "Run without
# Omni"): PM2, a NATS server with JetStream on 127.0.0.1, and `ravi daemon start`. The setup wizard is not run.

# as_user <script> [args...]: a login shell, as the user who ran sudo (root when nobody did). The script is one
# argument and never typed into stdin, so a command in it cannot swallow the rest of it.
as_user() {
  local script="$1"
  shift
  if [ "${SUDO_USER:-root}" = root ]; then
    bash -lc "$script" ravi-standalone "$@"
  else
    sudo -u "$SUDO_USER" -H bash -lc "$script" ravi-standalone "$@"
  fi
}

node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true; }

# PM2 runs on Node.js 18 or newer.
ensure_node() {
  local major
  major="$(node_major)"
  if [ -n "$major" ] && [ "$major" -ge 18 ]; then return 0; fi
  command -v apt-get >/dev/null 2>&1 || { echo "Node.js 18 or newer is required by PM2, and there is no apt-get to install it" >&2; return 1; }
  # The package lists may be empty or stale: ensure_packages runs apt-get update only when it installs something.
  DEBIAN_FRONTEND=noninteractive apt-get update -qq || return 1
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs || return 1
  major="$(node_major)"
  if [ -z "$major" ] || [ "$major" -lt 18 ]; then
    echo "the Node.js of this distribution is older than 18 (found: ${major:-none})" >&2
    return 1
  fi
}

download_nats() {
  local dir="$1" arch="$2" sum="$3" name
  name="nats-server-${NATS_VERSION}-linux-${arch}"
  curl -fsSL -o "$dir/nats.tar.gz" "https://github.com/nats-io/nats-server/releases/download/${NATS_VERSION}/${name}.tar.gz" || return 1
  printf '%s  %s\n' "$sum" "$dir/nats.tar.gz" | sha256sum -c - || return 1
  tar -xzf "$dir/nats.tar.gz" -C "$dir" "${name}/nats-server" || return 1
  install -m 0755 "$dir/${name}/nats-server" "$NATS_INSTALL_PATH"
}

# A nats-server already on the machine is used as it is; otherwise the pinned release is installed.
ensure_nats() {
  local arch sum dir status=0
  NATS_BIN="$(command -v nats-server || true)"
  if [ -n "$NATS_BIN" ]; then
    "$NATS_BIN" --version
    return 0
  fi
  case "$(uname -m)" in
    x86_64) arch=amd64; sum="$NATS_SHA256_AMD64" ;;
    aarch64 | arm64) arch=arm64; sum="$NATS_SHA256_ARM64" ;;
    *) echo "no nats-server release is pinned for $(uname -m)" >&2; return 1 ;;
  esac
  dir="$(mktemp -d)" || return 1
  download_nats "$dir" "$arch" "$sum" || status=1
  rm -rf "$dir"
  [ "$status" -eq 0 ] || return 1
  NATS_BIN="$NATS_INSTALL_PATH"
  "$NATS_BIN" --version
}

# Runs as the invoking user, with $1 the private CA, $2 the nats-server and $3 the time zone.
read -r -d '' DAEMON_SCRIPT <<'EOF' || true
set -euo pipefail
export PATH="$HOME/.ravi/distribution/current/bin:$HOME/.bun/bin:$PATH"
ca="$1"; nats_bin="$2"; timezone="$3"

command -v ravi >/dev/null 2>&1 || { echo "ravi is not on the PATH of $(id -un)" >&2; exit 1; }
command -v pm2 >/dev/null 2>&1 || bun add -g pm2

# Bun, which runs the daemon, reads NODE_EXTRA_CA_CERTS from the environment the process is started with: a value set
# inside it later does not count. The ravi CLI loads ~/.ravi/.env into its own environment and hands that whole
# environment to PM2 whenever it starts or restarts the daemon, and `pm2 save` keeps it for a reboot. So the private CA of
# this installation goes in that file, and the daemon is checked for having been born with it (see the workflow).
mkdir -p "$HOME/.ravi/jetstream"
touch "$HOME/.ravi/.env"
chmod 600 "$HOME/.ravi/.env"
grep -q '^NODE_EXTRA_CA_CERTS=' "$HOME/.ravi/.env" || printf 'NODE_EXTRA_CA_CERTS=%s\n' "$ca" >> "$HOME/.ravi/.env"

# NATS with JetStream, on loopback only. Its state is under ~/.ravi/jetstream and nothing here removes it.
pm2 describe nats >/dev/null 2>&1 || pm2 start "$nats_bin" --name nats --interpreter none -- -js -sd "$HOME/.ravi/jetstream" -a 127.0.0.1 -p 4222
nats_up=0
for _ in $(seq 1 30); do
  if (exec 3<>/dev/tcp/127.0.0.1/4222) 2>/dev/null; then nats_up=1; break; fi
  sleep 1
done
if [ "$nats_up" -ne 1 ]; then
  echo "NATS did not answer on 127.0.0.1:4222" >&2
  pm2 logs nats --nostream --lines 40 >&2 || true
  exit 1
fi

# The daemon creates the state database as it starts, and the CLI refuses to create one in real state
# (STATE_SCHEMA_NOT_READY): everything that writes settings or agents comes after the daemon is ready.
ravi daemon start

# "Daemon ready" is what the daemon logs when it is ready; PM2 saying "online" only says it was launched.
# The logs go to a variable first: a `| grep -q` that closes the pipe would fail the pipeline under pipefail.
daemon_online() {
  ravi daemon status --json 2>/dev/null | node -e 'let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => { try { process.exit(JSON.parse(s).ravi?.running === true ? 0 : 1); } catch { process.exit(1); } });'
}
ready=0
for _ in $(seq 1 90); do
  logs="$(ravi daemon logs --tail 300 2>/dev/null || true)"
  if [[ "$logs" == *'Daemon ready'* ]] && daemon_online; then ready=1; break; fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then
  echo "the Ravi daemon did not report ready within three minutes" >&2
  ravi daemon logs --tail 60 >&2 || true
  exit 1
fi

ravi settings set defaultTimezone "$timezone"
pm2 save
ravi agents sync-instructions --agent main --materialize-missing
EOF

start_ravi_daemon() {
  local timezone
  timezone="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
  [ -n "$timezone" ] || timezone="$(cat /etc/timezone 2>/dev/null || true)"
  [ -n "$timezone" ] || timezone=UTC
  as_user "$DAEMON_SCRIPT" "$CA_SYSTEM_PATH" "$NATS_BIN" "$timezone"
}

# PM2 brings its processes back after a reboot through a systemd unit of the user.
enable_pm2_startup() {
  local user home
  if [ ! -d /run/systemd/system ]; then
    echo "systemd is not running here: PM2 will not bring the daemon back after a reboot"
    return 0
  fi
  user="${SUDO_USER:-root}"
  home="$(getent passwd "$user" | cut -d: -f6)"
  [ -n "$home" ] || return 1
  env PATH="$PATH:$home/.bun/bin" "$home/.bun/bin/pm2" startup systemd -u "$user" --hp "$home"
}

# ---------------------------------------------------------------- run
# `RAVI_STANDALONE_LIB=1 . install.sh` defines the functions above and runs nothing. The bare-Ubuntu check calls the real
# ensure_packages, ensure_node and ensure_nats that way, instead of a copy of what they do. Executed, the script never returns here.
if [ "${RAVI_STANDALONE_LIB:-0}" = 1 ] && [ "${BASH_SOURCE[0]}" != "$0" ]; then return 0; fi

log "installing a standalone Ravi Console from $SOURCE_ROOT"
# The Ravi CLI is checked before anything changes on the host: this installer never installs it (see require_ravi).
if [ "$INSTALL_RAVI" -eq 1 ]; then require_ravi; fi
# The Pages domain is checked before anything changes on the host (packages, the address unit, the images): a domain
# prepare.py would refuse stops here. The check is prepare.py's own, so it needs python3 already on the host.
if [ -n "$PAGES_DOMAIN" ]; then
  command -v python3 >/dev/null 2>&1 \
    || fail "--pages-domain is checked with python3 before the installer changes the host, and this host has none. Install python3 (apt-get install -y python3) and run the same command again. Nothing was changed."
  PAGES_DOMAIN="$(checked_pages_domain "$PAGES_DOMAIN")" || fail "--pages-domain was refused (see above). Nothing was changed."
fi
step host-packages ensure_packages
step docker ensure_docker

if [ -z "$ADDRESS" ]; then ADDRESS="$(detect_address)"; fi
valid_ipv4 "$ADDRESS" || fail "could not determine a valid IPv4 address (got '$ADDRESS'); pass --address"
log "address: $ADDRESS"
printf '%s\n' "$ROOT" >"$HOST_RECORD"
step local-address ensure_local_address
step image load_image
if [ -n "$PAGES_DOMAIN" ] || [ -n "$PAGES_IMAGE" ] || [ -n "$PAGES_IMAGE_TAR" ]; then
  [ -n "$PAGES_DOMAIN" ] || fail "--pages-image and --pages-image-tar need --pages-domain"
  step pages-image load_pages_image
fi

if [ ! -e "$ROOT/installation.json" ]; then
  [ ! -e "$ROOT" ] || fail "$ROOT exists but holds no complete installation. Move it aside; it is never deleted or regenerated."
  PAGES_ARGS=()
  if [ -n "$PAGES_DOMAIN" ]; then PAGES_ARGS=(--pages-domain "$PAGES_DOMAIN" --pages-image "$PAGES_IMAGE"); fi
  step prepare python3 "$HERE/prepare.py" --root "$ROOT" --address "$ADDRESS" --source-root "$SOURCE_ROOT" \
    --console-image "$IMAGE" --owner-email "$OWNER_EMAIL" --org-name "$ORG_NAME" "${PAGES_ARGS[@]}"
else
  log "reusing the files generated by an earlier run in $ROOT"
fi
# What runs is what the files say, not the flags of this run: a run that resumes keeps the choice of the first one.
INSTALLED_PAGES_DOMAIN="$(installed_pages_domain)"
if [ -n "$PAGES_DOMAIN" ] && [ "$PAGES_DOMAIN" != "$INSTALLED_PAGES_DOMAIN" ]; then
  fail "$ROOT was generated with Pages domain '${INSTALLED_PAGES_DOMAIN:-none}', not '$PAGES_DOMAIN'. Nothing was changed."
fi
LOG_DIR="$ROOT/logs"
mkdir -p "$LOG_DIR"

step compose-validate compose config --quiet
step infrastructure compose up -d --wait --wait-timeout 420 postgres keycloak
step migrate compose run --rm -T --no-deps console bun scripts/migrate-with-lock.ts
step workflow-schema compose run --rm -T --no-deps console node node_modules/@workflow/world-postgres/bin/setup.js
step identity compose run --rm -T --no-deps -e RAVI_SINGLE_TENANT_BOOTSTRAP=true \
  -v "$ROOT/secrets/bootstrap.json:/run/bootstrap.json:ro" console bun scripts/bootstrap-single-tenant.ts /run/bootstrap.json
if [ -n "$INSTALLED_PAGES_DOMAIN" ]; then
  step applications compose up -d --wait --wait-timeout 300 resolver s3 capture console scheduler pages proxy
else
  step applications compose up -d --wait --wait-timeout 240 console scheduler proxy
fi
step verify verify_stack
if [ -n "$INSTALLED_PAGES_DOMAIN" ]; then step verify-pages verify_pages; fi
step trust-ca trust_ca
if [ "$INSTALL_RAVI" -eq 1 ]; then
  step ravi-cli check_ravi
  if [ "$INSTALL_DAEMON" -eq 1 ]; then
    step node ensure_node
    step nats ensure_nats
    step ravi-daemon start_ravi_daemon
    step ravi-startup enable_pm2_startup
  fi
fi

cp "$ROOT/installation.json" "$ROOT/installed.json"

# The temporary password is shown once. A run after that one only reaches this point if somebody took the marker of a finished
# installation away, and the owner may have replaced the password at the first sign-in by then: showing it again would give a
# dead password as the way in. A first run that was cut short never printed this summary, so it prints the password now.
SHOWN_MARKER="$ROOT/secrets/owner-password.shown"
FIRST_SUMMARY=0
if [ -e "$SHOWN_MARKER" ]; then
  SIGNIN_LINES="  Sign-in   the temporary password was shown by an earlier run, and the owner may have replaced it
            since; the first one is in ${ROOT}/secrets/owner-password (root only)"
else
  FIRST_SUMMARY=1
  SIGNIN_LINES="  Password  $(cat "$ROOT/secrets/owner-password")
            temporary: Keycloak asks for a new one at the first sign-in"
fi

cat <<EOF

Ravi Console is running.

  Console   https://${ADDRESS}/
  Owner     ${OWNER_EMAIL}
${SIGNIN_LINES}
  CA        ${ROOT}/secrets/tls/ca.crt
            private to this installation: trust it in the browser, or accept the warning once

Link the Ravi on this machine to the Console (as ${SUDO_USER:-root}, in a new shell):

  ravi login --console https://${ADDRESS} --no-open

then open the printed URL, sign in and approve the code.
EOF

if [ -n "$INSTALLED_PAGES_DOMAIN" ]; then
  cat <<EOF

Pages runs here: each site is https://<site>.${INSTALLED_PAGES_DOMAIN}/ and the browsers that open one must resolve that
name to ${ADDRESS} (a wildcard record *.${INSTALLED_PAGES_DOMAIN} in your DNS, or a hosts line per site), and trust the
CA above. Publishing from the Ravi on this machine needs no DNS: uploads go to https://${ADDRESS}:9443/.
EOF
fi

if [ "$INSTALL_RAVI" -eq 1 ] && [ "$INSTALL_DAEMON" -eq 1 ]; then
  cat <<'EOF'

The Ravi daemon runs under PM2 (processes: nats, ravi) and comes back after a reboot. To let the agent
main answer a turn, give it a model credential, as the same user (Claude shown; `read -rs` keeps the
token out of your shell history):

  read -rs CLAUDE_TOKEN
  printf '%s' "$CLAUDE_TOKEN" | ravi runtime providers claude configure --stdin --set-provider
  unset CLAUDE_TOKEN
  ravi agents set main provider claude
  ravi daemon restart -m "main uses claude"
  ravi sessions send main "hi" -a main -w
EOF
fi

printf '\nLogs: %s/logs   State: %s/installed.json\n' "$ROOT" "$ROOT"

# The password counts as delivered only once the whole summary has been written. If the output stopped before, the marker is not
# there, and a later run shows it.
if [ "$FIRST_SUMMARY" -eq 1 ]; then : >"$SHOWN_MARKER"; fi
