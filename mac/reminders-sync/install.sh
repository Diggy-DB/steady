#!/bin/bash
# Builds Steady Reminders Sync and puts it in ~/Applications (run again after changing the code).
#   ./install.sh           build and install the app, and write its settings (first time only)
#   ./install.sh --start   also run it in the background, now and after every restart
#   ./install.sh --stop    stop running it in the background
# Before the first --start: sign in and allow Reminders (see README.md).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
LABEL=org.steady.reminders-sync
APP="$HOME/Applications/Steady Reminders Sync.app"
SUPPORT="$HOME/Library/Application Support/Steady Reminders Sync"
AGENT="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

if [ "${1:-}" = "--stop" ]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$AGENT"
  echo "Stopped (the app and its settings are still there)."
  exit 0
fi

swift build -c release --package-path "$HERE" 2>&1 | grep -v "ld: warning: search path" || true
test -x "$HERE/.build/release/steady-reminders-sync"

# A fresh copy each time (replacing the file under a running program can crash it), signed for this Mac only.
# macOS asks to allow Reminders again after each rebuild: the permission belongs to this exact build.
BUILD="$(mktemp -d)/Steady Reminders Sync.app"
mkdir -p "$BUILD/Contents/MacOS"
cp "$HERE/.build/release/steady-reminders-sync" "$BUILD/Contents/MacOS/"
cp "$HERE/Info.plist" "$BUILD/Contents/Info.plist"
codesign --force --sign - --identifier "$LABEL" "$BUILD"
mkdir -p "$HOME/Applications"
rm -rf "$APP"
mv "$BUILD" "$APP"
echo "Installed $APP"

# Settings: the website's Supabase address and public anon key (from Front-end/.env.local). Never an admin key.
if [ ! -f "$SUPPORT/config.json" ]; then
  ENV="$REPO/Front-end/.env.local"
  value() { grep "^$1=" "$ENV" | head -1 | cut -d= -f2- | tr -d "\"'"; }
  url="$(value VITE_SUPABASE_URL)"; key="$(value VITE_SUPABASE_ANON_KEY)"
  if [ -z "$url" ] || [ -z "$key" ]; then echo "No VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY in $ENV" >&2; exit 1; fi
  mkdir -p "$SUPPORT"; chmod 700 "$SUPPORT"
  printf '{"supabaseURL": "%s", "anonKey": "%s", "listName": "Steady"}\n' "$url" "$key" > "$SUPPORT/config.json"
  chmod 600 "$SUPPORT/config.json"
  echo "Wrote $SUPPORT/config.json"
fi

if [ "${1:-}" = "--start" ] || launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  mkdir -p "$HOME/Library/Logs/steady" "$HOME/Library/LaunchAgents"
  cat > "$AGENT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$APP/Contents/MacOS/steady-reminders-sync</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/steady/reminders-sync.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/steady/reminders-sync.log</string>
</dict></plist>
PLIST
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  launchctl bootstrap "$DOMAIN" "$AGENT"
  echo "Running in the background. Log: ~/Library/Logs/steady/reminders-sync.log"
fi
