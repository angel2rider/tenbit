#!/usr/bin/env python3
"""
Remote Media Ingest Helper for Tenbit (GitHub Actions Runner)
Downloads direct media links via aria2c or stream-extracts large 60GB season ZIPs
file-by-file to conserve runner disk space, and uploads directly to Hugging Face bucket.
"""

import os
import sys
import argparse
import subprocess
import shutil
import urllib.parse
import urllib.request
import time
import zipfile
from pathlib import Path

# Media file extensions to keep when extracting archives
MEDIA_EXTENSIONS = {
    ".mkv", ".mp4", ".avi", ".mov", ".webm", ".m4v", ".ts",
    ".srt", ".vtt", ".sub", ".idx", ".nfo"
}

def format_bytes(bytes_num):
    """Format bytes into human-readable representation."""
    if bytes_num is None:
        return "Unknown size"
    for unit in ['B', 'KB', 'MB', 'GB', 'TB']:
        if abs(bytes_num) < 1024.0:
            return f"{bytes_num:3.1f} {unit}"
        bytes_num /= 1024.0
    return f"{bytes_num:.1f} PB"

def upload_file_to_hf(local_path: str, remote_path: str, bucket: str, token: str) -> bool:
    """Upload a file to Hugging Face bucket using hf CLI (native for HF S3 buckets)."""
    print(f"☁️  Uploading to HF: {remote_path} ({format_bytes(os.path.getsize(local_path))})...")
    
    # Method 1: hf CLI (primary for HF S3 buckets)
    try:
        env = os.environ.copy()
        env["HF_TOKEN"] = token
        cmd = ["hf", "buckets", "cp", local_path, f"hf://buckets/{bucket}/{remote_path}"]
        res = subprocess.run(cmd, env=env, capture_output=True, text=True)
        if res.returncode == 0:
            print(f"✅ Successfully uploaded via hf CLI: {remote_path}")
            return True
        else:
            print(f"⚠️  hf CLI upload error ({res.stderr.strip()}), attempting HfApi fallback...")
    except Exception as e:
        print(f"⚠️  hf CLI error ({e}), attempting HfApi fallback...")

    # Method 2: HfApi fallback (for standard model/dataset repos)
    try:
        from huggingface_hub import HfApi
        api = HfApi(token=token)
        api.upload_file(
            path_or_fileobj=local_path,
            path_in_repo=remote_path,
            repo_id=bucket
        )
        print(f"✅ Successfully uploaded via HfApi: {remote_path}")
        return True
    except Exception as e:
        print(f"❌ Upload failed: {e}")

    return False

def get_clean_basename(path_str: str) -> str:
    """Strip query parameters and decode URL escaping to get the filename."""
    parsed = urllib.parse.urlparse(path_str)
    path = urllib.parse.unquote(parsed.path)
    return Path(path).name

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"

def get_remote_file_size(url: str):
    """Query Content-Length of the remote URL via HEAD or Range request."""
    try:
        req = urllib.request.Request(url, method='HEAD', headers={'User-Agent': USER_AGENT})
        with urllib.request.urlopen(req, timeout=10) as resp:
            cl = resp.headers.get('Content-Length')
            if cl and cl.isdigit():
                return int(cl)
    except Exception:
        pass

    try:
        req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT, 'Range': 'bytes=0-0'})
        with urllib.request.urlopen(req, timeout=10) as resp:
            cr = resp.headers.get('Content-Range')
            if cr and '/' in cr:
                total_str = cr.split('/')[-1].strip()
                if total_str.isdigit():
                    return int(total_str)
    except Exception:
        pass
    return None

def process_remote_zip(url: str, target_folder: str, bucket: str, token: str) -> bool:

    """
    Attempt episode-by-episode extraction via remotezip (HTTP Range requests).
    Maintains peak local disk usage to only ONE episode at a time (~2-5GB),
    enabling massive 60GB-100GB season ZIP ingests on a standard runner.
    """
    try:
        from remotezip import RemoteZip
    except ImportError:
        print("ℹ️  remotezip package not installed, falling back to direct download...")
        return False

    print("🔍 Checking if remote server supports HTTP Range requests for streaming zip...")
    work_dir = Path("/tmp/stream_extract")
    work_dir.mkdir(parents=True, exist_ok=True)

    try:
        headers = {"User-Agent": USER_AGENT}
        with RemoteZip(url, headers=headers) as rz:
            all_files = rz.namelist()

            print(f"📦 Archive contains {len(all_files)} total items.")

            # Filter relevant video and subtitle tracks
            media_files = [
                f for f in all_files
                if not f.endswith('/') and Path(f).suffix.lower() in MEDIA_EXTENSIONS
                and not Path(f).name.startswith("._") # skip macOS metadata
            ]

            if not media_files:
                print("⚠️  No media files found via remotezip inspection. Falling back...")
                return False

            total = len(media_files)
            print(f"🎯 Found {total} media/subtitle file(s) in ZIP. Extracting episode-by-episode...")

            for idx, member in enumerate(media_files, 1):
                clean_name = Path(member).name
                dest_remote_path = f"{target_folder.strip('/')}/{clean_name}"
                local_extracted = work_dir / clean_name

                print(f"\n[{idx}/{total}] ⬇️ Streaming & extracting: {member}")
                # Extract single member to disk
                rz.extract(member, path=str(work_dir))
                
                # If extracted in subfolder, move it to clean local path
                extracted_path = work_dir / member
                if extracted_path.exists() and extracted_path != local_extracted:
                    extracted_path.replace(local_extracted)

                if not local_extracted.exists():
                    print(f"❌ Failed to find extracted file: {local_extracted}")
                    continue

                # Upload immediately to Hugging Face
                success = upload_file_to_hf(str(local_extracted), dest_remote_path, bucket, token)
                
                # Delete local file immediately to reclaim disk space!
                if local_extracted.exists():
                    local_extracted.unlink()
                
                # Clean up any leftover empty parent directories in work_dir
                for p in work_dir.glob("**/*"):
                    if p.is_dir() and not any(p.iterdir()):
                        shutil.rmtree(p, ignore_errors=True)

                if not success:
                    print(f"⚠️  Warning: Failed to upload {clean_name}")

            print("\n🎉 Completed episode-by-episode streaming extraction and upload!")
            return True

    except Exception as e:
        print(f"⚠️  RemoteZip Range extraction failed or not supported by server: {e}")
        print("Falling back to full download with aria2c...")
        return False

