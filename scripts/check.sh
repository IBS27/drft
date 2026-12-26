#!/usr/bin/env bash
# Every check in the repo, side by side, with only the failures printed.
#
#   scripts/check.sh                 all of web, backend and landing
#   scripts/check.sh web backend     just those packages
#   CHECK_JOBS=2 scripts/check.sh    at most two checks at a time (default 3)
#
# The checks don't read each other's output, so running them one after the
# other (`typecheck && lint && test`, package by package) only adds their
# times up. A passing check prints one line; a failing one prints its output.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
JOBS=${CHECK_JOBS:-3}

# name | directory | command — slowest first, so they start first.
ALL=(
  "landing:typecheck|apps/landing|bun run typecheck"
  "web:typecheck|apps/web|bun run typecheck"
  "backend:test|packages/backend|bun run test"
  "backend:typecheck|packages/backend|bun run typecheck"
  "web:test|apps/web|bun run test"
  "web:lint|apps/web|bun run lint"
)

if [ ! -d "$ROOT/node_modules" ]; then
  echo "check: no node_modules — run \`bun install\` at the repo root first." >&2
  exit 2
fi

for package in "$@"; do
  case "$package" in
    web | backend | landing) ;;
    *) echo "check: unknown package '$package' (web, backend, landing)" >&2; exit 2 ;;
  esac
done

LOGS=$(mktemp -d)
trap 'rm -rf "$LOGS"' EXIT

run() {
  local name=$1 dir=$2 command=$3 started=$SECONDS
  if (cd "$ROOT/$dir" && $command) >"$LOGS/$name.log" 2>&1; then
    echo "ok    $name ($((SECONDS - started))s)"
  else
    echo "FAIL  $name ($((SECONDS - started))s)"
    touch "$LOGS/$name.failed"
  fi
}

started=$SECONDS
for entry in "${ALL[@]}"; do
  IFS='|' read -r name dir command <<<"$entry"
  if [ $# -gt 0 ] && [[ " $* " != *" ${name%%:*} "* ]]; then continue; fi
  while [ "$(jobs -rp | wc -l)" -ge "$JOBS" ]; do wait -n; done
  run "$name" "$dir" "$command" &
done
wait

failed=0
for marker in "$LOGS"/*.failed; do
  [ -e "$marker" ] || continue
  failed=1
  name=$(basename "$marker" .failed)
  printf '\n── %s\n' "$name"
  cat "$LOGS/$name.log"
done

[ $failed -eq 0 ] && echo "check: all passed ($((SECONDS - started))s)"
exit $failed
