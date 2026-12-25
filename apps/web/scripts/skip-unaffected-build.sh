#!/usr/bin/env bash
# Vercel's ignoreCommand: exit 0 skips the build, exit 1 runs it.
#
# Skips a deployment whose tree matches what is already deployed, except for
# the iOS app, docs/ and the Markdown files at the root. Anything else, new
# folders included, builds. Whatever cannot be resolved builds too.
set -uo pipefail

build() { echo "Building: $1"; exit 1; }

# The branch's last successful deployment, or main on a branch's first one.
base=${VERCEL_GIT_PREVIOUS_SHA:-}
if [ -z "$base" ]; then
  [ "${VERCEL_ENV:-}" = "preview" ] || build "no previous deployment to compare with"
  base=main
fi

# A redeploy of the same commit is there to pick up new environment variables.
[ "$base" != "${VERCEL_GIT_COMMIT_SHA:-}" ] || build "redeploy of the same commit"

# Vercel's clone is shallow and may lack the base. The repository is public,
# so the fetch needs no credentials.
repo="${REPO_URL:-https://github.com/${VERCEL_GIT_REPO_OWNER:-}/${VERCEL_GIT_REPO_SLUG:-}.git}"
GIT_TERMINAL_PROMPT=0 timeout 20 git fetch --quiet --no-tags --depth=1 "$repo" "$base" \
  || build "could not fetch $base"

git diff --quiet FETCH_HEAD HEAD -- \
  ':(top)' ':(top,exclude)apps/ios' ':(top,exclude)docs' ':(top,exclude,glob)*.md'
case $? in
  0) echo "Skipping: nothing the web deployment uses changed since $base"; exit 0 ;;
  1) build "web files changed since $base" ;;
  *) build "could not compare with $base" ;;
esac
