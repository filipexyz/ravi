#!/usr/bin/env bash
# Builds the WhatsApp sidecar (sidecars/whatsapp, Go) for the platforms Ravi supports, together with everything the
# GPL-3.0 asks us to ship next to the binary.
#
#   scripts/build-whatsapp-sidecar.sh            build all targets into dist/sidecars/whatsapp/<os>-<arch>/
#   scripts/build-whatsapp-sidecar.sh --check    the same build into a temp dir that is deleted afterwards (local check)
#   scripts/build-whatsapp-sidecar.sh --host     build only the host platform (local development)
#
# Output (dist/sidecars/whatsapp/ in the default mode):
#   <os>-<arch>/ravi-whatsapp-sidecar   one binary per platform
#   SHA256SUMS                          checksums of the binaries, relative to this directory
#   SOURCE.md                           exact commit, repository and the command that rebuilds the binary
#   THIRD_PARTY_NOTICES.md              why the binary is GPL-3.0 and the table of linked modules (checked against go list)
#   LICENSE-GPL-3.0                     the GPL-3.0 text (the LICENSE of go.mau.fi/libsignal at the pinned version)
#   licenses/<module>@<version>/        the LICENSE/COPYING/NOTICE files of every linked module, copied from the module
#                                       cache at the version pinned in go.mod, plus licenses/ravi-LICENSE-MIT
#
# The binary is pure Go (CGO_ENABLED=0, modernc sqlite), so one machine builds every target. Output is reproducible:
# -trimpath, no build id; the version comes from package.json unless SIDECAR_VERSION is set and the commit from git
# unless SIDECAR_COMMIT is set. Keep the target list in sync with SIDECAR_TARGETS in
# src/channels/whatsapp/protocol/sidecar-binary.ts (a test compares them).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
src="$root/sidecars/whatsapp"
targets=(darwin-arm64 darwin-amd64 linux-amd64 linux-arm64)
binary="ravi-whatsapp-sidecar"
mode="all"
case "${1:-}" in
  --check) mode="check" ;;
  --host) mode="host" ;;
  "") ;;
  *) echo "usage: $0 [--check|--host]" >&2; exit 2 ;;
esac

if ! command -v go >/dev/null 2>&1; then
  echo "go toolchain not found (see sidecars/whatsapp/go.mod for the required version)" >&2
  exit 1
fi

version="${SIDECAR_VERSION:-}"
if [ -z "$version" ]; then
  version="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$root/package.json" | head -1)"
fi
version="${version:-0.0.0-dev}"

commit="${SIDECAR_COMMIT:-}"
if [ -z "$commit" ]; then
  commit="$(git -C "$root" rev-parse HEAD 2>/dev/null || true)"
fi
commit="${commit:-unknown}"
repo_url="${SIDECAR_REPO_URL:-https://github.com/filipexyz/ravi}"

if [ "$mode" = "host" ]; then
  host_os="$(go env GOOS)"
  host_arch="$(go env GOARCH)"
  targets=("${host_os}-${host_arch}")
fi

if [ "$mode" = "check" ]; then
  out="$(mktemp -d "${TMPDIR:-/tmp}/ravi-sidecar-check.XXXXXX")"
else
  out="$root/dist/sidecars/whatsapp"
fi
if [ "$mode" = "all" ]; then
  rm -rf "$out"
fi
work="$(mktemp -d "${TMPDIR:-/tmp}/ravi-sidecar-work.XXXXXX")"
cleanup() {
  rm -rf "$work"
  if [ "$mode" = "check" ]; then rm -rf "$out"; fi
}
trap cleanup EXIT

# path|version|dir of every module linked into the binary of any target. The main module and the standard library
# (no module) are left out; a module linked on one platform only is still shipped, so every target is listed.
list_linked_modules() {
  local target os arch
  for target in "${targets[@]}"; do
    os="${target%-*}"
    arch="${target#*-}"
    (cd "$src" && GOOS="$os" GOARCH="$arch" CGO_ENABLED=0 go list -deps \
      -f '{{with .Module}}{{if not .Main}}{{.Path}}|{{.Version}}|{{.Dir}}{{end}}{{end}}' ./...)
  done | sort -u | sed '/^$/d'
}

# The table in THIRD_PARTY_NOTICES.md has to describe exactly the modules that are linked: no module missing, none stale.
check_notices_table() {
  local list="$1" notices="$src/THIRD_PARTY_NOTICES.md" path ver dir missing="" rows total
  while IFS='|' read -r path ver dir; do
    if ! grep -qF "\`$path\` $ver |" "$notices"; then missing="$missing $path@$ver"; fi
  done < "$list"
  rows="$(grep -c '^| `' "$notices" || true)"
  total="$(wc -l < "$list" | tr -d ' ')"
  if [ -n "$missing" ] || [ "$rows" != "$total" ]; then
    echo "sidecars/whatsapp/THIRD_PARTY_NOTICES.md does not match go list -deps (table rows: $rows, linked modules: $total)." >&2
    [ -z "$missing" ] || echo "not in the table:$missing" >&2
    echo "Regenerate the table from: go list -deps ./... in sidecars/whatsapp (all four targets)." >&2
    return 1
  fi
}

