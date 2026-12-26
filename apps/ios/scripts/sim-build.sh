#!/usr/bin/env bash
# Build this checkout's iOS app on the MacBook and install it on the shared
# simulator. Run from Linux, anywhere in the checkout:
#   apps/ios/scripts/sim-build.sh
# Exits 75 within seconds when the Mac is asleep or offline, instead of
# waiting out ssh's two-minute default; anything else is the build's own code.
set -euo pipefail

HOST=${DRFT_MAC:-macbook}
SIM='iPhone 17 Pro Max'
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
DEST=".cache/drft-remote/$(basename "$ROOT")/apps/ios"

# One connection for every step. ServerAlive* notices a Mac that goes away
# mid-build in under a minute; plain ssh can hang for longer.
SOCKETS=$(mktemp -d)
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=10
  -o ServerAliveCountMax=3 -o ControlPath="$SOCKETS/s")
cleanup() {
  "${SSH[@]}" -O exit "$HOST" 2>/dev/null || true
  rm -rf "$SOCKETS"
}
trap cleanup EXIT

if ! "${SSH[@]}" -o ControlMaster=yes -o ControlPersist=60 "$HOST" true; then
  echo "$HOST is unreachable (asleep or offline). Nothing was built; ask for it to be woken rather than retrying in a loop." >&2
  exit 75
fi

"${SSH[@]}" "$HOST" "mkdir -p '$DEST'"
rsync -az --delete --exclude .build --exclude xcuserdata -e "${SSH[*]}" \
  "$ROOT/apps/ios/" "$HOST:$DEST/"

# caffeinate: the Mac must not fall asleep halfway through a build.
"${SSH[@]}" "$HOST" "cd '$DEST' && caffeinate -i xcodebuild \
  -project drft.xcodeproj -scheme drft -configuration Debug \
  -destination 'platform=iOS Simulator,name=$SIM' \
  -derivedDataPath .build/DerivedData -quiet build \
  && xcrun simctl install '$SIM' .build/DerivedData/Build/Products/Debug-iphonesimulator/drft.app"
echo "Installed on $SIM."
