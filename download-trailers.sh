#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# Tenbit Trailer Downloader & Uploader
# ─────────────────────────────────────────────────────────────
# Reads ~/tenbit-trailers.txt (format: "Movie Name = YouTubeURL"),
# downloads the trailer with yt-dlp, compresses it with ffmpeg,
# and uploads it to the Hugging Face bucket under trailers/.
#
# NOTE: Movie titles MUST NOT contain '=' — the parser splits on '='.
#       This works for all standard movie titles.
#
# Prerequisites on the VPS:
#   - yt-dlp (install: sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod +x /usr/local/bin/yt-dlp)
#   - ffmpeg (install: sudo apt install ffmpeg   or   brew install ffmpeg)
#   - `hf` CLI (install: pip install "huggingface_hub[cli]")
#
# Usage:
#   1. Edit ~/tenbit-trailers.txt with your YouTube links:
#        American Psycho = https://youtu.be/abc123
#        Inception = https://youtu.be/def456
#   2. Run this script:
#        bash download-trailers.sh
#
# The script skips movies where no URL is set (just "Movie Name =").
# ─────────────────────────────────────────────────────────────
set -euo pipefail

# ═══════════════════════════════════════════════════════════════
# HARDCODED CREDENTIALS — edit these if they change
# ═══════════════════════════════════════════════════════════════
HF_TOKEN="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"
HF_NAMESPACE="Angelrider"
HF_BUCKET="test"

# ═══════════════════════════════════════════════════════════════
# CONFIGURATION
# ═══════════════════════════════════════════════════════════════
TRAILER_FILE="$HOME/tenbit-trailers.txt"
WORK_DIR="/tmp/tenbit-trailers"
UPLOAD_DIR="trailers"              # folder in HF bucket

# Encoding settings (good balance: quality × file size)
VIDEO_CRF=23                       # 18-28: lower = better quality, larger file
VIDEO_PRESET="medium"              # ultrafast..veryslow: slower = better compression
AUDIO_BITRATE="128k"               # AAC stereo bitrate
MAX_HEIGHT=1080                    # max vertical resolution

# ─────────────────────────────────────────────────────────────
# HELPER FUNCTIONS
# ─────────────────────────────────────────────────────────────

# Print a coloured banner
banner() {
  echo ""
  echo "  ╔═══════════════════════════════════════════╗"
  echo "  ║   🎬  Tenbit Trailer Downloader          ║"
  echo "  ║   Download → Compress → Upload            ║"
  echo "  ╚═══════════════════════════════════════════╝"
  echo ""
}

# Print a step message
info()  { printf "  \e[36m▸\e[0m %s\n" "$1"; }
ok()    { printf "  \e[32m✓\e[0m %s\n" "$1"; }
warn()  { printf "  \e[33m⚠\e[0m %s\n" "$1" >&2; }
fail()  { printf "  \e[31m✗\e[0m %s\n" "$1" >&2; }

# Sanitize a movie name to a filesystem-safe slug.
# Examples:
#   "Avengers: Endgame"      → "avengers-endgame"
#   "K.G.F: Chapter 1"      → "kgf-chapter-1"
#   "Top Gun Maverick"       → "top-gun-maverick"
slugify() {
  echo "$1" \
    | tr '[:upper:]' '[:lower:]' \
    | sed 's/[ :.‐-][ :.‐-]*/-/g' \
    | sed 's/[^a-z0-9-]//g' \
    | sed 's/--*/-/g' \
    | sed 's/^-//;s/-$//' \
    | sed '/^$/d'
}

# Check prerequisites
check_prereqs() {
  local missing=0

  if ! command -v yt-dlp &>/dev/null; then
    fail "yt-dlp is not installed. Install: sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod +x /usr/local/bin/yt-dlp"
    missing=1
  fi

  if ! command -v ffmpeg &>/dev/null; then
    fail "ffmpeg is not installed. Install: sudo apt install ffmpeg"
    missing=1
  fi

  if ! command -v hf &>/dev/null; then
    warn "hf CLI not found — will try python upload fallback"
    if ! python3 -c "from huggingface_hub import HfApi" 2>/dev/null; then
      fail "Neither hf CLI nor huggingface_hub Python package found."
      fail "Install hf CLI: pip install huggingface_hub[cli]"
      fail "  OR install Python package: pip install huggingface_hub"
      missing=1
    fi
  fi

  if [ ! -f "$TRAILER_FILE" ]; then
    fail "Trailer file not found at $TRAILER_FILE"
    fail "Create it first with format:  Movie Name = URL"
    missing=1
  fi

  # Check HF token is set
  if [ -z "$HF_TOKEN" ]; then
    fail "HF_TOKEN is empty. Hardcode it in the script."
    missing=1
  fi

  if [ "$missing" -ne 0 ]; then
    exit 1
  fi
}

# Upload a file to HF bucket using available method
upload_file() {
  local local_file="$1"
  local remote_path="$2"

  # Method 1: hf CLI (preferred)
  if command -v hf &>/dev/null; then
    HF_TOKEN="$HF_TOKEN" hf buckets cp "$local_file" "hf://buckets/$HF_NAMESPACE/$HF_BUCKET/$remote_path" 2>&1
    return $?
  fi

  # Method 2: Python huggingface_hub
  python3 -c "
import sys
from huggingface_hub import HfApi

api = HfApi(token='$HF_TOKEN')
api.upload_file(
    path_or_fileobj='$local_file',
    path_in_repo='$remote_path',
    repo_id='$HF_NAMESPACE/$HF_BUCKET',
    repo_type='bucket',
)
" 2>&1
  return $?
}

