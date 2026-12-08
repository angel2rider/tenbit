#!/usr/bin/env bash
set -euo pipefail

# ── tenbit on macOS ───────────────────────────────────────────────────────
#   Runs the admin panel (`tenbit serve`) on the Mac as a launchd
#   LaunchAgent, so it:
#     • survives terminal/session closes and reboots (auto-start at login)
#     • auto-restarts within seconds if it crashes (KeepAlive)
#     • is managed by ONE command: this script.
#
#   Usage:
#     ./run-mac.sh            start everything (installs deps on first run)
#     ./run-mac.sh stop       stop everything (launchctl unload)
#     ./run-mac.sh restart    stop + start
#     ./run-mac.sh status     show what's running
#     ./run-mac.sh reload     re-register agent after editing the plist
#
#   Access the panel at  http://127.0.0.1:8788
#   (login with the bearer token printed at start)
#
#   Auth note: Google OAuth is disabled locally (its redirect URI is
#   registered for the public domain). The panel uses TENBIT_ADMIN_TOKEN.
# ────────────────────────────────────────────────────────────────────────────

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
CLI_DIR="$ROOT_DIR/apps/tenbit-cli"
SERVE_PORT=8788
LOG_DIR="$HOME/.tenbit/logs"
LAUNCH_DIR="$HOME/Library/LaunchAgents"
SERVE_PLIST="$LAUNCH_DIR/com.tenbit.serve.plist"
mkdir -p "$LOG_DIR"

# ── credentials (loads from .env if present) ──────────────────────────────
if [ -f "$ROOT_DIR/.env" ]; then
  set -a && source "$ROOT_DIR/.env" && set +a
fi
HF_BUCKET="${HF_BUCKET:-sacreblue/tenbit-bkp}"
TMDB_API_KEY="${TMDB_API_KEY:-d67b9d3c45a34b9aee9a231b6b87a8db}"
CF_API_TOKEN="cfut_rpuQf9FgFsyeYeehyIbRJ3WxqCyj4euYVrZcEeun29c4aed5"
CF_ACCOUNT_ID="cc4668baab24a44ebe315a3807279d15"
CF_KV_NAMESPACE_ID="5014c9be679146ce8e0d333eb2feb61a"
CF_D1_DATABASE_ID="a1b495ba-380f-42d7-8ddf-4808d76cdb34"
TENBIT_ADMIN_TOKEN="8ebd38d5fde8f85505f74a1fcf444807e8d7d61ff8f33613"
VIDMOLY_API_KEY="632250er01l5l82q7159z5"
TENBIT_WORKER_URL="https://tenbit.thegt.dpdns.org"
# Gemini API key — enables AI-assisted filename analysis in the admin panel.
CONTENTST_API_KEY="${CONTENTST_API_KEY:-7c089c8ac59f967ac3f7fda598307860a3b7c213783e569b}"
GEMINI_API_KEY="AQ.Ab8RN6II8ZQoj0tHNV1hvdcXQyc8z2ZB7FpzqAHmOb4Zmjelqw"
# Git backup: commit state files (manifest/overrides/vidmoly) into
# $ROOT_DIR/state/ and push after every sync/publish. The Mac has the repo
# + GitHub credentials, so it's the git-backup machine.
TENBIT_GIT_BACKUP_DIR="$ROOT_DIR"
# Stream URL signing secret (must match wrangler.toml [vars] on the worker) —
# lets the CLI sign vidmoly remote-upload URLs.
STREAM_SIGNING_SECRET="639a31569a694d977bc2e785e2a25b012e32924f19f1b636ba8738619c72af8e"

say()  { printf '\033[1;33m%s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31m✗ %s\033[0m\n' "$*"; exit 1; }

# --------------------------------------------------------------------------
# launchd helper — the ONLY way this script starts/stops the service.
# --------------------------------------------------------------------------

