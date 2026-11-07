#!/usr/bin/env python3
"""
Remote Stream Remuxer for Tenbit (GitHub Actions Runner)

Remuxes a video file in the Hugging Face bucket without re-encoding,
dropping corrupted/problematic streams (e.g. malformed AAC tracks in PMi-XDMovies releases)
and uploading the clean container back to the Hugging Face bucket.
"""

import os
import sys
import time
import hmac
import hashlib
import argparse
import subprocess
import shutil
import urllib.parse
from pathlib import Path

# Subtitles extraction helper if available
try:
    from subtitles_extract import extract_and_upload_subtitles
    SUBTITLES_AVAILABLE = True
except ImportError:
    try:
        sys.path.insert(0, str(Path(__file__).parent))
        from subtitles_extract import extract_and_upload_subtitles
        SUBTITLES_AVAILABLE = True
    except ImportError:
        SUBTITLES_AVAILABLE = False


def format_bytes(bytes_num):
    if bytes_num is None:
        return "Unknown size"
    for unit in ['B', 'KB', 'MB', 'GB', 'TB']:
        if abs(bytes_num) < 1024.0:
            return f"{bytes_num:3.1f} {unit}"
        bytes_num /= 1024.0
    return f"{bytes_num:.1f} PB"


def format_duration(seconds: float) -> str:
    seconds = int(max(seconds, 0))
    if seconds < 60:
        return f"{seconds}s"
    m, s = divmod(seconds, 60)
    if m < 60:
        return f"{m}m {s:02d}s"
    h, m = divmod(m, 60)
    return f"{h}h {m:02d}m"


def get_signed_url(stream: str, secret: str, worker_url: str) -> str:
    expires = int(time.time()) + 24 * 3600
    sig = hmac.new(secret.encode(), f"{stream}:{expires}".encode(), hashlib.sha256).hexdigest()
    encoded = "/".join(urllib.parse.quote(part) for part in stream.split("/"))
    return f"{worker_url.rstrip('/')}/api/dl/{encoded}?expires={expires}&sig={sig}"


def upload_file_to_hf(local_path: str, remote_path: str, bucket: str, token: str) -> bool:
    file_size = os.path.getsize(local_path)
    print(f"[UPLOAD] Uploading to HF: {remote_path} ({format_bytes(file_size)})...", flush=True)
    start_up = time.time()

    # Method 1: hf CLI
    try:
        env = os.environ.copy()
        env["HF_TOKEN"] = token
        cmd = ["hf", "buckets", "cp", local_path, f"hf://buckets/{bucket}/{remote_path}"]
        res = subprocess.run(cmd, env=env, capture_output=True, text=True)
        if res.returncode == 0:
            elapsed = max(time.time() - start_up, 0.001)
            print(f"[OK] Successfully uploaded via hf CLI in {format_duration(elapsed)}: {remote_path}", flush=True)
            return True
        else:
            print(f"[WARN] hf CLI upload error ({res.stderr.strip()}), falling back to HfApi...", flush=True)
    except Exception as e:
        print(f"[WARN] hf CLI error ({e}), falling back to HfApi...", flush=True)

    # Method 2: HfApi fallback
    try:
        from huggingface_hub import HfApi
        api = HfApi(token=token)
        api.upload_file(
            path_or_fileobj=local_path,
            path_in_repo=remote_path,
            repo_id=bucket
        )
        elapsed = max(time.time() - start_up, 0.001)
        print(f"[OK] Successfully uploaded via HfApi in {format_duration(elapsed)}: {remote_path}", flush=True)
        return True
    except Exception as e:
        print(f"[ERROR] HfApi upload failed: {e}", flush=True)

    return False


