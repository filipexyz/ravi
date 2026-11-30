#!/usr/bin/env bash
# Builds the WhatsApp sidecar (sidecars/whatsapp, Go) for the platforms Ravi supports.
#
#   scripts/build-whatsapp-sidecar.sh            build all targets into dist/sidecars/whatsapp/<os>-<arch>/
#   scripts/build-whatsapp-sidecar.sh --check    cross-compile every target into a temp dir and delete it (CI)
#   scripts/build-whatsapp-sidecar.sh --host     build only the host platform (local development)
#
# The binary is pure Go (CGO_ENABLED=0, modernc sqlite), so one machine builds every target. Output is reproducible:
# -trimpath, no build id, and the version comes from package.json unless SIDECAR_VERSION is set.
# Keep the target list in sync with SIDECAR_TARGETS in src/channels/whatsapp/protocol/sidecar-binary.ts.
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

if [ "$mode" = "host" ]; then
  host_os="$(go env GOOS)"
  host_arch="$(go env GOARCH)"
  targets=("${host_os}-${host_arch}")
fi

if [ "$mode" = "check" ]; then
  out="$(mktemp -d "${TMPDIR:-/tmp}/ravi-sidecar-check.XXXXXX")"
  trap 'rm -rf "$out"' EXIT
else
  out="$root/dist/sidecars/whatsapp"
fi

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
      -ldflags "-s -w -buildid= -X main.sidecarVersion=$version" \
      -o "$dir/$binary" .
  )
  chmod 0755 "$dir/$binary"
  sums+=("$target/$binary")
done

if [ "$mode" != "check" ]; then
  (
    cd "$out"
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "${sums[@]}" > SHA256SUMS; else shasum -a 256 "${sums[@]}" > SHA256SUMS; fi
  )
  cp "$src/THIRD_PARTY_NOTICES.md" "$out/THIRD_PARTY_NOTICES.md"
  echo "wrote $out (version $version)"
else
  echo "all ${#targets[@]} targets compile"
fi
