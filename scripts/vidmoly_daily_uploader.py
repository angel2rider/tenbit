#!/usr/bin/env python3
"""
Tenbit Vidmoly Daily Batch Uploader
====================================
Uploads up to 48 items per day to Vidmoly (respecting Vidmoly's 50/day API quota).
Prioritizes movies by file size (smallest first for fastest encodes) and then TV episodes.

Usage:
  python3 scripts/vidmoly_daily_uploader.py --dry-run
  python3 scripts/vidmoly_daily_uploader.py --batch-size 48
"""

import sys
import os
import argparse
import urllib.request
import urllib.error
import json
import time

DEFAULT_ADMIN_URL = os.environ.get("TENBIT_ADMIN_URL", "http://127.0.0.1:8788")
DEFAULT_TOKEN = os.environ.get("TENBIT_ADMIN_TOKEN", "8ebd38d5fde8f85505f74a1fcf444807e8d7d61ff8f33613")

def fetch_json(url: str, token: str, method: str = "GET", body: dict = None) -> dict:
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "User-Agent": "Tenbit-Vidmoly-Uploader/1.0"
    }
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_msg = e.read().decode("utf-8", errors="ignore")
        raise RuntimeError(f"HTTP {e.code}: {err_msg}")

def main():
    parser = argparse.ArgumentParser(description="Queue daily batch of uploads to Vidmoly")
    parser.add_argument("--admin-url", default=DEFAULT_ADMIN_URL, help="Tenbit Admin API base URL")
    parser.add_argument("--token", default=DEFAULT_TOKEN, help="Tenbit Admin bearer token")
    parser.add_argument("--batch-size", type=int, default=48, help="Target batch size (max 48-50 per day)")
    parser.add_argument("--dry-run", action="store_true", help="Preview the items to upload without making API calls")
    args = parser.parse_args()

    admin_url = args.admin_url.rstrip("/")
    print("=" * 70)
    print("[MEDIA] Tenbit Vidmoly Daily Batch Uploader")
    print(f"[UPLOAD] Admin Server: {admin_url}")
    print(f"[TARGET] Target Batch Size: {args.batch_size}")
    print("=" * 70)

    # 1. Get current Vidmoly overview & quota
    try:
        overview = fetch_json(f"{admin_url}/api/vidmoly", args.token)
        movies_data = fetch_json(f"{admin_url}/api/movies", args.token).get("movies", [])
    except Exception as e:
        print(f"[FAIL] Failed to reach admin API at {admin_url}: {e}")
        sys.exit(1)

    quota = overview.get("quota") or {}
    remaining = quota.get("remaining_today", 0)
    used = quota.get("used_today", 0)
    limit = quota.get("limit", 50)
    date = quota.get("date", "unknown")

    print(f"[STATS] Vidmoly Quota for {date}: {used}/{limit} used ({remaining} remaining)")

    if remaining <= 2 and not args.dry_run:
        print("⚠️ Daily API quota is almost or completely exhausted for today.")
        print("   Please wait until tomorrow's rollover (00:00 UTC) to queue the next batch.")
        sys.exit(0)

    # We leave 2 requests as a safety buffer for status checks
    allowed_uploads = min(args.batch_size, max(0, remaining - 2)) if not args.dry_run else args.batch_size
    if allowed_uploads <= 0 and not args.dry_run:
        print("⚠️ Not enough remaining quota for a safe upload batch.")
        sys.exit(0)

    # Map movie id -> versions with fileSize
    movie_sizes = {}
    for m in movies_data:
        m_id = m.get("id")
        versions = m.get("versions", [])
        if versions:
            for v in versions:
                movie_sizes[v.get("stream")] = v.get("fileSize") or 0
        movie_sizes[m.get("stream")] = m.get("fileSize") or 0

    # 2. Collect candidate items (unuploaded movies first, then TV episodes)
    candidates = []

    # Movies
    movies = overview.get("movies", [])
    for m in movies:
        versions = m.get("versions", [])
        if not versions:
            continue
        
        # Check if ANY version is already ready, uploading, or processing
        already_uploaded = any(
            v.get("vidmoly") and v["vidmoly"].get("file_code") and v["vidmoly"].get("status") not in ("failed", "unlinked", "")
            for v in versions
        )
        if already_uploaded:
            continue

        # Pick smallest version for fast encode
        best_v = min(versions, key=lambda v: movie_sizes.get(v.get("stream"), 999999999999))
        size_bytes = movie_sizes.get(best_v.get("stream"), 0)
        size_gb = size_bytes / (1024**3)

        candidates.append({
            "type": "movie",
            "title": m.get("title", m.get("id")),
            "id": m.get("id"),
            "stream": best_v.get("stream"),
            "resolution": best_v.get("resolution", ""),
            "size_gb": round(size_gb, 2),
            "size_bytes": size_bytes
        })

    # Sort movies: files <= 10GB first (ascending), then > 10GB (ascending)
    candidates.sort(key=lambda x: (x["size_gb"] > 10.0, x["size_gb"]))

    # TV Episodes (if any slots remain after movies)
    shows = overview.get("shows", [])
    for s in shows:
        show_title = s.get("title", s.get("id"))
        for sn in s.get("seasons", []):
            sn_num = sn.get("seasonNumber", 1)
            for ep in sn.get("episodes", []):
                ep_vidmoly = ep.get("vidmoly") or {}
                if ep_vidmoly.get("file_code") and ep_vidmoly.get("status") not in ("failed", "unlinked", ""):
                    continue
                size_bytes = ep.get("fileSize") or 0
                size_gb = size_bytes / (1024**3)
                candidates.append({
                    "type": "episode",
                    "title": f"{show_title} S{sn_num:02d}E{ep.get('episodeNumber', 1):02d} ({ep.get('title', '')})",
                    "id": ep.get("id"),
                    "stream": ep.get("stream"),
                    "resolution": ep.get("resolution", ""),
                    "size_gb": round(size_gb, 2),
                    "size_bytes": size_bytes
                })

    print(f"[BATCH] Total unuploaded items in catalog: {len(candidates)}")
    if not candidates:
        print("[COMPLETE] All catalog movies and episodes are already uploaded to Vidmoly!")
        sys.exit(0)

    selected = candidates[:allowed_uploads]
    print(f"[START] Selected {len(selected)} items for this batch (Quota budget: {allowed_uploads}):")
    for i, it in enumerate(selected, 1):
        print(f"  {i:02d}. [{it['type'].upper()}] {it['title']} ({it['size_gb']} GB, {it['resolution']})")

    if args.dry_run:
        print("\n[SEARCH] Dry-run complete. Run without --dry-run to trigger uploads.")
        sys.exit(0)

    # 3. Trigger bulk upload via admin API
    print(f"\n⏳ Submitting bulk upload request for {len(selected)} items to Tenbit Admin API...")
    payload = {
        "items": [
            {"movie_id": it["id"], "version_stream": it["stream"]}
            for it in selected
        ]
    }

    start_time = time.time()
    try:
        res = fetch_json(f"{admin_url}/api/vidmoly/bulk-upload", args.token, method="POST", body=payload)
        duration = time.time() - start_time
        print(f"\n[OK] Bulk upload completed in {duration:.1f}s!")
        print(f"   Queued: {res.get('queued', 0)} | Failed: {res.get('failed', 0)} | Total: {res.get('total', 0)}")
        
        # Display file codes
        results = res.get("results", [])
        print("\n[LIST] Upload Results:")
        for r in results:
            if r.get("status") == "queued":
                print(f"  ✓ {r.get('title')} -> File Code: {r.get('file_code')}")
            else:
                print(f"  ✗ {r.get('title')} -> Error: {r.get('error')}")

    except Exception as e:
        print(f"[FAIL] Upload error: {e}")
        sys.exit(1)

if __name__ == "__main__":
    main()
