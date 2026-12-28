#!/usr/bin/env bash
# Pack what install.sh needs from this repository into one archive, to copy to the machine next to the image:
#
#   deploy/standalone/bundle.sh [output.tar.gz]      # default: ravi-standalone-<commit>.tar.gz in the current directory
#
# On the machine:
#
#   mkdir ravi-standalone && tar -xzf ravi-standalone-<commit>.tar.gz -C ravi-standalone
#   sudo ravi-standalone/deploy/standalone/install.sh --image-tar console.tar.gz --address <ip>
#
# The archive is made from the commit HEAD, never from the working tree, so it can be rebuilt (byte for byte with GNU
# tar) and says exactly what is installed (installation.json records that commit). Commit first. It holds the
# installer, the open modules' manifests the scheduler reads its jobs from, and SOURCE_REVISION: no Console source, no secret.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The Console app root (two levels up) and where it sits in the repository: `apps/console/` inside the Ravi
# repository, empty when the app is the repository root. Paths below are relative to the app either way.
APP="$(cd "$HERE/../.." && pwd)"
REPO="$(git -C "$APP" rev-parse --show-toplevel)"
PREFIX="$(git -C "$APP" rev-parse --show-prefix)"
REVISION="$(git -C "$REPO" rev-parse HEAD)"
OUTPUT="${1:-$PWD/ravi-standalone-${REVISION:0:7}.tar.gz}"

if [ -n "$(git -C "$APP" status --porcelain -- deploy/standalone modules)" ]; then
  echo "bundle.sh: warning: uncommitted changes under deploy/standalone or modules are NOT in the archive (it is made from HEAD ${REVISION:0:7})" >&2
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

git -C "$REPO" archive --format=tar "HEAD:${PREFIX}" -- deploy/standalone 'modules/*/module.json' | tar -x -C "$WORK"
# The browser flows of the end-to-end workflow run on a CI runner, not on the machine.
rm -rf "$WORK/deploy/standalone/e2e"
# The standalone install is the open distribution: only the manifests of open modules go in, so the archive holds the
# same module set as the open image and no cloud module's description, jobs or crons. A manifest that does not read as
# JSON, or has no "distribution", stops the bundle instead of being kept or dropped by guess.
command -v python3 >/dev/null 2>&1 || {
  echo "bundle.sh: python3 is required on the build machine to keep only the open modules' manifests" >&2
  exit 1
}
for manifest in "$WORK"/modules/*/module.json; do
  distribution="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["distribution"])' "$manifest")" || {
    echo "bundle.sh: cannot read the distribution of $manifest" >&2
    exit 1
  }
  case "$distribution" in
    oss) ;;
    cloud) rm -r "$(dirname "$manifest")" ;;
    *) echo "bundle.sh: unknown distribution \"$distribution\" in $manifest" >&2; exit 1 ;;
  esac
done
printf '%s\n' "$REVISION" >"$WORK/SOURCE_REVISION"

case "$OUTPUT" in /*) ;; *) OUTPUT="$PWD/$OUTPUT" ;; esac
# A fixed order and no owner or time: the same commit gives the same archive.
tar --sort=name --mtime='1970-01-01 00:00:00Z' --owner=0 --group=0 --numeric-owner -czf "$OUTPUT" -C "$WORK" . 2>/dev/null \
  || tar -czf "$OUTPUT" -C "$WORK" .
echo "$OUTPUT"
