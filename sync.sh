#!/usr/bin/env bash
set -euo pipefail

# ── tenbit sync ───────────────────────────────────────────────────────────
#   A convenience script to scan the HF bucket, probe media, fetch TMDb
#   metadata, generate manifest, and sync to Cloudflare KV.
#
#   Usage:  ./sync.sh
# ────────────────────────────────────────────────────────────────────────────

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$ROOT_DIR/.env" ]; then
  set -a && source "$ROOT_DIR/.env" && set +a
fi

HF_BUCKET="${HF_BUCKET:-sacreblue/tenbit-bkp}"
TMDB_API_KEY="${TMDB_API_KEY:-d67b9d3c45a34b9aee9a231b6b87a8db}"
# Cloudflare publish (KV cache + D1 source of truth)
CF_API_TOKEN="cfut_rpuQf9FgFsyeYeehyIbRJ3WxqCyj4euYVrZcEeun29c4aed5"
CF_ACCOUNT_ID="cc4668baab24a44ebe315a3807279d15"
CF_KV_NAMESPACE_ID="5014c9be679146ce8e0d333eb2feb61a"
CF_D1_DATABASE_ID="a1b495ba-380f-42d7-8ddf-4808d76cdb34"
CONTENTST_API_KEY="${CONTENTST_API_KEY:-7c089c8ac59f967ac3f7fda598307860a3b7c213783e569b}"

CLI_DIR="$ROOT_DIR/apps/tenbit-cli"

# Parse --force flag
FORCE_FLAG=""
for arg in "$@"; do
  if [ "$arg" = "--force" ] || [ "$arg" = "-f" ]; then
    FORCE_FLAG=" --force"
  fi
done

echo "🎬 tenbit sync — bucket: $HF_BUCKET${FORCE_FLAG:+ (force mode)}"

cd "$CLI_DIR"
HF_TOKEN="$HF_TOKEN" HF_BUCKET="$HF_BUCKET" TMDB_API_KEY="$TMDB_API_KEY" \
  CF_API_TOKEN="$CF_API_TOKEN" CF_ACCOUNT_ID="$CF_ACCOUNT_ID" \
  CF_KV_NAMESPACE_ID="$CF_KV_NAMESPACE_ID" CF_D1_DATABASE_ID="$CF_D1_DATABASE_ID" \
  CONTENTST_API_KEY="$CONTENTST_API_KEY" \
  cargo run -- sync${FORCE_FLAG}
