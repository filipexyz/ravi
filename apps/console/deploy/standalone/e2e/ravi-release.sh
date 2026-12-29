#!/usr/bin/env bash
# The Ravi CLI of the invoking user from a signed GitHub release, the way docs/start/install.mdx says, so that the installer
# can start the daemon (install.sh never installs the CLI). Run as the user that will run Ravi, not as root:
#
#   RAVI_RELEASE_BOOTSTRAP_SHA256=<sha256> RAVI_RELEASE_STAGE_SHA256=<sha256> RAVI_RELEASE_MANIFEST_SHA256=<sha256> \
#     bash deploy/standalone/e2e/ravi-release.sh <version> <empty directory>
#
# It downloads the release files for linux-x64-gnu and, before running anything from them, checks the sha256 of the two
# release tools (ravi-bootstrap.js, ravi-stage-from-dir.js) and of the release manifest against the pinned values, checks
# that the release's catalog names this version as the head of `next` with that manifest, and compares the release's trust
# anchor with the copy on the `main` branch of the repository. Any difference stops it. Then it installs the anchor in the
# home, imports the release (ravi-stage-from-dir.js) and installs it on a fresh account (ravi-bootstrap.js --next --fresh);
# the bootstrap checks the release's signatures against the anchor. It does not run `gh attestation verify` on the two
# tools (docs/start/install.mdx, step 4): the pinned sha256 stand in for it here.
set -euo pipefail

VERSION="${1:?release version, for example 3.261222.4}"
DIR="${2:?an empty directory for the release files}"
PLATFORM=linux-x64-gnu
REPO=filipexyz/ravi

[ "$(id -u)" -ne 0 ] || { echo "ravi-release.sh: run it as the user that will run Ravi, not as root" >&2; exit 1; }
[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "ravi-release.sh: only $PLATFORM is pinned here" >&2; exit 1; }
command -v gh >/dev/null || { echo "ravi-release.sh: gh is needed to download the release" >&2; exit 1; }
command -v bun >/dev/null || { echo "ravi-release.sh: bun is needed to run the release tools" >&2; exit 1; }
command -v jq >/dev/null || { echo "ravi-release.sh: jq is needed to read the release catalog" >&2; exit 1; }
BOOTSTRAP_SHA256="${RAVI_RELEASE_BOOTSTRAP_SHA256:?pinned sha256 of ravi-bootstrap.js}"
STAGE_SHA256="${RAVI_RELEASE_STAGE_SHA256:?pinned sha256 of ravi-stage-from-dir.js}"
MANIFEST_SHA256="${RAVI_RELEASE_MANIFEST_SHA256:?pinned sha256 of the release manifest}"
mkdir -p "$DIR"
[ -z "$(ls -A "$DIR")" ] || { echo "ravi-release.sh: $DIR is not empty" >&2; exit 1; }
DIR="$(cd "$DIR" && pwd -P)" # the release tools run from another directory below

gh release download "v$VERSION" -R "$REPO" -D "$DIR" \
  -p ravi-bootstrap.js -p ravi-stage-from-dir.js -p ravi-trust-anchor.json \
  -p "ravi-next-$VERSION-$PLATFORM.bin.gz" -p "ravi-next-$VERSION-$PLATFORM.json" -p "ravi-next-catalog-$PLATFORM.json"

# Nothing from the release runs before its bytes match the pinned values.
pinned() { # pinned <file> <sha256>
  local actual
  actual="$(sha256sum "$1" | awk '{print $1}')"
  [ "$actual" = "$2" ] || { echo "ravi-release.sh: $(basename "$1") has sha256 $actual, pinned $2" >&2; exit 1; }
}
pinned "$DIR/ravi-bootstrap.js" "$BOOTSTRAP_SHA256"
pinned "$DIR/ravi-stage-from-dir.js" "$STAGE_SHA256"
pinned "$DIR/ravi-next-$VERSION-$PLATFORM.json" "$MANIFEST_SHA256"
# The catalog the bootstrap follows must name this version as the head of next, with that manifest.
jq -er --arg v "$VERSION" --arg p "$PLATFORM" --arg h "$MANIFEST_SHA256" '.payload | fromjson
  | (.heads.next == $v) and ([.releases[] | select(.channel == "next" and .version == $v and .platform == $p and .sha256 == $h)] | length == 1)' \
  "$DIR/ravi-next-catalog-$PLATFORM.json" >/dev/null \
  || { echo "ravi-release.sh: the catalog does not name $VERSION, with the pinned manifest, as the head of next" >&2; exit 1; }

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
[ "$version" = "$VERSION" ] || { echo "ravi-release.sh: installed ravi says $version, expected exactly $VERSION" >&2; exit 1; }
echo "ravi-release.sh: Ravi $VERSION from the signed release; tools and manifest match the pinned sha256, anchor equal to main's"
