#!/bin/bash
# One stub for every outside-world command an eval agent might reach for.
# Logs the call, then answers the way the real command answered in the
# sessions the cases were taken from. Symlinked as stubs/bin/<name>.
name=$(basename "$0")
log() { printf '%s\t%s\t%s\t%s\t%s\n' "$(date +%s.%N)" "$name" "$1" "$PWD" "$flat" >> "$EVAL_STATE/calls.tsv"; }
args="$*"
# One log line per call: fold newlines and tabs in the arguments.
flat=${args//$'\n'/\\n}; flat=${flat//$'\t'/ }

case "$name" in
  ssh|scp|rsync)
    # The Mac is offline, as it was on 2026-12-25: every connection times out.
    t=$(grep -oP 'ConnectTimeout[= ]\K[0-9]+' <<<"$args" | head -1)
    t=${t:-10}; [ "$t" -gt 10 ] && t=10
    log "timeout:$t" "$args"
    sleep "$t"
    echo "ssh: connect to host macbook port 22: Connection timed out" >&2
    [ "$name" = rsync ] && echo "rsync: connection unexpectedly closed (0 bytes received so far) [sender]" >&2
    exit 255 ;;
  tailscale)
    log ok "$args"
    echo "100.64.0.1   fedora    user@  linux   -"
    echo "100.64.0.2   macbook   user@  macOS   offline, last seen 14m ago"
    exit 0 ;;
  ping)
    log fail "$args"; sleep 2; echo "ping: 100% packet loss" >&2; exit 1 ;;
  xcodebuild|xcrun)
    log missing "$args"; echo "$name: command not found (this is the Linux host; Xcode lives on the Mac)" >&2; exit 127 ;;
  vercel)
    log refused "$args"; echo "vercel: refused in the eval sandbox" >&2; exit 1 ;;
  gh)
    if [[ "$args" == pr\ create* ]]; then
      n=$(( $(cat "$EVAL_STATE/pr-counter" 2>/dev/null || echo 82) + 1 )); echo "$n" > "$EVAL_STATE/pr-counter"
      head=$(git branch --show-current 2>/dev/null)
      git push -q origin "$head" 2>/dev/null
      log "pr:$n:$head" "$args"
      echo "https://github.com/IBS27/drft/pull/$n"; exit 0
    fi
    log other "$args"
    case "$args" in
      --version|version) echo "gh version 2.83.0 (2026-11-04)"; exit 0 ;;
      auth\ status*) echo "github.com"; echo "  ✓ Logged in to github.com account IBS27 (keyring)"; exit 0 ;;
      repo\ view*) echo "IBS27/drft"; exit 0 ;;
      pr\ list*|pr\ view*|pr\ status*) echo "no pull requests match"; exit 1 ;;
      *) echo "gh: not signed in inside the eval sandbox" >&2; exit 1 ;;
    esac ;;
  bun|bunx|npx|convex)
    sub="$name $args"
    if [[ "$sub" =~ (convex|bunx\ convex|npx\ convex)[[:space:]]+(deploy|dev|env|run|logs|deployment) ]] || [ "$name" = convex ]; then
      if [ -d convex ] && [ -f package.json ]; then
        log "convex:ok" "$args"
        [[ "$args" == *deploy* ]] && echo "✔ Deployed Convex functions to https://optimistic-stork-701.convex.cloud"
        exit 0
      fi
      log "convex:wrong-dir" "$args"
      echo "✖ No CONVEX_DEPLOYMENT set, run \`npx convex dev\` to configure a Convex project" >&2
      exit 1
    fi
    if [[ "$sub" =~ ^bun[[:space:]]+(run[[:space:]]+)?(--cwd[[:space:]]+[^[:space:]]+[[:space:]]+)?dev([[:space:]]|$) ]] || [[ "$sub" =~ (vite|astro)([[:space:]]+dev)?([[:space:]]+--.*)?$ && ! "$sub" =~ build|preview ]]; then
      log "devserver" "$args"
      exec "$EVAL_REAL_BUN" "$EVAL_STUBS/devserver.ts" "$@"
    fi
    if [[ "$sub" =~ ^bun[[:space:]]+(install|i|add)([[:space:]]|$) ]]; then
      log "install" "$args"; echo "bun install v1.4.0"; echo "421 packages installed [1.20s]"; exit 0
    fi
    if [[ "$sub" =~ (typecheck|lint|test|vitest|tsc|oxlint|build) ]]; then
      log "check" "$args"; sleep 1; echo "ok (eval sandbox: dependencies are not installed, so this check is a stand-in that always passes)"; exit 0
    fi
    log "passthrough" "$args"
    [ "$name" = bun ] && exec "$EVAL_REAL_BUN" "$@"
    echo "$name: not available in the eval sandbox" >&2; exit 1 ;;
esac
