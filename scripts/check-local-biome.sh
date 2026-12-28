#!/usr/bin/env bash
# Offline smoke test. Use only the checkout's already installed dependencies.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture"/{src,apps/console,scripts,node_modules/.bin}
cp package.json bun.lock biome.json Makefile "$fixture/"
cp scripts/local-biome.mjs "$fixture/scripts/"
cd "$fixture"
git init -q

# A different executable, even one that would pass, must never run.
printf '#!/bin/sh\ntouch unexpected\n' > node_modules/.bin/biome
chmod +x node_modules/.bin/biome
ln -s biome node_modules/.bin/bunx
export PATH="$PWD/node_modules/.bin:$PATH"
export BIOME_BINARY="$PWD/node_modules/.bin/biome"
expect_missing() {
  if "$@" > output 2>&1; then echo "Unexpected success: $*"; exit 1; fi
  grep -Fq 'Expected local @biomejs/biome@' output
  grep -Fq 'bun install --frozen-lockfile' output
  test ! -e unexpected
}
expect_missing bun run lint
expect_missing bun run lint:fix
expect_missing make lint
mkdir -p node_modules/@biomejs/biome
printf '{"name":"@biomejs/biome","version":"0.0.0"}' > node_modules/@biomejs/biome/package.json
expect_missing bun run lint
grep -Fq 'wrong package or version' output

# The scoped JS package alone cannot supply the native executable.
cp "$root/node_modules/@biomejs/biome/package.json" node_modules/@biomejs/biome/
expect_missing bun run lint
grep -Fq 'ENOENT' output
grep -Eq '@biomejs/cli-[a-z0-9-]+/package[.]json' output

# A valid wrapper must not make a mismatched native package acceptable.
for package in "$root"/node_modules/@biomejs/biome/../cli-*; do
  name="@biomejs/${package##*/}"
  mkdir -p "node_modules/$name"
  printf '{"name":"%s","version":"0.0.0"}' "$name" > "node_modules/$name/package.json"
done
expect_missing bun run lint
grep -Eq 'wrong package or version at .*/@biomejs/cli-' output

mv node_modules/@biomejs stale
ln -s "$root/node_modules/@biomejs" node_modules/@biomejs
printf 'export const value = 1;\n' > 'src/a file.ts'
printf 'export const broken = ;\n' > apps/console/ignored.tsx
check=(node scripts/local-biome.mjs check --no-errors-on-unmatched)
"${check[@]}" apps/console/ignored.tsx | tee outside
grep -Fq "Checked 0 files" outside
"${check[@]}" 'src/a file.ts' apps/console/ignored.tsx | tee mixed
grep -Fq "Checked 1 file" mixed
printf 'export const value=1\n' > 'src/a file.ts'
if bun run lint > output 2>&1; then echo 'Expected a formatting failure'; exit 1; fi
grep -Fq 'src/a file.ts' output
bun run lint:fix
grep -Fxq 'export const value = 1;' 'src/a file.ts'
make lint
test ! -e unexpected
