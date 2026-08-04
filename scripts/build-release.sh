#!/bin/bash
# Build the store-ready .ulanziPlugin package.
#   scripts/build-release.sh          → dist/com.homecontrol.lights.ulanziPlugin-v<version>.ulanziPlugin
# The package ships production node_modules (hoisted — Studio's bundled node
# cannot follow pnpm symlinks) and excludes tests, lockfile and runtime secrets.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/com.homecontrol.lights.ulanziPlugin"
DIST="$ROOT/dist"

"$ROOT/scripts/check-sensitive.sh"

echo "→ tests"
(cd "$SRC" && pnpm test)
STUDIO_NODE="/Applications/Ulanzi Studio.app/Contents/MacOS/NodeJS/node"
if [[ -x "$STUDIO_NODE" ]]; then
  echo "→ syntax check with Studio's node"
  "$STUDIO_NODE" --check "$SRC/plugin/app.js"
fi

VERSION=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).Version' "$SRC/manifest.json")
NAME="com.homecontrol.lights.ulanziPlugin"
STAGE=$(mktemp -d)/"$NAME"
trap 'rm -rf "$(dirname "$STAGE")"' EXIT

echo "→ staging v$VERSION"
mkdir -p "$STAGE"
rsync -a \
  --exclude node_modules \
  --exclude test \
  --exclude registry.json \
  --exclude devices.json \
  --exclude ws-port.js \
  --exclude pnpm-lock.yaml \
  "$SRC/" "$STAGE/"

echo "→ production dependencies"
(cd "$STAGE" && pnpm install --prod --config.node-linker=hoisted --silent && rm -rf .modules.yaml node_modules/.modules.yaml 2>/dev/null || true)

mkdir -p "$DIST"
OUT="$DIST/$NAME-v$VERSION.ulanziPlugin"
rm -f "$OUT"
echo "→ packaging"
(cd "$(dirname "$STAGE")" && zip -qr "$OUT" "$NAME" -x '*.DS_Store')

SIZE=$(du -h "$OUT" | cut -f1)
echo "built: $OUT ($SIZE)"
shasum -a 256 "$OUT"
BYTES=$(stat -f%z "$OUT")
if (( BYTES > 50 * 1024 * 1024 )); then
  echo "ERROR: package exceeds the store's 50 MB limit" >&2
  exit 1
fi
