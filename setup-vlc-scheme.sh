#!/bin/bash
# setup-vlc-scheme.sh — one-time macOS setup that registers the `vlc://` URL
# scheme so "Open in VLC" buttons (in Tenbit or anywhere else) launch VLC with
# a single click, exactly like IINA's `iina://` scheme.
#
# Why this exists: VLC for macOS does NOT register any URL scheme on install
# (verified — VLC 3.0.x ships no CFBundleURLTypes). Browsers therefore show
# "the scheme does not have a registered handler" and a click can't reach VLC.
#
# How it works: macOS delivers URL-scheme links to apps via the Apple Event
# `open location` (NOT as a command-line argument — a plain shell script
# receives an empty $1, which is why a naive bash helper fails). This script
# builds a tiny AppleScript applet (~40 KB) in ~/Applications that owns the
# `vlc://` scheme, receives the URL in its `open location` handler, strips the
# scheme, percent-decodes the URL the site encodes, and hands it to VLC.
# One-time setup, then one-click forever — re-run it after updating.
#
# Usage:
#   ./setup-vlc-scheme.sh            # install (also runs a live test)
#   ./setup-vlc-scheme.sh --test     # re-test the registered scheme
#   ./setup-vlc-scheme.sh --uninstall# remove the helper and unregister vlc://
#
# On Windows this is not needed — VLC's installer registers vlc:// itself.

set -euo pipefail

APP_NAME="OpenInVLC"
APP_DIR="$HOME/Applications/${APP_NAME}.app"
BUNDLE_ID="local.tenbit.openinvlc"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
PLISTBUDDY="/usr/libexec/PlistBuddy"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
say()  { printf "${GREEN}✓${NC} %s\n" "$1"; }
warn() { printf "${YELLOW}!${NC} %s\n" "$1"; }
err()  { printf "${RED}✗${NC} %s\n" "$1"; }

# --- Platform check ---------------------------------------------------------
if [[ "$(uname)" != "Darwin" ]]; then
  err "This script is only needed on macOS."
  err "On Windows, VLC registers vlc:// itself during installation."
  exit 1
fi

# --- Locate VLC (Spotlight index, then common paths) -------------------------
VLC_APP=""
VLC_BIN=""
if command -v mdfind >/dev/null 2>&1; then
  VLC_APP="$(mdfind "kMDItemCFBundleIdentifier == 'org.videolan.vlc'" | head -1)"
fi
if [[ -z "$VLC_APP" ]]; then
  for p in \
    "/Applications/VLC.app" \
    "$HOME/Applications/VLC.app" \
    "/Applications/VLC media player.app"; do
    if [[ -x "$p/Contents/MacOS/VLC" ]]; then VLC_APP="$p"; break; fi
  done
fi
if [[ -n "$VLC_APP" ]]; then
  VLC_BIN="$VLC_APP/Contents/MacOS/VLC"
fi

if [[ -z "$VLC_BIN" || ! -x "$VLC_BIN" ]]; then
  err "VLC not found on this Mac."
  err "Install it first from https://www.videolan.org/vlc/ then re-run this script."
  exit 1
fi

# --- Uninstall ---------------------------------------------------------------
uninstall() {
  if [[ -d "$APP_DIR" ]]; then
    "$LSREGISTER" -u "$APP_DIR" >/dev/null 2>&1 || true
    rm -rf "$APP_DIR"
    say "Removed $APP_DIR"
    say "Unregistered vlc:// — browsers will no longer hand vlc:// links anywhere."
  else
    warn "Nothing to remove — $APP_DIR doesn't exist."
  fi
  exit 0
}

if [[ "${1:-}" == "--uninstall" ]]; then
  uninstall
fi

# --- Build the AppleScript applet --------------------------------------------
# The `open location` handler is what macOS calls when a vlc:// URL is
# dispatched to this app (via Apple Events — NOT argv). It strips the scheme
# and opens the URL in VLC.
TMP_AS="${TMPDIR:-/tmp}/openinvlc.applescript"
cat > "$TMP_AS" <<'AS'
use framework "Foundation"

on open location this_URL
	-- append to /tmp/openinvlc.log so it's easy to confirm the helper fired
	do shell script "echo \"$(date '+%H:%M:%S') " & quoted form of this_URL & " >> /tmp/openinvlc.log"
	set theURL to this_URL
	if theURL starts with "vlc://" then
		set theURL to text 7 thru -1 of theURL
	end if
	-- The site percent-encodes the stream URL (a raw `vlc://http://host` is
	-- re-parsed by the browser as `vlc://http//host`, losing the colon, and
	-- VLC then gets a broken path). Decode it back to a plain URL. A raw
	-- URL from an older page starts with `http://` instead and is left as is.
	if theURL starts with "http%3A" or theURL starts with "https%3A" then
		set ns to current application's NSString's stringWithString:theURL
		set theURL to (ns's stringByRemovingPercentEncoding()) as text
	end if
	try
		do shell script "open -a VLC " & quoted form of theURL
	end try
end open location
AS

rm -rf "$APP_DIR"
if ! osacompile -o "$APP_DIR" "$TMP_AS" >/dev/null 2>&1; then
  err "Failed to build the helper app (osacompile unavailable?)."
  exit 1
fi
rm -f "$TMP_AS"

# --- Patch Info.plist: bundle id, vlc:// scheme, background-only ------------
PLIST="$APP_DIR/Contents/Info.plist"
if "$PLISTBUDDY" -c "Set :CFBundleIdentifier $BUNDLE_ID" "$PLIST" >/dev/null 2>&1; then
  :
else
  "$PLISTBUDDY" -c "Add :CFBundleIdentifier string $BUNDLE_ID" "$PLIST" >/dev/null 2>&1 || true
fi
"$PLISTBUDDY" -c "Delete :CFBundleURLTypes" "$PLIST" >/dev/null 2>&1 || true
"$PLISTBUDDY" \
  -c "Add :CFBundleURLTypes array" \
  -c "Add :CFBundleURLTypes:0 dict" \
  -c "Add :CFBundleURLTypes:0:CFBundleURLName string VLC-deep-link" \
  -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" \
  -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string vlc" \
  "$PLIST" >/dev/null 2>&1
if ! "$PLISTBUDDY" -c "Set :LSUIElement true" "$PLIST" >/dev/null 2>&1; then
  "$PLISTBUDDY" -c "Add :LSUIElement bool true" "$PLIST" >/dev/null 2>&1 || true
fi

# --- Register with LaunchServices -------------------------------------------
"$LSREGISTER" -f "$APP_DIR" >/dev/null 2>&1 || {
  err "Failed to register with LaunchServices."
  exit 1
}
# Flush the LaunchServices cache so the new scheme binding takes effect.
killall lsregister 2>/dev/null || true

say "Installed $APP_DIR (AppleScript helper — locates VLC at $VLC_APP)"
say "Registered vlc:// → VLC"

# --- Live test ---------------------------------------------------------------
if [[ "${1:-}" == "--test" || "${1:-}" == "" ]]; then
  warn "Testing: opening 'vlc://https://example.com' — VLC should open."
  warn "(It will show a load error for example.com; that's expected and proves the pipe works.)"
  sleep 1
  open "vlc://https://example.com" || true
fi

echo
printf "${GREEN}Done.${NC} \"Open in VLC\" buttons on this Mac now launch VLC instantly.\n"
echo "The first click in a browser may ask permission to open \"Open in VLC\" — allow it once."