# ─────────────────────────────────────────────────────────────
# MAIN
# ─────────────────────────────────────────────────────────────

banner
check_prereqs

# Create work directory
mkdir -p "$WORK_DIR"

# Parse the trailer file
# Format: Movie Name = URL
# Lines without a URL (just "Movie Name =") are skipped.
entries=()
while IFS='=' read -r name url; do
  name="$(echo "$name" | sed 's/[[:space:]]*$//')"  # trim trailing space
  url="$(echo "$url" | sed 's/^[[:space:]]*//')"    # trim leading space

  if [ -z "$name" ]; then
    continue  # skip empty lines
  fi

  if [ -z "$url" ]; then
    warn "Skipping \"$name\" — no URL set"
    continue
  fi

  entries+=("$name" "$url")
done < "$TRAILER_FILE"

total=$(( ${#entries[@]} / 2 ))

if [ "$total" -eq 0 ]; then
  warn "No trailers to download. Add YouTube URLs to $TRAILER_FILE"
  info "Format: Movie Name = https://youtu.be/XXX"
  exit 0
fi

info "Found $total trailer(s) to process"
echo ""

success_count=0
fail_count=0

for (( i=0; i<${#entries[@]}; i+=2 )); do
  movie_name="${entries[$i]}"
  youtube_url="${entries[$i+1]}"
  slug="$(slugify "$movie_name")"
  if [ -z "$slug" ]; then
    slug="movie-${current}"
  fi
  current=$(( i/2 + 1 ))

  echo "  ─────────────────────────────────────────────"
  info "[$current/$total] $movie_name"
  info "    URL:  $youtube_url"
  info "    Slug: $slug"

  # Skip if already uploaded (check by trying to list the file)
  # We just re-upload which is idempotent

  # ── Step 1: Download with yt-dlp ──
  info "    Step 1: Downloading..."
  raw_file="$WORK_DIR/${slug}_raw.mp4"

  # Remove partial downloads from previous runs
  rm -f "$raw_file" "${raw_file}.part" "${raw_file}.ytdl"

  if ! yt-dlp \
    -f "bestvideo[height<=${MAX_HEIGHT}]+bestaudio/best[height<=${MAX_HEIGHT}]" \
    --merge-output-format mp4 \
    --output "$raw_file" \
    --no-playlist \
    --no-warnings \
    --no-progress \
    "$youtube_url" 2>&1; then
    warn "    Download failed for \"$movie_name\" — skipping"
    fail_count=$(( fail_count + 1 ))
    continue
  fi

  if [ ! -f "$raw_file" ]; then
    warn "    Downloaded file not found for \"$movie_name\" — skipping"
    fail_count=$(( fail_count + 1 ))
    continue
  fi

  # Get file size
  raw_size=$(stat -f%z "$raw_file" 2>/dev/null || stat --format=%s "$raw_file" 2>/dev/null || echo 0)
  raw_size_mb=$(( raw_size / 1048576 ))
  ok "    Downloaded ($raw_size_mb MB)"

  # ── Step 2: Compress with ffmpeg ──
  info "    Step 2: Compressing..."
  compressed_file="$WORK_DIR/${slug}.mp4"

  if ! ffmpeg -y \
    -i "$raw_file" \
    -c:v libx264 \
    -preset "$VIDEO_PRESET" \
    -crf "$VIDEO_CRF" \
    -vf "scale='min(1920,iw)':min'(${MAX_HEIGHT},ih)':force_original_aspect_ratio=decrease" \
    -c:a aac \
    -b:a "$AUDIO_BITRATE" \
    -movflags +faststart \
    "$compressed_file" 2>&1; then
    warn "    Compression failed for \"$movie_name\" — uploading raw instead"
    compressed_file="$raw_file"
  else
    comp_size=$(stat -f%z "$compressed_file" 2>/dev/null || stat --format=%s "$compressed_file" 2>/dev/null || echo 0)
    comp_size_mb=$(( comp_size / 1048576 ))
    ok "    Compressed ($comp_size_mb MB)"
  fi

  # ── Step 3: Upload to HF bucket ──
  info "    Step 3: Uploading..."
  remote_path="$UPLOAD_DIR/${slug}.mp4"

  if upload_file "$compressed_file" "$remote_path"; then
    ok "    Uploaded → $remote_path"
    success_count=$(( success_count + 1 ))
  else
    warn "    Upload failed for \"$movie_name\""
    fail_count=$(( fail_count + 1 ))
  fi

  # Clean up this trailer's temp files
  rm -f "$raw_file" "$compressed_file"

  echo ""
done

# ─────────────────────────────────────────────────────────────
# SUMMARY
# ─────────────────────────────────────────────────────────────
echo "  ═══════════════════════════════════════════"
echo ""
ok "Completed: $success_count / $total uploaded"
if [ "$fail_count" -gt 0 ]; then
  warn "Failed:   $fail_count"
fi
echo ""

# Save a record of what was uploaded
RECORD_FILE="$HOME/tenbit-trailers-uploaded.txt"
cat > "$RECORD_FILE" << RECORD
# Tenbit Trailers — Uploaded on $(date)
# Format: movie_slug -> trailers/movie_slug.mp4
RECORD

echo "  Upload record saved to ~/tenbit-trailers-uploaded.txt"
echo ""
