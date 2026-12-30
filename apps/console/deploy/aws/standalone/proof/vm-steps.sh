#!/usr/bin/env bash
# The on-machine half of aws-proof: one fixed step per call, as the ubuntu user, over `ssh -T`.
#
#   vm-steps.sh <step> [argument]
#
# aws-proof sends this file from its own trusted tree (origin/dev), never from the commit under test. Every step writes
# its full output under ~/aws-proof-private (mode 0700) and prints to stdout only lines of the form
#
#   RESULT <check> <pass|fail|inconclusive> <code>
#
# which is all aws-proof reads back. The temporary owner password, the new password, the device code, the screenshots
# and the browser session never leave the machine; the machine is destroyed at the end of the round.
set -euo pipefail
set +x
umask 077

PRIVATE="$HOME/aws-proof-private"
mkdir -p "$PRIVATE"
chmod 700 "$PRIVATE"
STEP="${1:-}"
ARG="${2:-}"

result() { printf 'RESULT %s %s %s\n' "$1" "$2" "$3"; }
quiet() { "$@" >>"$PRIVATE/$STEP.log" 2>&1; }

export PATH="$HOME/.ravi/distribution/current/bin:$HOME/.bun/bin:$HOME/ravi-proof/node/bin:/usr/local/bin:/usr/bin:/bin"

INSTALL_ROOT="${AWS_PROOF_INSTALL_ROOT:-/opt/ravi-standalone}"
installed_revision() {
  local read='import json,sys; print(json.load(open(sys.argv[1])).get("sourceRevision", ""))'
  sudo -n python3 -I -c "$read" "$INSTALL_ROOT/installation.json" 2>>"$PRIVATE/$STEP.log" || true # guard:root-reader
}

public_ip() {
  local token
  token="$(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)"
  curl -fsS -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/public-ipv4
}