write_serve_plist() {
  cat > "$SERVE_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.tenbit.serve</string>
    <key>ProgramArguments</key>
    <array>
        <string>$CLI_DIR/target/release/tenbit</string>
        <string>serve</string>
        <string>--host</string>
        <string>127.0.0.1</string>
        <string>--port</string>
        <string>$SERVE_PORT</string>
    </array>
    <key>WorkingDirectory</key>
    <string>$CLI_DIR</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>HF_TOKEN</key>
        <string>$HF_TOKEN</string>
        <key>HF_BUCKET</key>
        <string>$HF_BUCKET</string>
        <key>TMDB_API_KEY</key>
        <string>$TMDB_API_KEY</string>
        <key>CF_API_TOKEN</key>
        <string>$CF_API_TOKEN</string>
        <key>CF_ACCOUNT_ID</key>
        <string>$CF_ACCOUNT_ID</string>
        <key>CF_KV_NAMESPACE_ID</key>
        <string>$CF_KV_NAMESPACE_ID</string>
        <key>CF_D1_DATABASE_ID</key>
        <string>$CF_D1_DATABASE_ID</string>
        <key>TENBIT_ADMIN_TOKEN</key>
        <string>$TENBIT_ADMIN_TOKEN</string>
        <key>VIDMOLY_API_KEY</key>
        <string>$VIDMOLY_API_KEY</string>
        <key>CONTENTST_API_KEY</key>
        <string>$CONTENTST_API_KEY</string>
        <key>TENBIT_WORKER_URL</key>
        <string>$TENBIT_WORKER_URL</string>
        <key>GEMINI_API_KEY</key>
        <string>$GEMINI_API_KEY</string>
        <key>TENBIT_GIT_BACKUP_DIR</key>
        <string>$TENBIT_GIT_BACKUP_DIR</string>
        <key>STREAM_SIGNING_SECRET</key>
        <string>$STREAM_SIGNING_SECRET</string>
        <key>PATH</key>
        <string>/usr/local/bin:/usr/bin:/bin</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>$LOG_DIR/serve.log</string>
    <key>StandardErrorPath</key>
    <string>$LOG_DIR/serve.log</string>
</dict>
</plist>
EOF
  plutil -lint "$SERVE_PLIST" >/dev/null || fail "invalid serve plist"
}

# Re-write the plist (keeps credentials in sync with this script) and load it.
install_agent() {
  write_serve_plist
  launchctl unload "$SERVE_PLIST" 2>/dev/null || true
  launchctl load "$SERVE_PLIST" && ok "launchd agent: com.tenbit.serve"
}

# --------------------------------------------------------------------------
# build (runs only when the release binary is missing)
# --------------------------------------------------------------------------

build_admin_ui() {
  # The CLI embeds `apps/tenbit-admin/dist` at compile time (rust-embed), so
  # the admin UI MUST be built before cargo — otherwise `cargo build` fails
  # with "folder '../tenbit-admin/dist/' does not exist" on a fresh checkout.
  if [ ! -f "$ROOT_DIR/apps/tenbit-admin/dist/index.html" ]; then
    say "Building the admin UI (one-time)…"
    (cd "$ROOT_DIR" && npm ci --workspace=apps/tenbit-admin && \
      npm --workspace=apps/tenbit-admin run build) || fail "admin UI build failed"
  fi
}

build_cli() {
  build_admin_ui
  if [ ! -x "$CLI_DIR/target/release/tenbit" ]; then
    say "Building tenbit release binary (one-time)…"
    (cd "$CLI_DIR" && cargo build --release)
  fi
}

# --------------------------------------------------------------------------
# lifecycle
# --------------------------------------------------------------------------

stop_all() {
  say "Stopping tenbit…"
  launchctl unload "$SERVE_PLIST" 2>/dev/null || true
  ok "stopped (launchd agent unloaded)"
}

start_all() {
  build_cli
  # Refuse to fight another app for the port — it would start, fail to bind,
  # and launchd would restart it in a loop while the other app kept serving.
  if ! is_tenbit_serving && owner="$(port_owner)" && [ -n "$owner" ]; then
    fail "port $SERVE_PORT is already in use by $owner — stop it, or change SERVE_PORT in this script"
  fi
  install_agent
  echo
  say "🎬 Tenbit is live — open http://127.0.0.1:$SERVE_PORT"
  say "   (login token: $TENBIT_ADMIN_TOKEN)"
  echo "   Logs: $LOG_DIR/serve.log   |   Stop: ./run-mac.sh stop"
}

# True only when the thing answering on the port is really `tenbit serve` —
# any other app can hold 8788, and a bare "it answers" check would call that
# a healthy panel (the "upload button does nothing" trap).
is_tenbit_serving() {
  curl -s "http://127.0.0.1:$SERVE_PORT/api/status" --max-time 2 2>/dev/null | grep -q '"hf_bucket"'
}

port_owner() {
  lsof -nP -iTCP:"$SERVE_PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1" (pid "$2")"}'
}

status() {
  echo "── tenbit on macOS (launchd) ──────────────────────"
  if is_tenbit_serving; then
    ok "tenbit panel :$SERVE_PORT  →  http://127.0.0.1:$SERVE_PORT"
  elif owner="$(port_owner)" && [ -n "$owner" ]; then
    fail "port $SERVE_PORT is held by another app: $owner — that is not the tenbit panel"
  elif launchctl list 2>/dev/null | grep -q "com.tenbit.serve"; then
    say "tenbit panel registered, starting… (check again in a few seconds)"
  else
    fail "tenbit panel not running (start with ./run-mac.sh)"
  fi
  echo "   agents: $(launchctl list | grep tenbit | awk '{print $3}' | tr '\n' ' ')"
}

case "${1:-start}" in
  start)   start_all ;;
  stop)    stop_all ;;
  restart) stop_all; sleep 1; start_all ;;
  status)  status ;;
  reload)  install_agent ;;
  *)
    echo "Usage: $0 [start|stop|restart|status|reload]"
    exit 1
    ;;
esac
