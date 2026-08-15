#!/usr/bin/env bash
set -euo pipefail

# ── tenbit sync ───────────────────────────────────────────────────────────
#   A convenience script to scan the HF bucket, probe media, fetch TMDb
#   metadata, generate manifest, and sync to Cloudflare KV.
#
#   Usage:  ./sync.sh
# ────────────────────────────────────────────────────────────────────────────

HF_TOKEN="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"
HF_BUCKET="Angelrider/test"
TMDB_API_KEY="d67b9d3c45a34b9aee9a231b6b87a8db"

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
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
  cargo run -- sync${FORCE_FLAG}