case "$STEP" in
  ready)
    if quiet cloud-init status --wait; then result machine.ready pass ok; else result machine.ready fail cloud_init; exit 1; fi
    ;;

  received)
    # The hashes of what arrived; aws-proof compares them with what it sent.
    src="$(sha256sum "$HOME/console-src.tar.gz" 2>>"$PRIVATE/$STEP.log" | cut -d' ' -f1 || true)"
    bundle="$(sha256sum "$HOME/bundle.tar.gz" 2>>"$PRIVATE/$STEP.log" | cut -d' ' -f1 || true)"
    release="$( (cd "$HOME/ravi-release" && sha256sum -- * | LC_ALL=C sort) 2>>"$PRIVATE/$STEP.log" | sha256sum | cut -d' ' -f1 || true)"
    for pair in "console_src $src" "bundle $bundle" "release $release"; do
      if [[ "${pair#* }" =~ ^[0-9a-f]{64}$ ]]; then result "artifacts.${pair%% *}" pass "${pair#* }"; else result "artifacts.${pair%% *}" fail unreadable; exit 1; fi
    done
    ;;

  docker)
    # The image is built here, so Docker comes first; install.sh would install it the same way later.
    if command -v docker >/dev/null 2>&1 && sudo docker compose version >/dev/null 2>&1; then
      result docker.present pass already
    elif quiet sh -c 'curl -fsSL https://get.docker.com | sudo sh' && sudo docker compose version >/dev/null 2>&1; then
      result docker.present pass installed
    else
      result docker.present fail install_failed; exit 1
    fi
    ;;

  build)
    rm -rf "$HOME/console-src" && mkdir -p "$HOME/console-src"
    if quiet tar -xzf "$HOME/console-src.tar.gz" -C "$HOME/console-src" \
      && quiet sudo docker build --platform linux/amd64 -f "$HOME/console-src/Dockerfile.selfhost" -t ravi-console:proof "$HOME/console-src" \
      && quiet sh -c "sudo docker save ravi-console:proof | gzip > '$HOME/console.tar.gz'"; then
      image="$(sudo docker image inspect --format '{{.Id}}' ravi-console:proof 2>>"$PRIVATE/$STEP.log" | tr ':' '-')"
      if [[ "$image" =~ ^sha256-[0-9a-f]{64}$ ]]; then result console.image pass "$image"; else result console.image fail no_digest; exit 1; fi
    else
      result console.image fail build_failed; exit 1
    fi
    ;;

  ravi)
    # ARG is the release version, checked on the operator's computer before the files were sent.
    [[ "$ARG" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { result ravi.cli fail bad_version; exit 1; }
    if ! command -v bun >/dev/null 2>&1; then
      quiet sh -c 'curl -fsSL https://bun.sh/install | bash' || { result ravi.cli fail bun_install; exit 1; }
    fi
    cd "$HOME/ravi-release"
    if quiet install -m 600 ravi-trust-anchor.json "$HOME/.ravi-release-trust-linux-x64-gnu.json" \
      && quiet bun --no-install --no-env-file --config=/dev/null ravi-stage-from-dir.js "$HOME/ravi-release" --version "$ARG" \
      && quiet bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --next --fresh --execute; then
      got="$(ravi --version 2>>"$PRIVATE/$STEP.log" | awk 'NF {print $NF}' | tail -n 1)"
      if [ "$got" = "$ARG" ]; then result ravi.cli pass version_match; else result ravi.cli fail version_mismatch; exit 1; fi
      # What is installed, as the machine sees it: aws-proof compares it with what was asked for.
      result ravi.version pass "$got"
    else
      result ravi.cli fail bootstrap_failed; exit 1
    fi
    ;;

  install)
    rm -rf "$HOME/ravi-standalone" && mkdir -p "$HOME/ravi-standalone"
    quiet tar -xzf "$HOME/bundle.tar.gz" -C "$HOME/ravi-standalone" || { result install.exit fail bundle_unpack; exit 1; }
    # The installer prints the temporary password once: the line is dropped before anything is written.
    if sudo "$HOME/ravi-standalone/deploy/standalone/install.sh" --image-tar "$HOME/console.tar.gz" --owner-email owner@example.test 2>&1 \
      | sed -E 's/^( *Password ).*/\1(removed by aws-proof)/' >>"$PRIVATE/$STEP.log"; then
      result install.exit pass zero
    else
      result install.exit fail nonzero; exit 1
    fi
    # The commit the installer recorded. Its directory is root's (0700): read the one field as root, check its shape.
    revision="$(installed_revision)"
    if [[ "$revision" =~ ^[0-9a-f]{40}$ ]]; then result console.revision pass "$revision"; else result console.revision fail unreadable; exit 1; fi
    # The image the running Console container was started from: aws-proof compares it with the image built here.
    running="$(sudo docker ps --filter label=com.docker.compose.project=ravi-standalone --filter label=com.docker.compose.service=console \
      --format '{{.ID}}' 2>>"$PRIVATE/$STEP.log" | head -n 1 || true)"
    image=""
    if [ -n "$running" ]; then image="$(sudo docker inspect --format '{{.Image}}' "$running" 2>>"$PRIVATE/$STEP.log" | tr ':' '-' || true)"; fi
    if [[ "$image" =~ ^sha256-[0-9a-f]{64}$ ]]; then result console.running_image pass "$image"; else result console.running_image fail not_running; exit 1; fi
    if quiet ravi daemon status; then result daemon.status pass ready; else result daemon.status fail not_ready; exit 1; fi
    ;;

  revision)
    # The same reading install uses, alone: the test of the reader runs it against a root-owned fixture.
    revision="$(installed_revision)"
    if [[ "$revision" =~ ^[0-9a-f]{40}$ ]]; then result console.revision pass "$revision"; else result console.revision fail unreadable; exit 1; fi
    ;;

  curls)
    ip="$(public_ip)"
    probe() { curl -sk -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 20 "$1" 2>>"$PRIVATE/$STEP.log" || true; }
    check() { # name, url, expected code, expected redirect (exact; one ending in "?" is followed by a query)
      local got code target
      got="$(probe "$2")"; code="${got%% *}"; target="${got#* }"
      [[ "$code" =~ ^[0-9]{3}$ ]] || code=000
      [ "$code" = "$3" ] || { result "$1" fail "code_$code"; return 1; }
      case "$4" in
        "") ;;
        *\?) if ! { [[ "$target" == "$4"?* ]] && [[ "${target#"$4"}" != */* ]]; }; then result "$1" fail redirect_target; return 1; fi ;;
        *) [ "$target" = "$4" ] || { result "$1" fail redirect_target; return 1; } ;;
      esac
      result "$1" pass "code_$3"
    }
    rc=0
    check console.root "https://$ip/" 307 "https://$ip/login?returnTo=%2F" || rc=1
    check console.login "https://$ip/login" 307 "https://$ip/sign-in" || rc=1
    check console.signin "https://$ip/sign-in" 307 "https://$ip:8443/realms/ravi/protocol/openid-connect/auth?" || rc=1
    check idp.openid "https://$ip:8443/realms/ravi/.well-known/openid-configuration" 200 "" || rc=1
    check idp.admin "https://$ip:8443/admin/" 404 "" || rc=1
    issuer="$(curl -sk --max-time 20 "https://$ip:8443/realms/ravi/.well-known/openid-configuration" 2>>"$PRIVATE/$STEP.log" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("issuer",""))' 2>>"$PRIVATE/$STEP.log" || true)"
    if [ "$issuer" = "https://$ip:8443/realms/ravi" ]; then result idp.issuer pass match; else result idp.issuer fail mismatch; rc=1; fi
    exit "$rc"
    ;;

  browser)
    if quiet "$HOME/browser-tools.sh" "$HOME/flows.mjs"; then result browser.tools pass ready; else result browser.tools fail setup_failed; exit 1; fi
    ;;

  onboarding)
    ip="$(public_ip)"
    spki="$(openssl s_client -connect "$ip:443" </dev/null 2>/dev/null | openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)"
    printf '%s' "$spki" >"$PRIVATE/spki"
    owner_password="$(sudo cat /opt/ravi-standalone/secrets/owner-password)"
    new_password="$(openssl rand -hex 16)Aa1"
    cd "$HOME/ravi-proof/pw"
    if ORIGIN="https://$ip" OWNER_EMAIL=owner@example.test OWNER_PASSWORD="$owner_password" NEW_PASSWORD="$new_password" \
      SPKI="$spki" OUT_DIR="$PRIVATE/browser" STORAGE_STATE="$PRIVATE/owner-session.json" \
      node flows.mjs onboarding >>"$PRIVATE/$STEP.log" 2>&1; then
      result owner.onboarding pass password_changed
    else
      result owner.onboarding fail flow_failed; exit 1
    fi
    ;;

  link)
    ip="$(public_ip)"
    spki="$(cat "$PRIVATE/spki")"
    export NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/ravi-standalone.crt
    ravi login --console "https://$ip" --no-open >"$PRIVATE/ravi-login.out" 2>&1 &
    login_pid=$!
    code=""
    for _ in $(seq 1 60); do
      code="$(sed -n 's/^Code: //p' "$PRIVATE/ravi-login.out" | head -n 1)"
      [ -n "$code" ] && break
      sleep 1
    done
    if [ -z "$code" ]; then kill "$login_pid" 2>/dev/null || true; result ravi.login fail no_code; exit 1; fi
    if ! (cd "$HOME/ravi-proof/pw" && ORIGIN="https://$ip" SPKI="$spki" USER_CODE="$code" OUT_DIR="$PRIVATE/browser" \
      STORAGE_STATE="$PRIVATE/owner-session.json" node flows.mjs approve >>"$PRIVATE/$STEP.log" 2>&1); then
      kill "$login_pid" 2>/dev/null || true; result ravi.login fail approve_failed; exit 1
    fi
    if wait "$login_pid"; then result ravi.login pass approved; else result ravi.login fail login_exit; exit 1; fi
    if ravi whoami --console "https://$ip" --json >"$PRIVATE/whoami.json" 2>>"$PRIVATE/$STEP.log" \
      && python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); s=json.dumps(d); sys.exit(0 if "Ravi Standalone" in s else 1)' "$PRIVATE/whoami.json"; then
      result ravi.whoami pass org_match
    else
      result ravi.whoami fail org_mismatch; exit 1
    fi
    if quiet ravi projects create standalone --name Standalone --console "https://$ip" --execute --json; then
      result ravi.project pass created
    else
      result ravi.project fail create_failed; exit 1
    fi
    if quiet ravi bases list --project standalone --console "https://$ip" --json; then
      result ravi.bases pass exit_zero
    else
      result ravi.bases fail nonzero; exit 1
    fi
    ;;

  cleanup)
    rm -f "$PRIVATE/owner-session.json" "$PRIVATE/ravi-login.out" "$PRIVATE/spki"
    if [ -e "$PRIVATE/owner-session.json" ]; then result vm.cleanup fail session_left; exit 1; fi
    result vm.cleanup pass session_removed
    ;;

  *)
    result vm.step fail unknown_step; exit 2
    ;;
esac