# Copies the license files of every linked module from the module cache. A module without any license file fails the
# build: shipping a binary we cannot attribute is exactly what this step exists to prevent.
collect_licenses() {
  local list="$1" dest="$2/licenses" path ver dir key f found missing="" gpl mpl
  mkdir -p "$dest"
  while IFS='|' read -r path ver dir; do
    key="$(printf '%s' "$path" | tr '/' '_')@$ver"
    found=0
    for f in "$dir"/LICENSE* "$dir"/LICENCE* "$dir"/COPYING* "$dir"/NOTICE* "$dir"/PATENTS*; do
      [ -f "$f" ] || continue
      mkdir -p "$dest/$key"
      cp "$f" "$dest/$key/$(basename "$f")"
      chmod 0644 "$dest/$key/$(basename "$f")"
      found=1
    done
    if [ "$found" = 0 ]; then missing="$missing $path@$ver"; fi
  done < "$list"
  if [ -n "$missing" ]; then
    echo "no license file found in the module cache for:$missing" >&2
    return 1
  fi

  # The copyleft texts are the point: assert their content, not only their presence.
  gpl="$(ls "$dest"/go.mau.fi_libsignal@*/LICENSE 2>/dev/null | head -1 || true)"
  if [ -z "$gpl" ] || ! grep -q "GNU GENERAL PUBLIC LICENSE" "$gpl" || ! grep -q "Version 3" "$gpl"; then
    echo "the go.mau.fi/libsignal LICENSE is missing or is not the GPL-3.0 text" >&2
    return 1
  fi
  mpl="$(ls "$dest"/go.mau.fi_whatsmeow@*/LICENSE 2>/dev/null | head -1 || true)"
  if [ -z "$mpl" ] || ! grep -q "Mozilla Public License" "$mpl"; then
    echo "the go.mau.fi/whatsmeow LICENSE is missing or is not the MPL-2.0 text" >&2
    return 1
  fi
  cp "$gpl" "$2/LICENSE-GPL-3.0"
  chmod 0644 "$2/LICENSE-GPL-3.0"
  cp "$root/LICENSE" "$dest/ravi-LICENSE-MIT"
  chmod 0644 "$dest/ravi-LICENSE-MIT"
}

write_source_md() {
  local dest="$1"
  cat > "$dest/SOURCE.md" <<EOF
# Corresponding source of ravi-whatsapp-sidecar

The binaries in this directory are built from the source below. The binary links \`go.mau.fi/libsignal\` (GPL-3.0), so
the binary as a whole is distributed under the GNU General Public License v3.0 (\`LICENSE-GPL-3.0\`). The Ravi code
around it is MIT and talks to the sidecar as a separate program over stdin/stdout (JSON Lines).

- Sidecar version: ${version}
- Source commit: ${commit}
- Repository: ${repo_url}
- Source of this binary: ${repo_url}/tree/${commit}/sidecars/whatsapp (Go module \`github.com/filipexyz/ravi/sidecars/whatsapp\`;
  \`go.mod\` and \`go.sum\` pin every dependency)
- Built with: $(cd "$src" && go env GOVERSION)

## Rebuild it

\`\`\`bash
git clone ${repo_url}.git
cd ravi
git checkout ${commit}
SIDECAR_VERSION=${version} SIDECAR_COMMIT=${commit} scripts/build-whatsapp-sidecar.sh
\`\`\`

The Go version required is the one declared in \`sidecars/whatsapp/go.mod\`. The build is reproducible
(\`-trimpath\`, no build id, \`CGO_ENABLED=0\`): the same commit and version give the same binary, and \`SHA256SUMS\`
lets you compare it with the one in this package.

## Licenses

- \`LICENSE-GPL-3.0\`: the GPL-3.0 text.
- \`THIRD_PARTY_NOTICES.md\`: why the binary is GPL-3.0 and every linked module with its license.
- \`licenses/\`: the license files of every linked module, copied at the versions pinned in \`go.mod\`, and the license of
  the sidecar's own code (\`ravi-LICENSE-MIT\`).
EOF
}

sums=()
for target in "${targets[@]}"; do
  os="${target%-*}"
  arch="${target#*-}"
  dir="$out/$target"
  mkdir -p "$dir"
  echo "building $target"
  (
    cd "$src"
    CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -buildvcs=false \
      -ldflags "-s -w -buildid= -X main.sidecarVersion=$version -X main.sidecarCommit=$commit" \
      -o "$dir/$binary" .
  )
  chmod 0755 "$dir/$binary"
  sums+=("$target/$binary")
done

modules="$work/modules.txt"
list_linked_modules > "$modules"
check_notices_table "$modules"
collect_licenses "$modules" "$out"
write_source_md "$out"
cp "$src/THIRD_PARTY_NOTICES.md" "$out/THIRD_PARTY_NOTICES.md"
chmod 0644 "$out/THIRD_PARTY_NOTICES.md" "$out/SOURCE.md"
(
  cd "$out"
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "${sums[@]}" > SHA256SUMS; else shasum -a 256 "${sums[@]}" > SHA256SUMS; fi
)

# Smoke the binary that runs on this machine: it has to report the stamped version and commit, and finish the scripted
# conversation against the fake transport.
host_target="$(go env GOOS)-$(go env GOARCH)"
for target in "${targets[@]}"; do
  if [ "$target" = "$host_target" ]; then
    line="$("$out/$target/$binary" --version)"
    case "$line" in
      *"$version"*"commit $commit"*) ;;
      *) echo "unexpected --version output from the $target binary: $line" >&2; exit 1 ;;
    esac
    "$out/$target/$binary" --selftest > /dev/null
    echo "$target runs: $line"
  fi
done

echo "wrote $out (version $version, commit $commit, ${#targets[@]} targets, $(wc -l < "$modules" | tr -d ' ') linked modules)"
