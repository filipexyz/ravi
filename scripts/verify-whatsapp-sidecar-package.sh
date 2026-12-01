#!/usr/bin/env bash
# Checks that the npm package carries the WhatsApp sidecar the way the release ships it, and that the packaged binary
# for this machine runs. Run it after scripts/build-whatsapp-sidecar.sh (the release job and CI do).
#
#   scripts/verify-whatsapp-sidecar-package.sh
#
# What it proves, from the tarball `npm pack` produces and not from the build directory:
#   - the binary of every target, SHA256SUMS, SOURCE.md, THIRD_PARTY_NOTICES.md, the GPL-3.0 text and the license files
#     are inside the package;
#   - the binaries keep their executable bit in the tarball;
#   - the checksums match after extraction;
#   - the binary for this machine reports the version and commit named in SOURCE.md and finishes --selftest.
# It also prints what the sidecar adds to the tarball, so the package size is a number and not a guess.
#
# SIDECAR_VERIFY_TARGETS overrides the target list (default: the one in build-whatsapp-sidecar.sh), for a local check
# after `build-whatsapp-sidecar.sh --host`.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
sidecar="dist/sidecars/whatsapp"
binary="ravi-whatsapp-sidecar"

if [ ! -d "$sidecar" ]; then
  echo "$sidecar is missing: run scripts/build-whatsapp-sidecar.sh first" >&2
  exit 1
fi

targets="${SIDECAR_VERIFY_TARGETS:-$(sed -n 's/^targets=(\(.*\))$/\1/p' scripts/build-whatsapp-sidecar.sh)}"
if [ -z "$targets" ]; then
  echo "could not read the target list from scripts/build-whatsapp-sidecar.sh" >&2
  exit 1
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/ravi-sidecar-pack.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# --ignore-scripts: `prepack` would rebuild the whole CLI, which this check does not need. The tarball then holds
# bin/ravi, the README and the sidecar, so its size is the sidecar's contribution.
npm pack --ignore-scripts --pack-destination "$tmp" > "$tmp/pack.out" 2> "$tmp/pack.err" || { cat "$tmp/pack.err" >&2; exit 1; }
tgz="$(ls "$tmp"/*.tgz | head -1)"
tar -tzf "$tgz" > "$tmp/files.txt"
tar -tvzf "$tgz" > "$tmp/files-long.txt"

fail=0
need() {
  if ! grep -qE "$1" "$tmp/files.txt"; then
    echo "missing from the package: $2" >&2
    fail=1
  fi
}

for target in $targets; do
  need "^package/$sidecar/$target/$binary\$" "$sidecar/$target/$binary"
  mode="$(grep -E " package/$sidecar/$target/$binary\$" "$tmp/files-long.txt" | awk '{print $1}' | head -1)"
  case "$mode" in
    -rwx*) ;;
    *) echo "the $target binary lost its executable bit in the tarball (mode: ${mode:-none})" >&2; fail=1 ;;
  esac
done
need "^package/$sidecar/SHA256SUMS\$" "SHA256SUMS"
need "^package/$sidecar/SOURCE.md\$" "SOURCE.md"
need "^package/$sidecar/THIRD_PARTY_NOTICES.md\$" "THIRD_PARTY_NOTICES.md"
need "^package/$sidecar/LICENSE-GPL-3.0\$" "LICENSE-GPL-3.0"
need "^package/$sidecar/licenses/ravi-LICENSE-MIT\$" "licenses/ravi-LICENSE-MIT"
need "^package/$sidecar/licenses/go\\.mau\\.fi_libsignal@[^/]+/LICENSE\$" "licenses/go.mau.fi_libsignal@<version>/LICENSE"
need "^package/$sidecar/licenses/go\\.mau\\.fi_whatsmeow@[^/]+/LICENSE\$" "licenses/go.mau.fi_whatsmeow@<version>/LICENSE"
if [ "$fail" != 0 ]; then
  echo "the npm package does not carry the sidecar and its licenses (is dist/sidecars/ in package.json files?)" >&2
  exit 1
fi

mkdir -p "$tmp/x"
tar -xzf "$tgz" -C "$tmp/x" "package/$sidecar" "package/package.json"
(
  cd "$tmp/x/package/$sidecar"
  if command -v sha256sum >/dev/null 2>&1; then sha256sum -c SHA256SUMS > /dev/null; else shasum -a 256 -c SHA256SUMS > /dev/null; fi
)
echo "checksums match after extraction"

# The runner finds the sidecar from where its own module sits: dist/bundle/index.js in the installed package. A fixed
# count of `..` from there landed one directory above the package and the binary was never found, so check the path the
# runner computes for the installed layout against the package that was just packed.
bundle_path="$tmp/x/package/dist/bundle/index.js"
runner_root="$(bun -e 'import { pathToFileURL } from "node:url"; import { packageRootFrom } from "./src/channels/whatsapp/protocol/package-root.ts"; console.log(packageRootFrom(pathToFileURL(process.argv[1]).href))' "$bundle_path")"
if [ "$runner_root" != "$(cd "$tmp/x/package" && pwd -P)" ] && [ "$runner_root" != "$tmp/x/package" ]; then
  echo "the runner would look for the sidecar under $runner_root, not under the package root $tmp/x/package" >&2
  exit 1
fi
echo "the runner resolves the package root from dist/bundle/index.js"

case "$(uname -s)" in Darwin) host_os=darwin ;; Linux) host_os=linux ;; *) host_os="" ;; esac
case "$(uname -m)" in arm64 | aarch64) host_arch=arm64 ;; x86_64 | amd64) host_arch=amd64 ;; *) host_arch="" ;; esac
host_target="$host_os-$host_arch"
ran=0
for target in $targets; do
  if [ "$target" = "$host_target" ]; then
    bin="$tmp/x/package/$sidecar/$target/$binary"
    commit="$(sed -n 's/^- Source commit: //p' "$tmp/x/package/$sidecar/SOURCE.md" | head -1)"
    version="$(sed -n 's/^- Sidecar version: //p' "$tmp/x/package/$sidecar/SOURCE.md" | head -1)"
    line="$("$bin" --version)"
    case "$line" in
      *"$version"*"commit $commit"*) ;;
      *) echo "the packaged $target binary says '$line', SOURCE.md says version $version commit $commit" >&2; exit 1 ;;
    esac
    "$bin" --selftest > /dev/null
    echo "packaged $target binary runs: $line"
    ran=1
  fi
done
if [ "$ran" = 0 ]; then
  echo "note: no packaged binary matches this machine ($host_target); it was not executed"
fi

echo "tarball size: $(wc -c < "$tgz" | tr -d ' ') bytes (bin/ravi, README and the sidecar)"
for target in $targets; do
  size="$(wc -c < "$sidecar/$target/$binary" | tr -d ' ')"
  gz="$(gzip -c "$sidecar/$target/$binary" | wc -c | tr -d ' ')"
  echo "  $target: $size bytes raw, $gz bytes gzip"
done
echo "sidecar package check passed"