def process_direct_download(url: str, target_folder: str, custom_filename: str, extract_archives: bool, bucket: str, token: str) -> bool:
    """Download using aria2c with 16 connections and process the downloaded file."""
    work_dir = Path("/tmp/aria2_downloads")
    work_dir.mkdir(parents=True, exist_ok=True)

    clean_name = custom_filename.strip() if custom_filename else get_clean_basename(url)
    if not clean_name:
        clean_name = f"download_{int(time.time())}.media"

    output_path = work_dir / clean_name

    print(f"🚀 Starting high-speed download via aria2c (16 parallel connections)...")
    print(f"   URL: {url}")
    print(f"   Target: {output_path}")

    aria_cmd = [
        "aria2c",
        f"--user-agent={USER_AGENT}",
        "-x", "16",
        "-s", "16",
        "-j", "16",
        "-k", "1M",
        "--file-allocation=none",
        "--auto-file-renaming=false",
        "--allow-overwrite=true",
        "--summary-interval=5",
        "--dir", str(work_dir),
        "--out", clean_name,
        url
    ]

    res = subprocess.run(aria_cmd)
    if res.returncode != 0 or not output_path.exists():
        print(f"❌ aria2c download failed with exit code {res.returncode}")
        return False

    downloaded_size = output_path.stat().st_size
    print(f"✅ Download complete: {clean_name} ({format_bytes(downloaded_size)})")

    # Check if archive extraction is enabled and file is an archive
    is_archive = output_path.suffix.lower() in [".zip", ".rar", ".7z", ".tar", ".gz", ".bz2"]
    
    if extract_archives and is_archive:
        print(f"📦 Extracting archive: {clean_name}...")
        extract_dir = Path("/tmp/archive_extracted")
        extract_dir.mkdir(parents=True, exist_ok=True)

        if output_path.suffix.lower() == ".zip" and zipfile.is_zipfile(output_path):
            all_success = True
            with zipfile.ZipFile(output_path, 'r') as zf:
                media_members = [
                    m for m in zf.namelist()
                    if not m.endswith('/') and Path(m).suffix.lower() in MEDIA_EXTENSIONS
                    and not Path(m).name.startswith("._")
                ]
                total_files = len(media_members)
                print(f"🎯 Found {total_files} media file(s) in ZIP. Extracting and uploading file-by-file...")

                for idx, member in enumerate(media_members, 1):
                    clean_file_name = Path(member).name
                    remote_dest = f"{target_folder.strip('/')}/{clean_file_name}"
                    print(f"\n[{idx}/{total_files}] 📂 Unpacking: {clean_file_name}...")
                    zf.extract(member, path=str(extract_dir))
                    extracted_path = extract_dir / member
                    if not extracted_path.exists():
                        print(f"❌ Extracted file not found at: {extracted_path}")
                        all_success = False
                        continue

                    up_ok = upload_file_to_hf(str(extracted_path), remote_dest, bucket, token)
                    if not up_ok:
                        all_success = False

                    # Delete extracted file immediately to minimize disk usage
                    if extracted_path.exists():
                        extracted_path.unlink()

            # Delete downloaded archive
            if output_path.exists():
                output_path.unlink()
            shutil.rmtree(extract_dir, ignore_errors=True)
            print("\n🎉 Finished uploading all extracted files!")
            return all_success
        else:
            # Extract using 7z for rar, 7z, tar, or other formats
            extract_cmd = ["7z", "x", "-y", f"-o{extract_dir}", str(output_path)]
            sub_res = subprocess.run(extract_cmd)
            
            # Delete original archive immediately to free up SSD space
            print(f"🧹 Deleting downloaded archive {clean_name} to free disk space...")
            if output_path.exists():
                output_path.unlink()

            if sub_res.returncode != 0:
                print(f"❌ Archive extraction failed with code {sub_res.returncode}")
                return False

            # Find all media and subtitle files
            extracted_files = [
                f for f in extract_dir.rglob("*")
                if f.is_file() and f.suffix.lower() in MEDIA_EXTENSIONS
                and not f.name.startswith("._")
            ]

            total_files = len(extracted_files)
            print(f"🎯 Found {total_files} media file(s) in extracted archive.")
            all_success = True

            for idx, file_path in enumerate(extracted_files, 1):
                remote_dest = f"{target_folder.strip('/')}/{file_path.name}"
                up_ok = upload_file_to_hf(str(file_path), remote_dest, bucket, token)
                if not up_ok:
                    all_success = False
                file_path.unlink()

            shutil.rmtree(extract_dir, ignore_errors=True)
            print("🎉 Finished uploading all extracted files!")
            return all_success

    else:
        # Single video file upload
        remote_dest = f"{target_folder.strip('/')}/{clean_name}"
        success = upload_file_to_hf(str(output_path), remote_dest, bucket, token)
        if output_path.exists():
            output_path.unlink()
        return success

