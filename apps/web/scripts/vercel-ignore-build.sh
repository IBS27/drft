#!/usr/bin/env bash
# Vercel "Ignored Build Step" (ignoreCommand in vercel.json, run from apps/web).
# Exit 0 skips the build; anything else builds. Every doubt builds.
#
# The project has one concurrent build, so a burst of pull requests queues:
# checks that take ~20s alone have waited 20 minutes. Most of those pull
# requests (iOS, docs, tests, backend functions' tests) cannot change what
# the site serves, so they should not take a slot at all.
set -u

build() {
  echo "building: $1"
  exit 1
}

# Everything build:deploy reads. Test files are excluded: nothing ships them.
paths=(
  .
  ../landing
  ../../packages/backend/convex
  ../../packages/backend/package.json
  ../../package.json
  ../../bun.lock
  ':(exclude,glob)**/*.test.ts'
)

# The last commit this branch deployed successfully. A skipped build does
# not move it, so several pushes in a row are still compared as a whole.
base="${VERCEL_GIT_PREVIOUS_SHA:-}"
if [ -z "$base" ]; then
  [ "${VERCEL_ENV:-}" = "production" ] && build "no earlier production deployment to compare with"
  # A branch's first push: compare with main as it is now. Identical inputs
  # mean the preview would be main's own site.
  git fetch --quiet --depth=1 origin main 2>/dev/null || build "could not fetch main"
  base="FETCH_HEAD"
fi
git cat-file -e "$base^{commit}" 2>/dev/null || build "$base is not in this clone"

git diff --quiet "$base" HEAD -- "${paths[@]}"
case $? in
  0) echo "skipping: nothing the site is built from changed since $base"; exit 0 ;;
  1) build "site inputs changed since $base" ;;
  *) build "git diff failed" ;;
esac
