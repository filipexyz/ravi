#!/usr/bin/env bash
# The installer never installs the Ravi CLI. Ravi is distributed as signed GitHub releases, and the `ravi.bot` package on npm is
# not ours any more, so the script used to run `bun add -g ravi.bot@next` and now has to refuse that path. This checks, with
# the installer's own functions and with the installer itself (no Docker, nothing installed):
#
#   - a host whose invoking user has no Ravi is refused BEFORE anything changes (no installation directory, no host record);
#   - a ravi that runs is accepted; the launcher of a signed release (~/.ravi/distribution/current/bin/ravi) raises no warning, any
#     other path is accepted with a warning that its origin is not verified, and a ravi that does not run is refused;
#   - the old --ravi-channel option, which chose an npm tag, is refused with its own message.
#
# Run as root on Linux (the installer insists on both):  sudo bash deploy/standalone/e2e/ravi-required.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL="$HERE/../install.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILED=0

check() { # check <name> <command...>: ok when the command succeeds
  local name="$1"
  shift
  if "$@"; then echo "ok: $name"; else echo "FAILED: $name" >&2; FAILED=1; fi
}
has() { printf '%s' "$1" | grep -q -- "$2"; } # has <text> <phrase>
not_has() { ! has "$1" "$2"; }

# install.sh defines its functions and runs nothing when it is sourced with RAVI_STANDALONE_LIB=1 from another script
# (the same way e2e/bare-ubuntu-pm2.sh uses it), so the call goes through a script file.
cat >"$TMP/call.sh" <<'EOF'
#!/usr/bin/env bash
# call.sh <install.sh> <function>: install.sh must see no arguments, or its option parser would refuse them.
set -euo pipefail
install="$1"
function_name="$2"
set --
RAVI_STANDALONE_LIB=1 . "$install"
"$function_name"
EOF

# The login shell of the invoking user (root here, SUDO_USER unset) reads HOME: a throwaway home with no Ravi in it, and a
# PATH that holds nothing but the system directories.
export HOME="$TMP/home"
mkdir -p "$HOME"
unset SUDO_USER
export PATH=/usr/bin:/bin
if command -v ravi >/dev/null 2>&1; then echo "a ravi is already on the PATH: this check needs a host without one" >&2; exit 1; fi

# 1. require_ravi, with no Ravi: refuses, says why and where to go.
set +e
out="$(bash "$TMP/call.sh" "$INSTALL" require_ravi 2>&1)"
status=$?
set -e
check "require_ravi refuses when the user has no Ravi" [ "$status" -ne 0 ]
check "the refusal names the signed releases" has "$out" 'signed GitHub releases'
check "the refusal points to docs/start/install" has "$out" 'docs/start/install'
check "the refusal says nothing was changed" has "$out" 'Nothing was changed'

# 2. require_ravi and check_ravi, with the Ravi of a signed release (the layout ravi-bootstrap.js --fresh leaves, which is
# not on the PATH).
mkdir -p "$HOME/.ravi/distribution/current/bin"
printf '#!/bin/sh\necho "3.0.0-check"\n' >"$HOME/.ravi/distribution/current/bin/ravi"
chmod 755 "$HOME/.ravi/distribution/current/bin/ravi"
set +e
out="$(bash "$TMP/call.sh" "$INSTALL" require_ravi 2>&1)"
status=$?
bash "$TMP/call.sh" "$INSTALL" check_ravi >/dev/null 2>&1
status_check=$?
set -e
check "require_ravi accepts the Ravi of a signed release" [ "$status" -eq 0 ]
check "check_ravi accepts it too" [ "$status_check" -eq 0 ]
check "the version of that Ravi is logged" has "$out" '3.0.0-check'
check "the path of that Ravi is logged" has "$out" "$HOME/.ravi/distribution/current/bin/ravi"
check "the launcher of a signed release raises no warning" not_has "$out" 'WARNING'

# 2b. A ravi that is only in ~/.bun/bin is accepted, but flagged: the script cannot say where it came from.
mkdir -p "$HOME/.bun/bin"
mv "$HOME/.ravi/distribution/current/bin/ravi" "$HOME/.bun/bin/ravi"
set +e
out="$(bash "$TMP/call.sh" "$INSTALL" require_ravi 2>&1)"
status=$?
set -e
check "a ravi outside the signed-release launcher is still accepted" [ "$status" -eq 0 ]
check "...with a warning that its origin is not verified" has "$out" 'does not verify where it came from'

# 2c. A ravi that is found but does not run is a different refusal from "no ravi".
printf '#!/bin/sh\nexit 1\n' >"$HOME/.bun/bin/ravi"
set +e
out="$(bash "$TMP/call.sh" "$INSTALL" require_ravi 2>&1)"
status=$?
set -e
check "a ravi that does not run is refused" [ "$status" -ne 0 ]
check "...saying it does not run, not that it is missing" has "$out" 'does not run'
check "...and that nothing was changed" has "$out" 'Nothing was changed'
rm -rf "$HOME/.ravi" "$HOME/.bun"

# 3. The whole installer on a host without Ravi: refused at the start, and nothing was created.
if [ -e /etc/ravi-standalone-root ]; then record_before=1; else record_before=0; fi
set +e
out="$(bash "$INSTALL" --root "$TMP/installation" --address 203.0.113.10 2>&1)"
status=$?
set -e
if [ -e /etc/ravi-standalone-root ]; then record_after=1; else record_after=0; fi
check "the installer exits 1 when there is no Ravi" [ "$status" -eq 1 ]
check "...and says why" has "$out" 'no Ravi CLI found'
check "...before installing any host package" not_has "$out" '==> host-packages'
check "...before creating the installation directory" [ ! -e "$TMP/installation" ]
check "...and before writing the host record" [ "$record_before" -eq "$record_after" ]

# 4. The option that chose an npm tag is refused with its own message.
set +e
out="$(bash "$INSTALL" --ravi-channel next 2>&1)"
status=$?
set -e
check "--ravi-channel exits 64" [ "$status" -eq 64 ]
check "...and says Ravi is no longer installed from npm" has "$out" 'no longer installed from npm'

[ "$FAILED" -eq 0 ] || exit 1
echo "ok: the installer asks for a Ravi from a signed release and never installs one from npm"
