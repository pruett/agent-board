#!/bin/sh
# Builds apps/macos/.build/AgentBoard.app: the core compiled with bun, the app with swift build.
# Needs Bun and Swift (full Xcode selected); run from anywhere.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="$here/.build"
app="$out/AgentBoard.app"

cd "$root"
[ -d node_modules ] || bun install --frozen-lockfile
bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  apps/macos/core/main.ts --outfile "$out/agent-board-core"

cd "$here"
swift build -c release
bin="$(swift build -c release --show-bin-path)/AgentBoard"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$bin" "$app/Contents/MacOS/AgentBoard"
cp "$out/agent-board-core" "$app/Contents/MacOS/agent-board-core"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.agent-board.mac</string>
  <key>CFBundleName</key><string>Agent Board</string>
  <key>CFBundleDisplayName</key><string>Agent Board</string>
  <key>CFBundleExecutable</key><string>AgentBoard</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
PLIST
echo "built $app"