def main():
    parser = argparse.ArgumentParser(description="Remote Media Ingest & Upload to Hugging Face Bucket")
    parser.add_argument("--url", required=True, help="Direct download URL")
    parser.add_argument("--target", required=True, help="Target folder in Hugging Face bucket (e.g. movies/Title or shows/Title/Season 1)")
    parser.add_argument("--custom-name", default="", help="Optional custom filename override")
    parser.add_argument("--extract-archives", action="store_true", default=True, help="Extract archives like zip/rar")
    parser.add_argument("--no-extract", dest="extract_archives", action="store_false", help="Do not extract archives")
    args = parser.parse_args()

    token = os.environ.get("HF_TOKEN")
    bucket = os.environ.get("HF_BUCKET", "Angelrider/test")

    if not token:
        print("❌ Error: HF_TOKEN environment variable is not set!")
        sys.exit(1)

    url = args.url.strip()
    target_folder = args.target.strip()
    custom_name = args.custom_name.strip()

    print("═══════════════════════════════════════════════════════════════")
    print("🎬  Tenbit Remote Ingest Pipeline")
    print("═══════════════════════════════════════════════════════════════")
    print(f"• URL:           {url}")
    print(f"• Target Folder: {target_folder}")
    print(f"• HF Bucket:     {bucket}")
    if custom_name:
        print(f"• Custom Name:   {custom_name}")
    print("═══════════════════════════════════════════════════════════════\n")

    # Smart Size-Adaptive Decision:
    # 25 GB threshold for direct download vs range-based streaming extraction.
    MAX_DIRECT_ZIP_SIZE = 25 * 1024 * 1024 * 1024  # 25 GB
    is_zip = ".zip" in url.lower()
    success = False

    if is_zip and args.extract_archives:
        print("🔍 Probing remote archive size...")
        remote_size = get_remote_file_size(url)

        if remote_size is not None:
            print(f"📊 Remote archive size: {format_bytes(remote_size)}")
            if remote_size > MAX_DIRECT_ZIP_SIZE:
                print(f"📦 Archive size ({format_bytes(remote_size)}) exceeds direct threshold (25 GB).")
                print("   Using episode-by-episode streaming extraction (remotezip) to conserve runner disk space...")
                success = process_remote_zip(url, target_folder, bucket, token)
                if not success:
                    print("⚠️ RemoteZip Range extraction failed, attempting direct download fallback...")
                    success = process_direct_download(url, target_folder, custom_name, args.extract_archives, bucket, token)
            else:
                print(f"⚡ Archive size ({format_bytes(remote_size)}) fits runner SSD (<= 25 GB).")
                print("   Using high-speed 16-connection aria2c download & local unpacking...")
                success = process_direct_download(url, target_folder, custom_name, args.extract_archives, bucket, token)
                if not success:
                    print("⚠️ Direct aria2c download failed, falling back to remotezip streaming extraction...")
                    success = process_remote_zip(url, target_folder, bucket, token)
        else:
            print("ℹ️  Could not determine remote archive size in advance.")
            print("   Defaulting to remotezip streaming extraction to safeguard runner disk...")
            success = process_remote_zip(url, target_folder, bucket, token)
            if not success:
                print("⚠️ RemoteZip failed, falling back to direct download via aria2c...")
                success = process_direct_download(url, target_folder, custom_name, args.extract_archives, bucket, token)
    else:
        print("⚡ Executing direct multi-connection download via aria2c...")
        success = process_direct_download(url, target_folder, custom_name, args.extract_archives, bucket, token)

    if success:
        print("\n✨ All media files successfully ingested into Hugging Face bucket!")
        sys.exit(0)
    else:
        print("\n❌ Media ingest failed!")
        sys.exit(1)

if __name__ == "__main__":
    main()
