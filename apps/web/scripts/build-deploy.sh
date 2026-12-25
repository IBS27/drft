#!/usr/bin/env bash
# The Vercel build. The landing build, the type check and the app bundle read
# only sources and write to separate places, so they run at once; the landing
# output is copied into dist after all three pass. A step added here must not
# write a file another one reads.
set -uo pipefail
cd "$(dirname "$0")/.."

logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT
pids=() names=()

start() {
  names+=("$1")
  shift
  "$@" > "$logs/${#pids[@]}" 2>&1 &
  pids+=($!)
}

start "landing build" bun run --cwd ../landing build
start "type check" bun run typecheck
start "app bundle" bun x --no-install vite build

# Wait for every step, so one run reports every failure.
failed=0
for i in "${!pids[@]}"; do
  status=0
  wait "${pids[$i]}" || status=$?
  echo "--- ${names[$i]} (exit $status, ${SECONDS}s)"
  cat "$logs/$i"
  [ "$status" -eq 0 ] || failed=1
done
[ "$failed" -eq 0 ] || exit 1

set -e
cp -R ../landing/dist/_astro dist/_astro
cp ../landing/dist/robots.txt dist/robots.txt
cp ../landing/dist/index.html dist/landing.html
cp ../landing/dist/privacy/index.html dist/privacy.html
# Must not ship as index.html: Vercel would serve it before the "/" rewrite.
mv dist/index.html dist/app.html
