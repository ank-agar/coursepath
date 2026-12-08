#!/bin/bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="$PROJECT_ROOT/outputs/Coursepath.app"
if [ -d "$APP_PATH" ]; then
  ARCHIVE_DIR="$PROJECT_ROOT/work/app-build-archive"
  mkdir -p "$ARCHIVE_DIR"
  mv "$APP_PATH" "$ARCHIVE_DIR/Coursepath-$(date +%Y%m%d-%H%M%S).app"
fi
CONTENTS="$APP_PATH/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RESOURCES="$CONTENTS/Resources"
RUNTIME_SEED="$RESOURCES/runtime"
ICON_WORK="$(mktemp -d /tmp/coursepath-icon.XXXXXX)"
trap 'rm -rf "$ICON_WORK"' EXIT

mkdir -p "$MACOS_DIR" "$RESOURCES" "$ICON_WORK/Coursepath.iconset"

xcrun swiftc "$PROJECT_ROOT/macos/CoursepathApp.swift" \
  -o "$MACOS_DIR/Coursepath" \
  -target arm64-apple-macosx13.0 \
  -framework AppKit \
  -framework WebKit

xcrun swift "$PROJECT_ROOT/macos/GenerateIcon.swift" "$ICON_WORK/icon-1024.png"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$ICON_WORK/icon-1024.png" --out "$ICON_WORK/Coursepath.iconset/icon_${size}x${size}.png" >/dev/null
  doubled=$((size * 2))
  sips -z "$doubled" "$doubled" "$ICON_WORK/icon-1024.png" --out "$ICON_WORK/Coursepath.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICON_WORK/Coursepath.iconset" -o "$RESOURCES/Coursepath.icns"

# Ship application code plus a deliberately empty data scaffold. On first
# launch the native wrapper copies this scaffold to Application Support, where
# the helper process creates a fresh state file. Never copy the project's live
# data directory: it can contain private PDFs, extracted text, chats, and
# provider session identifiers.
mkdir -p "$RUNTIME_SEED"
cp "$PROJECT_ROOT/tracker.py" "$RUNTIME_SEED/tracker.py"
cp -R "$PROJECT_ROOT/static" "$RUNTIME_SEED/static"
cp -R "$PROJECT_ROOT/templates" "$RUNTIME_SEED/templates"
mkdir -p "$RUNTIME_SEED/data/courses" "$RUNTIME_SEED/data/papers"

# Package the Coursepath Bridge browser extension without its tests or
# developer-only files. The app bundle carries a copy that the native wrapper
# installs to ~/Library/Application Support/Coursepath/Coursepath Bridge (a
# stable path for Load unpacked; see Accounts > Reveal extension folder). The
# same clean folder is also written to outputs/Coursepath Bridge.
EXTENSION_OUT="$PROJECT_ROOT/outputs/Coursepath Bridge"
mkdir -p "$EXTENSION_OUT"
rsync -a --delete \
  --exclude 'tests/' \
  --exclude 'SMOKE_CHECKLIST.md' \
  --exclude 'node_modules/' \
  --exclude 'package*.json' \
  --exclude '.DS_Store' \
  --exclude '.*' \
  "$PROJECT_ROOT/extension/" "$EXTENSION_OUT/"
date -u +%Y%m%dT%H%M%SZ > "$EXTENSION_OUT/.coursepath-build"
if [ ! -f "$EXTENSION_OUT/manifest.json" ] || [ -e "$EXTENSION_OUT/tests" ]; then
  echo "Extension packaging failed" >&2
  exit 1
fi
cp -R "$EXTENSION_OUT" "$RESOURCES/extension"

cp "$PROJECT_ROOT/macos/Info.plist" "$CONTENTS/Info.plist"
RUNTIME_VERSION="$(sed -n 's/^RUNTIME_VERSION = \([0-9][0-9]*\)$/\1/p' "$PROJECT_ROOT/tracker.py")"
if [[ -z "$RUNTIME_VERSION" ]]; then
  echo "Could not read RUNTIME_VERSION from tracker.py" >&2
  exit 1
fi
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $RUNTIME_VERSION" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CoursepathProjectRoot " "$CONTENTS/Info.plist"
# Use macOS's command-line Python for the tiny local service. Homebrew's
# framework build launches through Python.app and can be delayed by macOS when
# it is started by Finder, making an otherwise healthy app look broken.
COURSEPATH_PYTHON="/usr/bin/python3"
if [[ ! -x "$COURSEPATH_PYTHON" ]]; then
  COURSEPATH_PYTHON="$(command -v python3)"
fi
/usr/libexec/PlistBuddy -c "Set :CoursepathPythonPath $COURSEPATH_PYTHON" "$CONTENTS/Info.plist"

chmod +x "$MACOS_DIR/Coursepath"
codesign --force --deep --sign - "$APP_PATH" >/dev/null
echo "$APP_PATH"
