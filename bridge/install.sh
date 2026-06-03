#!/bin/bash
set -e

BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
PLIST_NAME="com.amazondiscordrpc.plist"
LAUNCH_AGENTS="$HOME/Library/LaunchAgents"

echo "Installing dependencies…"
cd "$BRIDGE_DIR"
npm install

echo "Configuring LaunchAgent…"
sed "s|BRIDGE_PATH|$BRIDGE_DIR|g" "$BRIDGE_DIR/$PLIST_NAME" \
  > "$LAUNCH_AGENTS/$PLIST_NAME"

echo "Loading LaunchAgent (starts on every boot from now on)…"
launchctl unload "$LAUNCH_AGENTS/$PLIST_NAME" 2>/dev/null || true
launchctl load "$LAUNCH_AGENTS/$PLIST_NAME"

echo ""
echo "✓ Bridge installed and running."
echo "  Logs: /tmp/amazondiscordrpc.log"
echo "  Errors: /tmp/amazondiscordrpc.err"
echo ""
echo "Next: load the extension/ folder in Chrome at chrome://extensions (Developer mode → Load unpacked)"
