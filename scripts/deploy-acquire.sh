#!/usr/bin/env bash
# Deploy the Acquire resolver to the VPS and restart its service.
#
# The resolver (hdhub_agent.py + hdhub4u_bypass.py + domains.json) is developed
# in the archive repo's movies/ folder. The VPS runs a COPY, so it silently goes
# stale when that repo changes (2026-12-15: an outdated bypass resolved 0 links
# for most mirrors). Run this after updating the resolver.
#
# Usage:
#   scripts/deploy-acquire.sh /path/to/archive/movies
#
# Env: VPS_HOST (default 140.245.223.105), VPS_USER (ubuntu),
#      VPS_KEY (~/.ssh/tenbit-vps), ACQUIRE_DIR (/opt/tenbit/acquire)
set -euo pipefail

SRC="${1:-${ACQUIRE_SRC:-}}"
if [ -z "$SRC" ] || [ ! -d "$SRC" ]; then
  echo "usage: $0 <resolver source dir>   (e.g. the archive repo's movies/ folder)" >&2
  exit 1
fi

VPS_HOST="${VPS_HOST:-140.245.223.105}"
VPS_USER="${VPS_USER:-ubuntu}"
VPS_KEY="${VPS_KEY:-$HOME/.ssh/tenbit-vps}"
REMOTE="${ACQUIRE_DIR:-/opt/tenbit/acquire}"

FILES=(hdhub_agent.py hdhub4u_bypass.py domains.json)
for f in "${FILES[@]}"; do
  if [ ! -f "$SRC/$f" ]; then
    echo "missing $SRC/$f" >&2
    exit 1
  fi
done

echo "Deploying ${FILES[*]} from $SRC to $VPS_USER@$VPS_HOST:$REMOTE"
scp -i "$VPS_KEY" "${FILES[@]/#/$SRC/}" "$VPS_USER@$VPS_HOST:$REMOTE/"

ssh -i "$VPS_KEY" "$VPS_USER@$VPS_HOST" \
  "sudo systemctl restart tenbit-acquire.service && sleep 1 && systemctl is-active tenbit-acquire.service"

echo "Acquire resolver updated and restarted."