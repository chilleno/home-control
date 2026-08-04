#!/bin/zsh
# Install/update the plugin into Ulanzi Studio's plugin directory.
# Writes outside this repo — run it deliberately.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
SRC="$ROOT/com.homecontrol.lights.ulanziPlugin"
DEST="$HOME/Library/Application Support/Ulanzi/UlanziDeck/Plugins/com.homecontrol.lights.ulanziPlugin"

mkdir -p "$DEST"
# registry.json holds the device list and Tuya local keys — never overwrite it.
rsync -a --delete --exclude node_modules --exclude registry.json --exclude test "$SRC/" "$DEST/"

cd "$DEST"
# hoisted linker: Studio's bundled node cannot follow pnpm's symlinked store
pnpm install --prod --config.node-linker=hoisted

echo ""
echo "Installed to: $DEST"
echo "Now quit and relaunch Ulanzi Studio to reload plugins:"
echo "  osascript -e 'tell application \"Ulanzi Studio\" to quit'; sleep 4; open -a \"Ulanzi Studio\""
