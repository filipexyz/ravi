#!/usr/bin/env bash
# Materializes the production tree that scripts/pack-github-release.ts turns into
# one platform package: the npm "files" set, package.json, and the production
# dependencies installed for THIS host (native packages included).
# Run after `bun run build` and the WhatsApp sidecar build, from the repo root.
# The tree holds regular files only: no symlinks, no hard links, no lockfile.
set -euo pipefail

out="${1:?usage: assemble-tree.sh <empty output dir>}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

mkdir -p "$out"
if [ -n "$(ls -A "$out")" ]; then
  echo "assemble-tree: output directory must be empty: $out" >&2
  exit 1
fi

for required in dist/bundle/index.js dist/tui/index.js dist/sidecars/whatsapp/SHA256SUMS bin/ravi package.json bun.lock; do
  if [ ! -f "$root/$required" ]; then
    echo "assemble-tree: missing $required (build first)" >&2
    exit 1
  fi
done

mkdir -p "$out/bin" "$out/dist"
cp "$root/package.json" "$out/package.json"
cp "$root/README.md" "$out/README.md"
cp "$root/LICENSE" "$out/LICENSE"
cp "$root/bin/ravi" "$out/bin/ravi"
chmod 0755 "$out/bin/ravi"
cp -R "$root/dist/bundle" "$out/dist/bundle"
cp -R "$root/dist/tui" "$out/dist/tui"
cp -R "$root/dist/sidecars" "$out/dist/sidecars"

# Production dependencies for this host only. --ignore-scripts: nothing from the
# registry runs here. copyfile: no hard links into the Bun cache (the packer and the
# consumer both require nlink == 1).
cp "$root/bun.lock" "$out/bun.lock"
(cd "$out" && bun install --production --frozen-lockfile --ignore-scripts --backend=copyfile)
rm -f "$out/bun.lock"
rm -rf "$out/node_modules/.bin" "$out/node_modules/.cache"

# Size cuts that the runtime never loads (measured on 3.261221.51: 1,069 MB raw).
# 1. musl builds of the native packages: this package is for a glibc host
#    (the platform names say -gnu); the consumer only requires the glibc ones.
case "$(uname -s)" in
  Linux) find "$out/node_modules" -mindepth 1 -maxdepth 2 -type d -name '*-linux-*-musl' -prune -print -exec rm -rf {} + ;;
esac
# 2. Only what the bundles load at run time: EXTERNALS + this platform's native
#    packages and their dependency closure (everything else is inside dist/).
#    The packaged package.json then declares only EXTERNALS.
bun "$root/scripts/release/prune-to-externals.ts" "$out"
# 2b. Type declarations, source maps and docs inside dependencies that keep runtime
#    code (about half of the ~40k files; see prune-node-modules.ts for what stays).
bun "$root/scripts/release/prune-node-modules.ts" "$out/node_modules"
# 3. Source maps of our own bundles (debug aid only; ~40 MB).
find "$out/dist" -type f -name '*.map' -delete
# 4. WhatsApp sidecars of the other three platforms; SHA256SUMS keeps only this
#    host's line, so it still checks the file that ships.
case "$(uname -s)" in Darwin) sos=darwin ;; Linux) sos=linux ;; *) echo "assemble-tree: unsupported OS" >&2; exit 1 ;; esac
case "$(uname -m)" in arm64 | aarch64) sarch=arm64 ;; x86_64 | amd64) sarch=amd64 ;; *) echo "assemble-tree: unsupported arch" >&2; exit 1 ;; esac
host_target="$sos-$sarch"
side="$out/dist/sidecars/whatsapp"
test -x "$side/$host_target/ravi-whatsapp-sidecar"
for d in "$side"/*/; do
  [ "$(basename "$d")" = "$host_target" ] || rm -rf "$d"
done
grep " $host_target/" "$side/SHA256SUMS" > "$side/SHA256SUMS.host"
test -s "$side/SHA256SUMS.host"
mv -f "$side/SHA256SUMS.host" "$side/SHA256SUMS"
if command -v sha256sum > /dev/null 2>&1; then (cd "$side" && sha256sum -c SHA256SUMS); else (cd "$side" && shasum -a 256 -c SHA256SUMS); fi

# The package format only carries regular files, each with a single link, and
# only directories that hold files (the consumer rejects empty directories).
find "$out" -type l -print -delete
while IFS= read -r -d '' f; do
  cp -p "$f" "$f.single" && mv -f "$f.single" "$f"
done < <(find "$out" -type f -links +1 -print0)
find "$out" -depth -type d -empty -delete
bad="$(find "$out" ! -type f ! -type d -print -quit)"
if [ -n "$bad" ]; then
  echo "assemble-tree: unsupported entry $bad" >&2
  exit 1
fi
echo "assemble-tree: $(find "$out" -type f | wc -l) files, $(du -sh "$out" | cut -f1)"
