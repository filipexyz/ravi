#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: sudo install-managed-runtime-control.sh \
  --release-id ID --release-dir DIR --deck-sdk-dir DIR --ravi-sdk-dir DIR \
  --bun-bin FILE --provider-key-file FILE

The provider credential is read from a root-readable file. Never pass its value
as an argument or environment variable.
EOF
}

release_id=""
release_dir=""
deck_sdk_dir=""
ravi_sdk_dir=""
bun_bin=""
provider_key_file=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --release-id) release_id="$2"; shift 2 ;;
    --release-dir) release_dir="$2"; shift 2 ;;
    --deck-sdk-dir) deck_sdk_dir="$2"; shift 2 ;;
    --ravi-sdk-dir) ravi_sdk_dir="$2"; shift 2 ;;
    --bun-bin) bun_bin="$2"; shift 2 ;;
    --provider-key-file) provider_key_file="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[[ ${EUID} -eq 0 ]] || { echo "Run as root." >&2; exit 2; }
[[ "$release_id" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$ ]] || { echo "--release-id is invalid." >&2; exit 2; }
[[ -f "$release_dir/managed-runtime-control.js" ]] || { echo "runtime-control bundle is missing." >&2; exit 2; }
[[ -f "$release_dir/managed-provider-broker.js" ]] || { echo "provider broker bundle is missing." >&2; exit 2; }
[[ -d "$deck_sdk_dir" && -d "$ravi_sdk_dir" ]] || { echo "generated SDK directory is missing." >&2; exit 2; }
[[ -x "$bun_bin" ]] || { echo "--bun-bin must be executable." >&2; exit 2; }
[[ -f "$provider_key_file" ]] || { echo "--provider-key-file is missing." >&2; exit 2; }
[[ -f /etc/ravi-runtime-control/deck.env ]] || { echo "Deck environment is missing." >&2; exit 2; }
[[ -f /etc/ravi-runtime-control/runtime-control.env ]] || { echo "runtime-control environment is missing." >&2; exit 2; }

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
runtime_user=ravi-runtime-control
broker_user=ravi-provider-broker

getent group "$runtime_user" >/dev/null || groupadd --system "$runtime_user"
id -u "$runtime_user" >/dev/null 2>&1 || useradd --system --gid "$runtime_user" --home-dir /var/lib/ravi-runtime-control --shell /usr/sbin/nologin "$runtime_user"
getent group "$broker_user" >/dev/null || groupadd --system "$broker_user"
id -u "$broker_user" >/dev/null 2>&1 || useradd --system --gid "$broker_user" --home-dir /var/lib/ravi-provider-broker --shell /usr/sbin/nologin "$broker_user"
usermod -a -G "$runtime_user" "$broker_user"

install -d -m 0755 -o root -g root /opt/ravi-runtime-control/releases /usr/local/libexec
install -d -m 0750 -o "$runtime_user" -g "$runtime_user" /var/lib/ravi-runtime-control
install -d -m 0750 -o "$runtime_user" -g "$runtime_user" /var/lib/ravi-runtime-control/provider-broker
install -d -m 0700 -o "$runtime_user" -g "$runtime_user" /var/lib/ravi-runtime-control/credentials
install -d -m 0755 -o root -g root /var/lib/ravi-runtime-control/bin /var/lib/ravi-runtime-control/sdk
install -d -m 0700 -o root -g root /etc/ravi-provider-broker

target=/opt/ravi-runtime-control/releases/$release_id
rm -rf "$target"
install -d -m 0755 -o root -g root "$target"
install -m 0644 -o root -g root "$release_dir/managed-runtime-control.js" "$target/managed-runtime-control.js"
install -m 0644 -o root -g root "$release_dir/managed-provider-broker.js" "$target/managed-provider-broker.js"
install -m 0755 -o root -g root "$bun_bin" /var/lib/ravi-runtime-control/bin/bun

rm -rf /var/lib/ravi-runtime-control/sdk/deck.next /var/lib/ravi-runtime-control/sdk/ravi.next
cp -a "$deck_sdk_dir" /var/lib/ravi-runtime-control/sdk/deck.next
cp -a "$ravi_sdk_dir" /var/lib/ravi-runtime-control/sdk/ravi.next
chown -R root:"$runtime_user" /var/lib/ravi-runtime-control/sdk/deck.next /var/lib/ravi-runtime-control/sdk/ravi.next
find /var/lib/ravi-runtime-control/sdk/deck.next /var/lib/ravi-runtime-control/sdk/ravi.next -type d -exec chmod 0750 {} +
find /var/lib/ravi-runtime-control/sdk/deck.next /var/lib/ravi-runtime-control/sdk/ravi.next -type f -exec chmod 0640 {} +
rm -rf /var/lib/ravi-runtime-control/sdk/deck /var/lib/ravi-runtime-control/sdk/ravi
mv /var/lib/ravi-runtime-control/sdk/deck.next /var/lib/ravi-runtime-control/sdk/deck
mv /var/lib/ravi-runtime-control/sdk/ravi.next /var/lib/ravi-runtime-control/sdk/ravi

install -m 0644 -o root -g root "$script_dir/provider-broker.env" /etc/ravi-provider-broker/broker.env
install -m 0400 -o root -g root "$provider_key_file" /etc/ravi-provider-broker/openai-api-key
install -m 0755 -o root -g root "$script_dir/ravi-managed-provider-firewall" /usr/local/libexec/ravi-managed-provider-firewall
install -m 0644 -o root -g root "$script_dir/ravi-managed-provider-firewall.service" /etc/systemd/system/ravi-managed-provider-firewall.service
install -m 0644 -o root -g root "$script_dir/ravi-managed-provider-broker.service" /etc/systemd/system/ravi-managed-provider-broker.service
install -m 0644 -o root -g root "$script_dir/managed-runtime-control.service" /etc/systemd/system/ravi-managed-runtime-control.service

ln -sfn "$target" /opt/ravi-runtime-control/current.next
mv -Tf /opt/ravi-runtime-control/current.next /opt/ravi-runtime-control/current

systemctl daemon-reload
systemctl enable ravi-managed-provider-firewall.service ravi-managed-provider-broker.service ravi-managed-runtime-control.service
systemctl restart ravi-managed-provider-firewall.service
systemctl restart ravi-managed-provider-broker.service
systemctl restart ravi-managed-runtime-control.service
systemctl is-active --quiet ravi-managed-provider-firewall.service
systemctl is-active --quiet ravi-managed-provider-broker.service
systemctl is-active --quiet ravi-managed-runtime-control.service

broker_ready=0
for _ in {1..10}; do
  if curl --fail --silent --show-error --max-time 15 http://127.0.0.1:7443/health >/dev/null; then
    broker_ready=1
    break
  fi
  sleep 1
done
[[ $broker_ready -eq 1 ]] || { echo "provider broker health check failed." >&2; exit 1; }
