#!/usr/bin/env bash
# Vercel "Ignored Build Step" for console.ravi.bot: exit 0 skips the build, exit 1 builds.
# Only dev deploys, and only when apps/console changed since the last deployment.
# Without a previous deployment to compare (first deploy, shallow clone, unknown SHA) it builds.
set -u
ref="${VERCEL_GIT_COMMIT_REF:-}"
if [ "$ref" != "dev" ]; then
  echo "skip: branch '${ref}' is not dev"
  exit 0
fi
base="${VERCEL_GIT_PREVIOUS_SHA:-}"
if [ -z "$base" ] || ! git cat-file -e "${base}^{commit}" 2>/dev/null; then
  echo "build: no previous deployment to compare"
  exit 1
fi
if git diff --quiet "$base" HEAD -- .; then
  echo "skip: apps/console unchanged since ${base}"
  exit 0
fi
echo "build: apps/console changed since ${base}"
exit 1
