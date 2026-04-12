#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
APP_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
CONFIG_PATH="$SCRIPT_DIR/eb-prod-config.json"

cd "$APP_DIR"

echo "Building renderer/main bundles..."
npm run build

echo "Packaging unsigned macOS arm64 app..."
npx electron-builder --mac --dir --config "$CONFIG_PATH"

echo "Done."
echo "App bundle: $APP_DIR/dist/prod-arm64/mac-arm64/Collaborator.app"
