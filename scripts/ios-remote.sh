#!/usr/bin/env bash
# Build and install the iOS app on the MacBook's simulator from a Linux
# checkout (see "iOS from the Linux machine" in AGENTS.md).
#
#   scripts/ios-remote.sh          sync apps/ios, build Debug, install
#   scripts/ios-remote.sh check    is the Mac reachable? (one probe, no waiting)
#   scripts/ios-remote.sh prune    list Mac build caches whose worktree is gone
#   scripts/ios-remote.sh prune --yes   ...and remove them
#
# Exit 3 means the Mac is unreachable (asleep or off the tailnet). Nothing on
# this side can wake it: report that and carry on with other work rather than
# polling in a sleep loop.
set -euo pipefail

HOST=${DRFT_MAC_HOST:-macbook}
SIM=${DRFT_SIMULATOR:-iPhone 17 Pro Max}
CACHE=.cache/drft-remote

ROOT=$(git rev-parse --show-toplevel)
WORKTREE=$(basename "$ROOT")

# One ssh connection for the whole run: the probe, rsync, the build and the
# install share it instead of each paying for a handshake over the tailnet.
SOCKET_DIR=${XDG_RUNTIME_DIR:-/tmp}
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8 -o ControlMaster=auto
  -o "ControlPath=$SOCKET_DIR/drft-ios-%C" -o ControlPersist=60)

mac() { ssh "${SSH_OPTS[@]}" "$HOST" "$@"; }

check() {
  if mac true 2>/dev/null; then return 0; fi
  echo "ios-remote: $HOST is unreachable (asleep or off the tailnet)." >&2
  echo "ios-remote: not waiting — report this and continue with other work." >&2
  exit 3
}

build() {
  check
  rsync -az --delete --exclude .build --exclude xcuserdata \
    -e "ssh ${SSH_OPTS[*]}" "$ROOT/apps/ios/" "$HOST:$CACHE/$WORKTREE/apps/ios/"
  # caffeinate holds the Mac awake for exactly as long as the build runs, so
  # it cannot idle to sleep halfway through and strand the session.
  # Debug on purpose: the scheme's default is Release (production Clerk and
  # Convex). Signing stays on — disabling it strips the entitlements.
  mac "cd ~/$CACHE/$WORKTREE/apps/ios && caffeinate -i xcodebuild -project drft.xcodeproj -scheme drft -configuration Debug -destination 'platform=iOS Simulator,name=$SIM' -derivedDataPath .build/DerivedData -quiet build && xcrun simctl install '$SIM' .build/DerivedData/Build/Products/Debug-iphonesimulator/drft.app"
  echo "ios-remote: installed on '$SIM' — relaunch with agent-device before checking."
}

# Each checkout's build cache on the Mac is about 2 GB and nothing removes it
# when the worktree goes away.
prune() {
  check
  local live stale=()
  live=$(git worktree list --porcelain | sed -n 's/^worktree //p' | xargs -n1 basename)
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    grep -qxF "$dir" <<<"$live" || stale+=("$dir")
  done < <(mac "ls -1 ~/$CACHE 2>/dev/null")
  if [ ${#stale[@]} -eq 0 ]; then echo "ios-remote: no stale build caches."; return; fi
  for dir in "${stale[@]}"; do
    # Only plain directory names ever reach the remote rm.
    if [[ ! "$dir" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
      echo "ios-remote: skipping odd name '$dir'" >&2
      continue
    fi
    if [ "${1:-}" = "--yes" ]; then
      mac "rm -rf ~/$CACHE/'$dir'" && echo "removed $dir"
    else
      mac "du -sh ~/$CACHE/'$dir'" | sed 's/^/stale: /'
    fi
  done
  [ "${1:-}" = "--yes" ] || echo "ios-remote: re-run with 'prune --yes' to remove these."
}

case "${1:-build}" in
  build) build ;;
  check) check && echo "ios-remote: $HOST is reachable." ;;
  prune) prune "${2:-}" ;;
  *) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
esac
