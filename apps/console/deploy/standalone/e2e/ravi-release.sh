#!/usr/bin/env bash
# The Ravi CLI of the invoking user from a signed GitHub release, the way docs/start/install.mdx says, so that the installer
# can start the daemon (install.sh never installs the CLI). Run as the user that will run Ravi, not as root:
#
#   bash deploy/standalone/e2e/ravi-release.sh <version> <empty directory>
#
# It downloads the release files for linux-x64-gnu, compares the release's trust anchor with the copy on the `main` branch of
# the repository (stops if they differ), installs the anchor in the home, imports the release (ravi-stage-from-dir.js) and
# installs it on a fresh account (ravi-bootstrap.js --next --fresh). The bootstrap checks the release's signatures against
# the anchor. It does not run `gh attestation verify` on the two tools: that needs a token with attestation read, which
# this workflow does not ask for.
set -euo pipefail

VERSION="${1:?release version, for example 3.261222.4}"
DIR="${2:?an empty directory for the release files}"
PLATFORM=linux-x64-gnu
REPO=filipexyz/ravi

[ "$(id -u)" -ne 0 ] || { echo "ravi-release.sh: run it as the user that will run Ravi, not as root" >&2; exit 1; }
[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "ravi-release.sh: only $PLATFORM is pinned here" >&2; exit 1; }
command -v gh >/dev/null || { echo "ravi-release.sh: gh is needed to download the release" >&2; exit 1; }
command -v bun >/dev/null || { echo "ravi-release.sh: bun is needed to run the release tools" >&2; exit 1; }
mkdir -p "$DIR"
[ -z "$(ls -A "$DIR")" ] || { echo "ravi-release.sh: $DIR is not empty" >&2; exit 1; }

gh release download "v$VERSION" -R "$REPO" -D "$DIR" \
  -p ravi-bootstrap.js -p ravi-stage-from-dir.js -p ravi-trust-anchor.json \
  -p "ravi-next-$VERSION-$PLATFORM.bin.gz" -p "ravi-next-$VERSION-$PLATFORM.json" -p "ravi-next-catalog-$PLATFORM.json"

# The anchor of the release must be the one of the repository's main branch, byte for byte.
gh api -H 'Accept: application/vnd.github.raw' "repos/$REPO/contents/release/trust-anchor.json?ref=main" >"$DIR.main-anchor.json"
cmp "$DIR/ravi-trust-anchor.json" "$DIR.main-anchor.json" \
  || { echo "ravi-release.sh: the release's trust anchor differs from release/trust-anchor.json on main" >&2; exit 1; }
rm -f "$DIR.main-anchor.json"
install -m 600 "$DIR/ravi-trust-anchor.json" "$HOME/.ravi-release-trust-$PLATFORM.json"

tools="$(mktemp -d)"
cp "$DIR/ravi-stage-from-dir.js" "$DIR/ravi-bootstrap.js" "$tools/"
(cd "$tools" && bun --no-install --no-env-file --config=/dev/null ravi-stage-from-dir.js "$DIR" --version "$VERSION")
(cd "$tools" && bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --next --fresh --execute)
rm -rf "$tools"

version="$("$HOME/.ravi/distribution/current/bin/ravi" --version)"
case "$version" in *"$VERSION"*) ;; *) echo "ravi-release.sh: installed ravi says $version, expected $VERSION" >&2; exit 1 ;; esac
echo "ravi-release.sh: Ravi $VERSION from the signed release, anchor equal to main's"
