#!/bin/sh
# Build a self-contained AetherOS-Swift.app:
#   Contents/MacOS/SwiftShell          the Swift shell binary
#   Contents/Resources/web            the built React frontend
#   Contents/Resources/node-daemon    the Node kernel with REAL dependency files
#
# The kernel is copied with symlinks dereferenced (cp -RL), so the app does not
# depend on the repo's node_modules or on any shared deps cache. Ad-hoc signed.
#
# Usage: apps/swift-shell/scripts/package-app.sh [--skip-kernel]
set -eu

SHELL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$SHELL_DIR/../.." && pwd)"
APP="$SHELL_DIR/.build/AetherOS-Swift.app"
KERNEL_SOURCE="${AETHER_KERNEL_SOURCE:-$ROOT/apps/desktop/.node-daemon-runtime}"
SKIP_KERNEL=0
[ "${1:-}" = "--skip-kernel" ] && SKIP_KERNEL=1

echo "==> swift build -c release"
swift build -c release --package-path "$SHELL_DIR"

if [ ! -f "$ROOT/apps/desktop/dist/index.html" ]; then
	echo "==> web bundle missing, building"
	yarn --cwd "$ROOT/apps/desktop" build:web
fi

echo "==> staging $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$SHELL_DIR/.build/release/SwiftShell" "$APP/Contents/MacOS/SwiftShell"
cp -R "$ROOT/apps/desktop/dist" "$APP/Contents/Resources/web"

# App + menu bar icons (same assets Electron packaged).
ICON_DIR="$ROOT/apps/desktop/build"
cp "$ICON_DIR/icon.icns" "$APP/Contents/Resources/AppIcon.icns"
cp "$ICON_DIR/trayTemplate.png" "$APP/Contents/Resources/trayTemplate.png"
[ -f "$ICON_DIR/trayTemplate@2x.png" ] && cp "$ICON_DIR/trayTemplate@2x.png" "$APP/Contents/Resources/trayTemplate@2x.png"

if [ "$SKIP_KERNEL" -eq 0 ]; then
	if [ ! -f "$KERNEL_SOURCE/dist/index.js" ]; then
		echo "kernel not staged at $KERNEL_SOURCE; run 'yarn --cwd apps/desktop build' first" >&2
		exit 1
	fi
	KERNEL="$APP/Contents/Resources/node-daemon"
	mkdir -p "$KERNEL"
	cp -R "$KERNEL_SOURCE/dist" "$KERNEL/dist"
	cp "$KERNEL_SOURCE/manifest.json" "$KERNEL_SOURCE/package.json" "$KERNEL/"
	[ -d "$KERNEL_SOURCE/worker-assets" ] && cp -R "$KERNEL_SOURCE/worker-assets" "$KERNEL/worker-assets"
	# Dereference: the staged runtime links into a shared deps cache.
	DEPS="$KERNEL_SOURCE/node_modules"
	[ -d "$DEPS" ] || DEPS="$KERNEL_SOURCE/runtime-deps"
	cp -RL "$DEPS" "$KERNEL/node_modules"

	LEFTOVER=$(find "$KERNEL" -type l | wc -l | tr -d ' ')
	echo "==> symlinks left in kernel: $LEFTOVER"
	[ "$LEFTOVER" = "0" ] || { echo "kernel is not self-contained" >&2; exit 1; }
fi

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key><string>SwiftShell</string>
    <key>CFBundleIdentifier</key><string>com.aetheros.swift-shell</string>
    <key>CFBundleName</key><string>AetherOS</string>
    <key>CFBundleDisplayName</key><string>AetherOS</string>
    <key>CFBundleIconFile</key><string>AppIcon</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>1.2.0</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>LSMinimumSystemVersion</key><string>14.0</string>
    <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

# A stable signing identity matters:adhoc re-signs produce a different code
# requirement on every build, and macOS invalidates previously granted TCC
# permissions (screen recording / accessibility / automation) whenever the
# requirement changes — the user re-approves every redeploy. Prefer the
# Apple Development certificate when present, else adhoc.
SIGN_ID=""
if ID=$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/^  [0-9]*) \([A-F0-9]\{40\}\) "Apple Development.*/\1/p' | head -1); then
    SIGN_ID="$ID"
fi
if [ -n "$SIGN_ID" ]; then
    codesign --force --deep --sign "$SIGN_ID" "$APP"
else
    codesign --force --deep --sign - "$APP"
fi

# TCC grants are keyed to the code requirement above; if it moved (different
# identity, or an adhoc fallback) the old grants are dead weight and have to be
# reset, otherwise the app silently loses screen recording / accessibility.
sh "$SHELL_DIR/scripts/sync-tcc.sh" "$APP"

echo "==> done: $APP"
du -sh "$APP"