def main():
    parser = argparse.ArgumentParser(description="Remux video stream to fix corrupted tracks")
    parser.add_argument("--stream", default=os.getenv("STREAM_PATH", "movies/Sarvam.Maya.2025.1080p.JHS.WEB-DL.MULTi.DDP5.1.H.265-PMi-XDMovies.mkv"))
    parser.add_argument("--map-args", default=os.getenv("MAP_ARGS", "-map 0:v:0 -map 0:1 -map 0:3 -map 0:4 -map 0:6 -map 0:7 -map 0:s?"))
    parser.add_argument("--bucket", default=os.getenv("HF_BUCKET"))
    parser.add_argument("--token", default=os.getenv("HF_TOKEN"))
    parser.add_argument("--secret", default=os.getenv("STREAM_SIGNING_SECRET"))
    parser.add_argument("--worker-url", default=os.getenv("TENBIT_WORKER_URL", "https://tenbit.thegt.dpdns.org"))
    args = parser.parse_args()

    stream = args.stream
    map_args = args.map_args.strip()
    bucket = args.bucket
    token = args.token
    secret = args.secret
    worker_url = args.worker_url

    if not bucket or not token:
        print("[ERROR] HF_BUCKET and HF_TOKEN are required", flush=True)
        sys.exit(1)

    print(f"[REMUX] Target stream: {stream}", flush=True)
    print(f"[REMUX] Map arguments: {map_args}", flush=True)

    temp_input = Path("/tmp/input.mkv")
    temp_clean = Path("/tmp/clean.mkv")

    if temp_input.exists():
        temp_input.unlink()
    if temp_clean.exists():
        temp_clean.unlink()

    # Step 1: Download input file
    downloaded = False
    if secret:
        print("[DOWNLOAD] Generating signed worker download URL...", flush=True)
        signed_url = get_signed_url(stream, secret, worker_url)
        print("[DOWNLOAD] Downloading via aria2c from Cloudflare worker edge...", flush=True)
        aria_cmd = [
            "aria2c",
            "-x", "16",
            "-s", "16",
            "-k", "5M",
            "--file-allocation=none",
            "--disk-cache=64M",
            "--optimize-concurrent-downloads=true",
            "--retry-wait=3",
            "--max-tries=5",
            "--summary-interval=10",
            "--dir=/tmp",
            "-o", "input.mkv",
            signed_url
        ]
        res = subprocess.run(aria_cmd)
        if res.returncode == 0 and temp_input.exists() and temp_input.stat().st_size > 100 * 1024 * 1024:
            downloaded = True
            print(f"[DOWNLOAD] Downloaded {format_bytes(temp_input.stat().st_size)} successfully via aria2c", flush=True)

    if not downloaded:
        print("[DOWNLOAD] Attempting download via hf CLI from HF bucket...", flush=True)
        env = os.environ.copy()
        env["HF_TOKEN"] = token
        cmd = ["hf", "buckets", "cp", f"hf://buckets/{bucket}/{stream}", str(temp_input)]
        res = subprocess.run(cmd, env=env)
        if res.returncode == 0 and temp_input.exists() and temp_input.stat().st_size > 100 * 1024 * 1024:
            downloaded = True
            print(f"[DOWNLOAD] Downloaded {format_bytes(temp_input.stat().st_size)} successfully via hf CLI", flush=True)

    if not downloaded:
        print("[ERROR] Failed to download input file", flush=True)
        sys.exit(1)

    # Step 2: Remux with ffmpeg stream copy
    print(f"[REMUX] Executing ffmpeg stream-copy to {temp_clean}...", flush=True)
    start_remux = time.time()
    ffmpeg_cmd = [
        "ffmpeg", "-y", "-v", "error", "-stats",
        "-i", str(temp_input),
        *map_args.split(),
        "-c", "copy",
        str(temp_clean)
    ]
    res = subprocess.run(ffmpeg_cmd)
    if res.returncode != 0 or not temp_clean.exists() or temp_clean.stat().st_size < 100 * 1024 * 1024:
        print(f"[ERROR] ffmpeg remux failed with code {res.returncode}", flush=True)
        sys.exit(1)

    remux_duration = time.time() - start_remux
    print(f"[REMUX] Completed in {format_duration(remux_duration)}: Clean file size {format_bytes(temp_clean.stat().st_size)}", flush=True)

    # Delete input file IMMEDIATELY to free disk (halves peak SSD usage!)
    if temp_input.exists():
        print(f"[CLEANUP] Deleting input file to free {format_bytes(temp_input.stat().st_size)} disk space...", flush=True)
        temp_input.unlink()

    # Step 3: Probe clean file with ffprobe to verify integrity
    print("[VERIFY] Running ffprobe validation on remuxed container...", flush=True)
    probe_cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "stream=index,codec_name,codec_type",
        "-of", "json",
        str(temp_clean)
    ]
    probe_res = subprocess.run(probe_cmd, capture_output=True, text=True)
    if probe_res.returncode == 0:
        print(f"[VERIFY] ffprobe output:\n{probe_res.stdout.strip()}", flush=True)
    else:
        print(f"[WARN] ffprobe check returned warning: {probe_res.stderr.strip()}", flush=True)

    # Step 4: Extract and register embedded subtitles if available
    subtitles_file = Path("subtitles.json")
    if SUBTITLES_AVAILABLE:
        print("[SUBTITLES] Probing embedded subtitles for extraction...", flush=True)
        try:
            target_folder = str(Path(stream).parent)
            extracted = extract_and_upload_subtitles(
                local_video_path=temp_clean,
                dest_remote_path=stream,
                target_folder=target_folder,
                bucket=bucket,
                token=token,
                upload_fn=upload_file_to_hf
            )
            print(f"[SUBTITLES] Extracted and uploaded {len(extracted)} subtitle track(s)", flush=True)
        except Exception as e:
            print(f"[SUBTITLES] [WARN] Subtitle extraction error: {e}", flush=True)

    # Step 5: Upload clean remux back to HF bucket
    ok = upload_file_to_hf(str(temp_clean), stream, bucket, token)
    if not ok:
        print("[ERROR] Failed to upload clean file to Hugging Face", flush=True)
        sys.exit(1)

    # Step 6: Cleanup
    print("[CLEANUP] Removing temporary video files...", flush=True)
    if temp_clean.exists():
        temp_clean.unlink()

    print("[SUCCESS] Remux and upload completed successfully!", flush=True)


if __name__ == "__main__":
    main()
