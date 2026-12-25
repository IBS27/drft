#!/bin/sh
# Build this checkout's iOS app on the Mac from the Linux machine.
#
#   scripts/ios-remote.sh build     sync and compile (touches no simulator)
#   scripts/ios-remote.sh install   sync, compile and install on the booted iPhone 17 Pro Max
#   scripts/ios-remote.sh clean     remove this checkout's build cache on the Mac
#
# Exit 75 means the Mac did not answer. That is final for this session: see the
# message it prints.
set -eu

mode="${1:-build}"
host="${DRFT_MAC_HOST:-macbook}"
device="iPhone 17 Pro Max"

case "$mode" in
  build | install | clean) ;;
  *)
    echo "usage: scripts/ios-remote.sh build|install|clean" >&2
    exit 64
    ;;
esac

if ! ssh -o BatchMode=yes -o ConnectTimeout=5 "$host" true 2>/dev/null; then
  cat >&2 <<EOF
MAC OFFLINE: '$host' did not answer within 5 seconds.
It is asleep or off the network, and only the user can wake it. Do not retry,
wait, poll or probe it another way (ssh, ping, tailscale, device tools).
Finish everything that does not need the Mac, then say plainly that the iOS
build is NOT VERIFIED, in your reply and in the PR body.
EOF
  exit 75
fi

root=$(git rev-parse --show-toplevel)
remote=".cache/drft-remote/$(basename "$root")"

if [ "$mode" = clean ]; then
  ssh "$host" "rm -rf '$remote'"
  exit 0
fi

ssh "$host" "mkdir -p '$remote/apps/ios'"
rsync -az --delete --exclude .build --exclude xcuserdata "$root/apps/ios/" "$host:$remote/apps/ios/"

# Debug on purpose: the scheme launches Release, which builds against production
# Clerk and Convex. Signing stays on; without it the entitlements are stripped.
build="xcodebuild -project drft.xcodeproj -scheme drft -configuration Debug -destination 'platform=iOS Simulator,name=$device' -derivedDataPath .build/DerivedData -quiet build"
if [ "$mode" = install ]; then
  build="$build && xcrun simctl install '$device' .build/DerivedData/Build/Products/Debug-iphonesimulator/drft.app"
fi
ssh "$host" "cd '$remote/apps/ios' && $build"
