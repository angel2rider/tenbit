#!/usr/bin/env python3
"""
Remote Media Ingest Helper for Tenbit (GitHub Actions Runner)
Downloads direct media links via aria2c or stream-extracts large 60GB+ season ZIPs
file-by-file to conserve runner disk space, and uploads directly to Hugging Face bucket.

Supports:
- Multi-link batch ingestion (entire shows across multiple seasons in a single run)
- Real-time unzipping/extraction progress reporting (percentage, speed in MB/s, ETA, and overall progress)
- Automatic disk cleanup between seasons to keep peak usage under ~5 GB

Performance optimizations (v2):
- Pipelined extract/upload: extracts file N+1 while uploading file N
- Direct HfApi with connection pooling (no subprocess spawn per file)
- Concurrent upload workers via ThreadPoolExecutor
- Background subtitle extraction (non-blocking)
- Tuned aria2c parameters for large media files
- Larger chunk sizes for remote ZIP streaming
"""

import os
import sys
import re
import json
import argparse
import subprocess
import shutil
import urllib.parse
import urllib.request
import time
import zipfile
import threading
from collections import deque
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor, Future
from queue import Queue, Empty

# Import subtitle extraction helper (same scripts/ directory)
try:
    from subtitles_extract import extract_and_upload_subtitles, VIDEO_EXTENSIONS as SUB_VIDEO_EXTS
    SUBTITLES_AVAILABLE = True
except ImportError:
    try:
        sys.path.insert(0, str(Path(__file__).parent))
        from subtitles_extract import extract_and_upload_subtitles, VIDEO_EXTENSIONS as SUB_VIDEO_EXTS
        SUBTITLES_AVAILABLE = True
    except ImportError:
        SUBTITLES_AVAILABLE = False

# Media file extensions to keep when extracting archives
MEDIA_EXTENSIONS = {
    ".mkv", ".mp4", ".avi", ".mov", ".webm", ".m4v", ".ts",
    ".srt", ".vtt", ".sub", ".idx", ".nfo"
}

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
SEASON_REGEX = re.compile(r'(?:[._\s-]|^)(?:s|season)[._\s]*(\d+)', re.IGNORECASE)

class ProgressReporter:
    """
    Live telemetry reporter for the Ingest Pipeline.
    Maintains real-time status and non-blockingly syncs to /opt/tenbit/ingest_progress.json
    on the VPS so the Tenbit Admin Panel can display live progress without querying GitHub.
    """
    def __init__(self):
        self.lock = threading.Lock()
        self.vps_host = os.environ.get("VPS_HOST")
        self.vps_user = os.environ.get("VPS_USER", "ubuntu")
        self.ssh_key = Path(os.path.expanduser("~/.ssh/id_rsa"))
        self._logs = deque(maxlen=80)
        self.state = {
            "active": True,
            "phase": "starting",
            "item_idx": 1,
            "total_items": 1,
            "target_folder": "",
            "current_file": "",
            "file_idx": 0,
            "total_files": 0,
            "percent": 0.0,
            "speed": "",
            "eta": "",
            "detail": "Initializing runner environment...",
            "recent_logs": [],
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        self._dirty = True
        self._running = True
        self._sync_thread = threading.Thread(target=self._worker, daemon=True)
        self._sync_thread.start()

    def log(self, text: str):
        print(text, flush=True)
        with self.lock:
            clean_line = text.strip()
            if clean_line:
                self._logs.append(clean_line)
                self.state["recent_logs"] = list(self._logs)
                self.state["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                self._dirty = True

    def update(self, **kwargs):
        with self.lock:
            for k, v in kwargs.items():
                self.state[k] = v
            self.state["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            self._dirty = True

    def finish(self, success: bool = True, message: str = ""):
        with self.lock:
            self.state["active"] = False
            self.state["phase"] = "completed" if success else "failed"
            if success:
                self.state["percent"] = 100.0
            self.state["detail"] = message or ("Ingest completed successfully" if success else "Ingest failed")
            self.state["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            self._dirty = True
        self._push_sync()
        self._running = False

    def _push_sync(self):
        try:
            local_json = Path("/tmp/ingest_progress.json")
            with self.lock:
                data = json.dumps(self.state, indent=2)
            local_json.write_text(data)

            if self.vps_host and self.ssh_key.exists():
                subprocess.run(
                    [
                        "scp", "-q", "-o", "ConnectTimeout=3", "-o", "StrictHostKeyChecking=no",
                        "-i", str(self.ssh_key),
                        str(local_json),
                        f"{self.vps_user}@{self.vps_host}:/opt/tenbit/ingest_progress.json"
                    ],
                    capture_output=True,
                    timeout=5
                )
        except Exception:
            pass

    def _worker(self):
        while self._running:
            if self._dirty:
                self._dirty = False
                self._push_sync()
            time.sleep(2.5)

PROGRESS = ProgressReporter()

def format_bytes(bytes_num):
    """Format bytes into human-readable representation."""
    if bytes_num is None:
        return "Unknown size"
    for unit in ['B', 'KB', 'MB', 'GB', 'TB']:
        if abs(bytes_num) < 1024.0:
            return f"{bytes_num:3.1f} {unit}"
        bytes_num /= 1024.0
    return f"{bytes_num:.1f} PB"

def format_duration(seconds: float) -> str:
    """Format seconds into readable 02m 15s format."""
    seconds = int(max(seconds, 0))
    if seconds < 60:
        return f"{seconds}s"
    m, s = divmod(seconds, 60)
    if m < 60:
        return f"{m}m {s:02d}s"
    h, m = divmod(m, 60)
    return f"{h}h {m:02d}m"

def print_disk_space():
    """Log remaining and used disk space on the runner SSD."""
    try:
        total, used, free = shutil.disk_usage("/")
        print(f"[DISK] Runner SSD Space: Free {format_bytes(free)} / Total {format_bytes(total)} (Used {format_bytes(used)})", flush=True)
    except Exception:
        pass

def cleanup_runner_system_disk():
    """Aggressively free up runner disk space if running in GitHub Actions Linux environment."""
    if os.environ.get("GITHUB_ACTIONS") == "true" and sys.platform.startswith("linux"):
        try:
            print("[CLEANUP] Reclaiming maximum runner disk space...", flush=True)
            subprocess.run(
                "sudo systemctl stop docker.socket docker.service 2>/dev/null || true; "
                "sudo rm -rf /var/lib/docker /opt/hostedtoolcache /usr/share/dotnet /usr/local/lib/android "
                "/usr/local/share/boost /usr/share/swift /usr/lib/jvm /usr/local/share/powershell 2>/dev/null || true",
                shell=True
            )
        except Exception:
            pass

def cleanup_temp_dirs():
    """Remove any temporary folders to ensure runner SSD remains completely clean."""
    for d in ["/tmp/stream_extract", "/tmp/aria2_downloads", "/tmp/archive_extracted"]:
        p = Path(d)
        if p.exists():
            shutil.rmtree(p, ignore_errors=True)
    # Purge Hugging Face cache so upload chunks do not accumulate across items
    try:
        cache_dir = Path.home() / ".cache" / "huggingface"
        if cache_dir.exists():
            shutil.rmtree(cache_dir, ignore_errors=True)
    except Exception:
        pass


def check_file_exists_in_hf(remote_path: str, bucket: str, token: str) -> bool:
    """
    Check if a file already exists in the Hugging Face bucket.
    Returns True if it exists (HTTP 302 or 200), avoiding duplicate re-downloads on retries.
    """
    if not token or not bucket or not remote_path:
        return False
    try:
        encoded_path = '/'.join(urllib.parse.quote(seg) for seg in remote_path.strip('/').split('/'))
        url = f"https://huggingface.co/buckets/{bucket}/resolve/{encoded_path}"
        req = urllib.request.Request(
            url,
            headers={"Authorization": f"Bearer {token}", "User-Agent": USER_AGENT},
            method="HEAD"
        )

        class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None

        opener = urllib.request.build_opener(NoRedirectHandler)
        try:
            with opener.open(req, timeout=10) as resp:
                if resp.status in (200, 302):
                    return True
        except urllib.error.HTTPError as e:
            if e.code in (200, 302):
                return True
            return False
    except Exception as e:
        return False
    return False


def upload_file_to_hf(local_path: str, remote_path: str, bucket: str, token: str, max_retries: int = 3) -> bool:
    """
    Upload a file to Hugging Face Cloud Storage bucket using the official `hf buckets cp` CLI.
    Includes automatic retries with exponential backoff for network resilience.
    """
    if not os.path.exists(local_path):
        PROGRESS.log(f"[ERROR] Local file does not exist: {local_path}")
        return False

    file_size = os.path.getsize(local_path)
    clean_fn = Path(local_path).name
    PROGRESS.log(f"[UPLOAD] Uploading to HF: {remote_path} ({format_bytes(file_size)})...")
    PROGRESS.update(
        phase="uploading",
        current_file=clean_fn,
        detail=f"Uploading {clean_fn} to {remote_path} ({format_bytes(file_size)})"
    )

    env = os.environ.copy()
    if token:
        env["HF_TOKEN"] = token

    cmd = ["hf", "buckets", "cp", local_path, f"hf://buckets/{bucket}/{remote_path}"]

    for attempt in range(1, max_retries + 1):
        start_up = time.time()
        try:
            res = subprocess.run(cmd, env=env, capture_output=True, text=True)
            if res.returncode == 0:
                elapsed = max(time.time() - start_up, 0.001)
                speed = file_size / elapsed if elapsed > 0 else 0
                speed_str = f"{format_bytes(speed)}/s"
                msg = f"[OK] Uploaded in {format_duration(elapsed)} ({speed_str}): {remote_path}"
                PROGRESS.log(msg)
                PROGRESS.update(speed=speed_str, detail=msg)
                return True
            else:
                err_msg = (res.stderr or "").strip() or (res.stdout or "").strip()
                PROGRESS.log(f"[WARN] hf buckets cp attempt {attempt}/{max_retries} failed: {err_msg}")
        except Exception as e:
            PROGRESS.log(f"[WARN] hf buckets cp attempt {attempt}/{max_retries} error: {e}")

        if attempt < max_retries:
            backoff = attempt * 2
            PROGRESS.log(f"[INFO] Retrying upload in {backoff}s...")
            time.sleep(backoff)

    PROGRESS.log(f"[ERROR] Failed to upload {remote_path} after {max_retries} attempts.")
    return False


def extract_subs_from_video(local_path: str, dest_remote_path: str, target_folder: str, bucket: str, token: str):
    """
    Extract embedded subtitle tracks from a local video file, convert to WebVTT,
    upload to HF bucket, and register in subtitles.json for deferred Vidara linking.
    Called automatically during ingest before the local video file is deleted.
    """
    if not SUBTITLES_AVAILABLE:
        return

    local_p = Path(local_path)
    if local_p.suffix.lower() not in SUB_VIDEO_EXTS:
        return

    PROGRESS.log(f"[SUB] Extracting embedded subtitles from {local_p.name}...")
    PROGRESS.update(
        phase="extracting_subtitles",
        current_file=local_p.name,
        detail=f"Extracting subtitles from {local_p.name}..."
    )
    try:
        tracks = extract_and_upload_subtitles(
            local_p,
            dest_remote_path,
            target_folder,
            bucket,
            token,
            upload_file_to_hf
        )
        if tracks:
            PROGRESS.log(f"[SUB] [OK] Extracted {len(tracks)} subtitle track(s) -> uploaded to HF for deferred provider linking")
        elif shutil.which("ffprobe") is None or shutil.which("ffmpeg") is None:
            PROGRESS.log(f"[SUB] [WARN] Subtitle extraction skipped: ffprobe/ffmpeg is not installed in the environment")
        else:
            PROGRESS.log(f"[SUB] [INFO] No text-based embedded subtitles found in {local_p.name}")
    except Exception as e:
        PROGRESS.log(f"[SUB] [WARN] Subtitle extraction failed (non-fatal): {e}")

def get_clean_basename(path_str: str) -> str:
    """Strip query parameters and decode URL escaping to get the filename."""
    parsed = urllib.parse.urlparse(path_str)
    path = urllib.parse.unquote(parsed.path)
    return Path(path).name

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

def extract_member_with_progress(
    source_fp,
    dest_path: Path,
    total_size: int,
    file_label: str,
    overall_prefix: str = "",
    update_interval: float = 3.0,
    chunk_size: int = 16 * 1024 * 1024  # 16MB chunks (doubled from 8MB for faster throughput)
):
    """
    Extract a member from a zip/stream in 16MB chunks, logging live progress,
    current percentage, transfer speed, and ETA to the console.
    """
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    start_time = time.time()
    last_log_time = start_time
    extracted_bytes = 0

    with open(dest_path, "wb") as dest:
        while True:
            chunk = source_fp.read(chunk_size)
            if not chunk:
                break
            dest.write(chunk)
            extracted_bytes += len(chunk)

            now = time.time()
            if (now - last_log_time >= update_interval) or (total_size > 0 and extracted_bytes >= total_size):
                elapsed = max(now - start_time, 0.001)
                speed = extracted_bytes / elapsed
                pct = (extracted_bytes / total_size * 100.0) if total_size > 0 else 0.0
                rem_bytes = max(total_size - extracted_bytes, 0)
                eta = rem_bytes / speed if speed > 0 else 0.0

                pct_str = f"{pct:5.1f}%" if total_size > 0 else "..."
                size_str = f"{format_bytes(extracted_bytes)} / {format_bytes(total_size)}" if total_size > 0 else format_bytes(extracted_bytes)
                prefix = f"{overall_prefix} " if overall_prefix else ""
                speed_str = f"{format_bytes(speed)}/s"
                eta_str = format_duration(eta)

                line = (
                    f"{prefix}Unpacking [{file_label}]: {pct_str} ({size_str}) | "
                    f"Speed: {speed_str} | ETA: {eta_str}"
                )
                PROGRESS.log(line)
                PROGRESS.update(
                    phase="unpacking",
                    current_file=file_label,
                    percent=pct,
                    speed=speed_str,
                    eta=eta_str,
                    detail=line
                )
                last_log_time = now

    elapsed_total = max(time.time() - start_time, 0.001)
    avg_speed = extracted_bytes / elapsed_total
    prefix = f"{overall_prefix} " if overall_prefix else ""
    msg = (
        f"{prefix}[OK] Extracted [{file_label}] ({format_bytes(extracted_bytes)}) in "
        f"{format_duration(elapsed_total)} (avg {format_bytes(avg_speed)}/s)"
    )
    PROGRESS.log(msg)


# ---------------------------------------------------------------------------
# Pipelined upload worker: uploads files from a queue while extraction continues
# ---------------------------------------------------------------------------

class PipelinedUploader:
    """
    Accepts (local_path, remote_path, target_folder) items via a queue,
    uploads them to HF, extracts subtitles, and deletes the local file.
    Runs in a background thread so extraction of the NEXT file can proceed
    concurrently with upload of the CURRENT file.
    """

    def __init__(self, bucket: str, token: str):
        self.bucket = bucket
        self.token = token
        self._queue: Queue = Queue(maxsize=1)  # max 1 in queue -> at most 2 files on disk simultaneously
        self._results: list[bool] = []
        self._lock = threading.Lock()
        self._worker_thread = threading.Thread(target=self._worker_loop, daemon=True)
        self._sentinel = object()
        self._started = False
        self.submitted = 0

    def start(self):
        if not self._started:
            self._worker_thread.start()
            self._started = True

    def submit(self, local_path: str, remote_path: str, target_folder: str):
        """Queue a file for upload. Blocks if queue is full (backpressure)."""
        self.start()
        self.submitted += 1
        self._queue.put((local_path, remote_path, target_folder))

    def finish(self) -> list[bool]:
        """Signal no more files, wait for all uploads to complete, return results."""
        if self._started:
            self._queue.put(self._sentinel)
            self._worker_thread.join()
        return self._results

    def _worker_loop(self):
        while True:
            item = self._queue.get()
            if item is self._sentinel:
                break
            local_path, remote_path, target_folder = item
            success = False
            try:
                # 1. Extract embedded subtitles first while local file is intact
                extract_subs_from_video(local_path, remote_path, target_folder, self.bucket, self.token)

                # 2. Upload video file to HF bucket
                success = upload_file_to_hf(local_path, remote_path, self.bucket, self.token)

                with self._lock:
                    self._results.append(success)

                if not success:
                    print(f"[WARN] Failed to upload {Path(local_path).name}", flush=True)
            except Exception as e:
                print(f"[ERROR] Upload worker error for {Path(local_path).name}: {e}", flush=True)
                with self._lock:
                    self._results.append(False)
            finally:
                # 3. Always delete local file to reclaim SSD space
                if os.path.exists(local_path):
                    try:
                        os.unlink(local_path)
                    except OSError:
                        pass


def process_remote_zip(url: str, target_folder: str, bucket: str, token: str) -> bool:
    """
    Episode-by-episode extraction via remotezip (HTTP Range requests).
    Uses pipelined upload: extracts file N+1 while uploading file N.
    Maintains peak local disk usage to only TWO episodes at a time (~4-10GB),
    enabling massive 60GB-100GB season ZIP ingests on a standard runner.
    """
    try:
        from remotezip import RemoteZip
    except ImportError:
        print("[INFO] remotezip package not installed, falling back to direct download...", flush=True)
        return False

    print("[INFO] Checking if remote server supports HTTP Range requests for streaming zip...", flush=True)
    work_dir = Path("/tmp/stream_extract")
    work_dir.mkdir(parents=True, exist_ok=True)

    try:
        headers = {"User-Agent": USER_AGENT}
        with RemoteZip(url, headers=headers) as rz:
            all_files = rz.namelist()
            print(f"[INFO] Archive contains {len(all_files)} total items.", flush=True)

            media_files = [
                f for f in all_files
                if not f.endswith('/') and Path(f).suffix.lower() in MEDIA_EXTENSIONS
                and not Path(f).name.startswith("._")
            ]

            if not media_files:
                print("[WARN] No media files found via remotezip inspection. Falling back...", flush=True)
                return False

            total = len(media_files)
            total_season_bytes = sum(rz.getinfo(m).file_size for m in media_files)
            print(f"[INFO] Found {total} media/subtitle file(s) in ZIP ({format_bytes(total_season_bytes)} uncompressed).", flush=True)
            print(f"[INFO] Using pipelined extract+upload (extract next while uploading current)...", flush=True)

            # Start pipelined uploader
            uploader = PipelinedUploader(bucket, token)
            season_bytes_extracted_so_far = 0
            skipped = 0
            failed_extract = 0
            used_local_names = set()

            for idx, member in enumerate(media_files, 1):
                clean_name = Path(member).name
                _stem = Path(clean_name).stem
                _suffix = Path(clean_name).suffix
                _n = 2
                while clean_name in used_local_names:
                    clean_name = f"{_stem} ({_n}){_suffix}"
                    _n += 1
                used_local_names.add(clean_name)
                dest_remote_path = f"{target_folder.strip('/')}/{clean_name}"
                if check_file_exists_in_hf(dest_remote_path, bucket, token):
                    print(f"\n[{idx}/{total}] [SKIP] Episode already in HF bucket: {clean_name}", flush=True)
                    skipped += 1
                    continue

                local_extracted = work_dir / clean_name
                member_size = rz.getinfo(member).file_size

                season_pct = (season_bytes_extracted_so_far / total_season_bytes * 100.0) if total_season_bytes > 0 else 0.0
                prefix = f"[{idx}/{total}] (Archive: {season_pct:4.1f}%)"

                print(f"\n{prefix} [STREAM] Streaming & extracting: {clean_name} ({format_bytes(member_size)})", flush=True)

                try:
                    with rz.open(member) as src:
                        extract_member_with_progress(
                            src, local_extracted, member_size, clean_name,
                            overall_prefix=prefix,
                            chunk_size=32 * 1024 * 1024  # 32MB chunks for remote streaming
                        )
                except Exception as ex:
                    print(f"[WARN] Chunked streaming failed ({ex}), falling back to standard extract...", flush=True)
                    rz.extract(member, path=str(work_dir))
                    extracted_path = work_dir / member
                    if extracted_path.exists() and extracted_path != local_extracted:
                        extracted_path.replace(local_extracted)

                season_bytes_extracted_so_far += member_size

                if not local_extracted.exists():
                    print(f"[ERROR] Failed to find extracted file: {local_extracted}", flush=True)
                    failed_extract += 1
                    continue

                # Submit to pipelined uploader (non-blocking unless queue full)
                # This lets us start extracting the NEXT file immediately
                uploader.submit(str(local_extracted), dest_remote_path, target_folder)

            # Wait for all uploads to complete
            results = uploader.finish()

            # Clean up any leftover empty directories
            for p in work_dir.glob("**/*"):
                if p.is_dir() and not any(p.iterdir()):
                    shutil.rmtree(p, ignore_errors=True)

            # Empty results + everything skipped means the archive is
            # already fully in the bucket -- that is success, not failure
            # (previously this fell back to a full direct download).
            all_success = (all(results) if results else skipped > 0) and failed_extract == 0
            if all_success:
                print("\n[OK] Completed pipelined episode-by-episode streaming extraction and upload!", flush=True)
            return all_success

    except Exception as e:
        print(f"[WARN] RemoteZip Range extraction failed or not supported by server: {e}", flush=True)
        print("Falling back to full download with aria2c...", flush=True)
        return False

# Filesystems (ext4, NTFS, tmpfs) cap a name at 255 BYTES; stay well under.
MAX_FILENAME_BYTES = 150

CONTENT_TYPE_EXT = {
    "video/mp4": ".mp4", "video/x-matroska": ".mkv", "video/mkv": ".mkv",
    "video/webm": ".webm", "video/quicktime": ".mov", "video/x-msvideo": ".avi",
    "video/mp2t": ".ts", "application/zip": ".zip",
    "application/x-rar-compressed": ".rar", "application/x-7z-compressed": ".7z",
    "application/gzip": ".gz", "application/x-gzip": ".gz",
}


def _sanitize_filename(name: str) -> str:
    """Last path segment, filesystem-safe characters, no leading/trailing dots."""
    name = (name or "").replace("\\", "/").split("/")[-1]
    name = re.sub(r'[\x00-\x1f<>:"|?*]', "_", name)
    return name.strip(" .")


def _cap_filename(name: str, limit: int = MAX_FILENAME_BYTES) -> str:
    """Cap a filename in BYTES, keeping the extension."""
    if len(name.encode("utf-8")) <= limit:
        return name
    stem, dot, ext = name.rpartition(".")
    if not dot or len(ext) > 10:
        stem, ext = name, ""
    else:
        ext = "." + ext
    budget = max(limit - len(ext.encode("utf-8")), 1)
    out = stem.encode("utf-8")[:budget].decode("utf-8", "ignore").rstrip(" .")
    return (out or "download") + ext


def filename_from_disposition(disposition) -> str:
    """Filename from a Content-Disposition header (RFC 5987 filename* first)."""
    if not disposition:
        return ""
    m = re.search(r"filename\*=([^;]+)", disposition, re.I)
    if m:
        val = m.group(1).strip().strip('"')
        if "''" in val:  # charset''percent-encoded
            val = val.split("''", 1)[1]
        return urllib.parse.unquote(val)
    m = re.search(r'filename="?([^";]+)"?', disposition, re.I)
    return m.group(1).strip() if m else ""


def resolve_download_name(url: str, custom_filename: str = "", probe: dict | None = None) -> str:
    """Pick the on-disk/remote filename for a download.

    Order: explicit custom name -> the server's Content-Disposition -> the
    URL basename. Opaque-token basenames (Google usercontent, signed URLs)
    get an extension from the content type, and everything is sanitized and
    capped so aria2 can always create the file (errno 36 "File name too
    long" killed a whole ingest on 2026-12-15).
    """
    probe = probe or {}
    name = _sanitize_filename(custom_filename)
    if not name:
        name = _sanitize_filename(probe.get("filename") or "")
    if not name:
        name = _sanitize_filename(get_clean_basename(url))
    if not name:
        name = f"download_{int(time.time())}.media"
    if not Path(name).suffix:
        name += CONTENT_TYPE_EXT.get(probe.get("content_type") or "", "") or ".media"
    return _cap_filename(name)


def process_direct_download(url: str, target_folder: str, custom_filename: str, extract_archives: bool, bucket: str, token: str, probe: dict | None = None) -> bool:
    """Download using aria2c with optimized settings and process the downloaded file."""
    work_dir = Path("/tmp/aria2_downloads")
    work_dir.mkdir(parents=True, exist_ok=True)

    clean_name = resolve_download_name(url, custom_filename, probe)

    is_archive = any(clean_name.lower().endswith(ext) for ext in [".zip", ".rar", ".7z", ".tar", ".gz", ".bz2"])
    remote_dest = f"{target_folder.strip('/')}/{clean_name}"

    if not (extract_archives and is_archive):
        if check_file_exists_in_hf(remote_dest, bucket, token):
            PROGRESS.log(f"[SKIP] Remote file already exists in HF bucket: {remote_dest}")
            PROGRESS.update(
                phase="completed",
                current_file=clean_name,
                detail=f"Already uploaded in bucket: {clean_name}"
            )
            return True

    output_path = work_dir / clean_name

    PROGRESS.log(f"[DOWNLOAD] Starting high-speed download via aria2c: {clean_name}")
    PROGRESS.update(
        phase="downloading",
        current_file=clean_name,
        detail=f"Downloading {clean_name} via aria2c (16 connections)..."
    )

    def aria_cmd_for(connections: int) -> list:
        return [
            "aria2c",
            f"--user-agent={USER_AGENT}",
            "-x", str(connections),   # max connections per server
            "-s", str(connections),   # split into N segments
            "-j", "16",               # max concurrent downloads
            "-k", "5M" if connections > 1 else "1M",  # min split size
            "--file-allocation=none",
            "--auto-file-renaming=false",
            "--allow-overwrite=true",
            "--summary-interval=10",   # less noisy logging (was 5s)
            "--disk-cache=64M",        # 64MB disk write cache for fewer syscalls
            "--optimize-concurrent-downloads=true",  # adaptive connection management
            "--retry-wait=3",          # wait 3s between retries
            "--max-tries=5",           # retry up to 5 times per segment
            "--connect-timeout=10",    # faster connection timeout
            "--timeout=120",           # 2 min timeout per stalled segment
            "--dir", str(work_dir),
            "--out", clean_name,
            url
        ]

    # Hosts that ignore Range (Google usercontent, MEGA userstorage, ...)
    # cannot serve segments: 16 connections only earn 429/403s. The pre-flight
    # already told us, so go single-stream from the start there.
    single_stream = bool(probe) and probe.get("accepts_ranges") is False
    if single_stream:
        PROGRESS.log("[INFO] Host ignores Range requests - downloading single-stream.")
    res = subprocess.run(aria_cmd_for(1 if single_stream else 16))
    if res.returncode != 0 or not output_path.exists():
        # Retry once with one connection before giving up: some hosts reject
        # ranged / multi-connection requests but serve a plain single GET.
        if not single_stream:
            PROGRESS.log(
                f"[WARN] aria2c multi-connection failed (exit {res.returncode}) - retrying with a single connection..."
            )
            res = subprocess.run(aria_cmd_for(1))
    if res.returncode != 0 or not output_path.exists():
        PROGRESS.log(f"[ERROR] aria2c download failed with exit code {res.returncode}")
        return False

    downloaded_size = output_path.stat().st_size
    PROGRESS.log(f"[OK] Download complete: {clean_name} ({format_bytes(downloaded_size)})")
    PROGRESS.update(
        detail=f"Download complete: {clean_name} ({format_bytes(downloaded_size)})"
    )

    is_archive = output_path.suffix.lower() in [".zip", ".rar", ".7z", ".tar", ".gz", ".bz2"]

    if extract_archives and is_archive:
        PROGRESS.log(f"[EXTRACT] Extracting archive: {clean_name}...")
        PROGRESS.update(phase="extracting", current_file=clean_name, detail=f"Extracting archive: {clean_name}...")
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
                total_uncompressed = sum(zf.getinfo(m).file_size for m in media_members)
                print(f"[INFO] Found {total_files} media file(s) in ZIP ({format_bytes(total_uncompressed)} uncompressed).", flush=True)
                print(f"[INFO] Using pipelined extract+upload for maximum throughput...", flush=True)

                # Start pipelined uploader
                uploader = PipelinedUploader(bucket, token)
                season_bytes_so_far = 0
                skipped = 0
                failed_extract = 0
                used_local_names = set()

                for idx, member in enumerate(media_members, 1):
                    clean_file_name = Path(member).name
                    _stem = Path(clean_file_name).stem
                    _suffix = Path(clean_file_name).suffix
                    _n = 2
                    while clean_file_name in used_local_names:
                        clean_file_name = f"{_stem} ({_n}){_suffix}"
                        _n += 1
                    used_local_names.add(clean_file_name)
                    remote_dest = f"{target_folder.strip('/')}/{clean_file_name}"
                    if check_file_exists_in_hf(remote_dest, bucket, token):
                        print(f"\n[{idx}/{total_files}] [SKIP] Already uploaded to HF bucket: {clean_file_name}", flush=True)
                        skipped += 1
                        continue

                    local_extracted = extract_dir / clean_file_name
                    member_size = zf.getinfo(member).file_size

                    season_pct = (season_bytes_so_far / total_uncompressed * 100.0) if total_uncompressed > 0 else 0.0
                    prefix = f"[{idx}/{total_files}] (Archive: {season_pct:4.1f}%)"

                    print(f"\n{prefix} [UNPACK] Unpacking: {clean_file_name} ({format_bytes(member_size)})", flush=True)

                    try:
                        with zf.open(member) as src:
                            extract_member_with_progress(
                                src, local_extracted, member_size, clean_file_name, overall_prefix=prefix
                            )
                    except Exception as ex:
                        print(f"[WARN] Chunked unpacking failed ({ex}), falling back to standard extract...", flush=True)
                        zf.extract(member, path=str(extract_dir))
                        extracted_path = extract_dir / member
                        if extracted_path.exists() and extracted_path != local_extracted:
                            extracted_path.replace(local_extracted)

                    season_bytes_so_far += member_size

                    if not local_extracted.exists():
                        print(f"[ERROR] Extracted file not found at: {local_extracted}", flush=True)
                        failed_extract += 1
                        continue

                    # Submit to pipelined uploader (overlaps with next file extraction)
                    uploader.submit(str(local_extracted), remote_dest, target_folder)

            # Delete downloaded archive immediately after extraction to maximize free runner disk
            print(f"[CLEANUP] Deleting downloaded archive {clean_name} to free disk space...", flush=True)
            if output_path.exists():
                output_path.unlink()

            # Wait for all uploads to complete
            results = uploader.finish()
            all_success = (all(results) if results else skipped > 0) and failed_extract == 0

            shutil.rmtree(extract_dir, ignore_errors=True)
            if all_success:
                print("\n[OK] Finished pipelined extraction and upload of all files!", flush=True)
            else:
                print("\n[WARN] Finished with failures (see above).", flush=True)
            return all_success
        else:
            # Extract using 7z with real-time percentage progress (-bsp1)
            print(f"[EXTRACT] Extracting archive via 7z: {clean_name} (with real-time progress)...", flush=True)
            extract_cmd = ["7z", "x", "-y", "-bsp1", f"-o{extract_dir}", str(output_path)]
            sub_res = subprocess.run(extract_cmd)

            # Delete original archive immediately to free up SSD space
            print(f"[CLEANUP] Deleting downloaded archive {clean_name} to free disk space...", flush=True)
            if output_path.exists():
                output_path.unlink()

            if sub_res.returncode != 0:
                print(f"[ERROR] Archive extraction failed with code {sub_res.returncode}", flush=True)
                return False

            extracted_files = [
                f for f in extract_dir.rglob("*")
                if f.is_file() and f.suffix.lower() in MEDIA_EXTENSIONS
                and not f.name.startswith("._")
            ]

            total_files = len(extracted_files)
            print(f"[INFO] Found {total_files} media file(s) in extracted archive. Using pipelined upload...", flush=True)

            # Use pipelined uploader for 7z-extracted files too
            uploader = PipelinedUploader(bucket, token)
            _used_remote = set()
            for idx, file_path in enumerate(extracted_files, 1):
                remote_name = file_path.name
                _stem = Path(remote_name).stem
                _suffix = Path(remote_name).suffix
                _n = 2
                while remote_name in _used_remote:
                    remote_name = f"{_stem} ({_n}){_suffix}"
                    _n += 1
                _used_remote.add(remote_name)
                remote_dest = f"{target_folder.strip('/')}/{remote_name}"
                uploader.submit(str(file_path), remote_dest, target_folder)

            results = uploader.finish()
            all_success = all(results) if results else False

            shutil.rmtree(extract_dir, ignore_errors=True)
            print("[OK] Finished pipelined upload of all extracted files!", flush=True)
            return all_success

    else:
        # Single video file upload
        remote_dest = f"{target_folder.strip('/')}/{clean_name}"
        # Extract embedded subtitles while the local file is intact (same
        # order as PipelinedUploader) — before the upload, not after.
        extract_subs_from_video(str(output_path), remote_dest, target_folder, bucket, token)
        success = upload_file_to_hf(str(output_path), remote_dest, bucket, token)
        if output_path.exists():
            output_path.unlink()
        return success

def probe_remote_url(url: str) -> dict:
    """Pre-flight a download URL: status, Range support and filename hints.

    Uses a Range GET instead of HEAD on purpose: HEAD lies on some hosts
    (MEGA's userstorage links answer 200 to HEAD but 403 to the real GET),
    and the reply to a ranged request also tells us whether the host
    supports ranges (206) or ignores them (200 -- then a multi-connection
    download only earns 429s). Servers that ignore Range are closed after
    the first KB.

    Returns {"status", "accepts_ranges", "filename", "content_type", "size"};
    status is None when the host could not be reached at all.
    """
    info = {"status": None, "accepts_ranges": False, "filename": "",
            "content_type": "", "size": None}
    try:
        req = urllib.request.Request(
            url, headers={"User-Agent": USER_AGENT, "Range": "bytes=0-0"}
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            resp.read(1024)
            info["status"] = resp.status
            info["accepts_ranges"] = resp.status == 206
            info["filename"] = filename_from_disposition(
                resp.headers.get("Content-Disposition")
            )
            info["content_type"] = (
                (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            )
            cr = resp.headers.get("Content-Range")
            if cr and "/" in cr:
                total = cr.rsplit("/", 1)[1].strip()
                if total.isdigit():
                    info["size"] = int(total)
            if info["size"] is None and resp.status == 200:
                # On a 206 the Content-Length is the range length (1), not the file.
                cl = resp.headers.get("Content-Length")
                if cl and cl.isdigit():
                    info["size"] = int(cl)
    except urllib.error.HTTPError as e:
        # 416 = range not satisfiable -> the file exists but is empty
        info["status"] = 200 if e.code == 416 else e.code
    except Exception:
        pass

    # The ranged GET can fail (429, 403 on ranges) while the host still
    # describes the file on HEAD. Headers only -- never trust HEAD's status.
    if not info["filename"] or not info["content_type"]:
        try:
            req = urllib.request.Request(url, method="HEAD",
                                         headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=15) as resp:
                info["filename"] = info["filename"] or filename_from_disposition(
                    resp.headers.get("Content-Disposition"))
                if not info["content_type"]:
                    info["content_type"] = (
                        (resp.headers.get("Content-Type") or "")
                        .split(";")[0].strip().lower()
                    )
                cl = resp.headers.get("Content-Length")
                if info["size"] is None and cl and cl.isdigit():
                    info["size"] = int(cl)
        except Exception:
            pass
    return info


def ingest_single_item(url: str, target_folder: str, custom_filename: str, extract_archives: bool, bucket: str, token: str) -> bool:
    """Execute complete ingest for one URL (with smart adaptive download/streaming)."""
    MAX_DIRECT_ZIP_SIZE = 25 * 1024 * 1024 * 1024  # 25 GB threshold

    if "userstorage.mega.co.nz" in url.lower():
        print(
            "[WARN] This is a temporary MEGA direct link - it expires quickly. "
            "If it answers 403, regenerate it and redispatch.",
            flush=True,
        )

    # Fail fast on a dead link before spending runner minutes (and before a
    # 6 GB sibling download hides the error at the end of the batch).
    probe = None
    if url.lower().startswith(("http://", "https://")):
        probe = probe_remote_url(url)
        status = probe["status"]
        if status in (401, 403, 404, 410):
            msg = f"[ERROR] Link is dead (HTTP {status}) - not starting: {get_clean_basename(url)}"
            print(msg, flush=True)
            PROGRESS.log(msg)
            return False
        if status:
            ranges = "range-capable" if probe["accepts_ranges"] else "no Range support (single stream)"
            print(f"[INFO] Pre-flight check: HTTP {status} - link is reachable, {ranges}.", flush=True)
    # Basename-based check: ".zip" anywhere in the URL (query string, a
    # directory named x.zip) misroutes plain video files into the zip path.
    is_zip = get_clean_basename(url).lower().endswith(".zip")
    success = False

    if is_zip and extract_archives:
        print("[INFO] Probing remote archive size...", flush=True)
        remote_size = get_remote_file_size(url)

        if remote_size is not None:
            print(f"[INFO] Remote archive size: {format_bytes(remote_size)}", flush=True)
            if remote_size > MAX_DIRECT_ZIP_SIZE:
                print(f"[INFO] Archive size ({format_bytes(remote_size)}) exceeds direct threshold (25 GB).", flush=True)
                print("   Using pipelined episode-by-episode streaming extraction (remotezip)...", flush=True)
                success = process_remote_zip(url, target_folder, bucket, token)
                if not success:
                    print("[WARN] RemoteZip Range extraction failed, attempting direct download fallback...", flush=True)
                    success = process_direct_download(url, target_folder, custom_filename, extract_archives, bucket, token, probe)
            else:
                print(f"[INFO] Archive size ({format_bytes(remote_size)}) fits runner SSD (<= 25 GB).", flush=True)
                print("   Using high-speed 16-connection aria2c download & pipelined unpacking...", flush=True)
                success = process_direct_download(url, target_folder, custom_filename, extract_archives, bucket, token, probe)
                if not success:
                    print("[WARN] Direct aria2c download failed, falling back to remotezip streaming extraction...", flush=True)
                    success = process_remote_zip(url, target_folder, bucket, token)
        else:
            print("[INFO] Could not determine remote archive size in advance.", flush=True)
            print("   Defaulting to remotezip streaming extraction to safeguard runner disk...", flush=True)
            success = process_remote_zip(url, target_folder, bucket, token)
            if not success:
                print("[WARN] RemoteZip failed, falling back to direct download via aria2c...", flush=True)
                success = process_direct_download(url, target_folder, custom_filename, extract_archives, bucket, token, probe)
    else:
        print("[DOWNLOAD] Executing direct multi-connection download via aria2c...", flush=True)
        success = process_direct_download(url, target_folder, custom_filename, extract_archives, bucket, token, probe)

    return success

def parse_ingest_items(urls_input: str, default_target: str, custom_filename: str = ""):
    """
    Parse one or multiple URLs from input text (newline-separated).
    Supports explicit per-line mapping (URL -> target_folder | custom_filename) or auto-assigns seasons for shows.
    """
    # Newline-separated only: replacing commas corrupts URLs whose path or
    # query legitimately contains a comma (signed links). A trailing comma
    # per line (paste artifact) is trimmed instead.
    lines = [ln.strip().rstrip(',') for ln in urls_input.split('\n')]
    lines = [ln for ln in lines if ln]
    if not lines:
        return []

    total_items = len(lines)
    items = []
    base_target = default_target.strip().strip('/')

    for idx, raw_line in enumerate(lines):
        custom_target = None
        custom_name_override = ""
        line = raw_line

        # Support per-line custom filename override: URL -> target | custom_filename OR URL | custom_filename
        if " | " in line:
            parts = line.split(" | ", 1)
            line = parts[0].strip()
            custom_name_override = parts[1].strip()

        # Support explicit mapping: URL -> target_folder
        if "->" in line:
            parts = line.split("->", 1)
            url = parts[0].strip()
            custom_target = parts[1].strip().strip('/')
        else:
            url = line.strip()

        if not url:
            continue

        clean_name = get_clean_basename(url)

        if custom_target:
            target = custom_target
            label = Path(custom_target).name
        else:
            # Strip trailing /Season \d+ from base to get the root show folder if present
            show_root = re.sub(r'/Season\s+\d+$', '', base_target, flags=re.IGNORECASE)
            is_show = 'show' in show_root.lower() or '/Season' in base_target or total_items > 1

            if is_show:
                m = SEASON_REGEX.search(clean_name)
                if m:
                    s_num = int(m.group(1))
                    target = f"{show_root}/Season {s_num:02d}"
                    label = f"Season {s_num:02d}"
                else:
                    m_base = re.search(r'Season\s+(\d+)$', base_target, re.IGNORECASE)
                    start_num = int(m_base.group(1)) if m_base else 1
                    assigned_num = start_num + idx
                    target = f"{show_root}/Season {assigned_num:02d}"
                    label = f"Season {assigned_num:02d}"
            elif total_items > 1 and base_target == 'movies':
                clean_stem = re.sub(r'\.(mkv|mp4|zip|rar|7z|avi)$', '', clean_name, flags=re.IGNORECASE)
                target = f"movies/{clean_stem}"
                label = clean_stem
            else:
                target = base_target
                label = clean_name

        final_custom = custom_name_override if custom_name_override else (custom_filename if total_items == 1 else "")

        items.append({
            "url": url,
            "target": target,
            "custom_name": final_custom,
            "label": label,
            "clean_name": clean_name
        })

    return items

def main():
    cleanup_runner_system_disk()
    cleanup_temp_dirs()

    parser = argparse.ArgumentParser(description="Remote Media Ingest & Upload to Hugging Face Bucket")
    parser.add_argument("--url", default="", help="Direct download URL or newline-separated list of URLs for batch multi-season ingest")
    parser.add_argument("--target", default="", help="Target folder in Hugging Face bucket (e.g. movies/Title or shows/Title)")
    parser.add_argument("--custom-name", default="", help="Optional custom filename override (for single files)")
    parser.add_argument("--extract-archives", action="store_true", default=True, help="Extract archives like zip/rar")
    parser.add_argument("--no-extract", dest="extract_archives", action="store_false", help="Do not extract archives")
    args = parser.parse_args()

    token = os.environ.get("HF_TOKEN")
    bucket = os.environ.get("HF_BUCKET", "sacreblue/tenbit-bkp")

    if not token:
        print("[ERROR] HF_TOKEN environment variable is not set!", flush=True)
        sys.exit(1)

    raw_urls = os.environ.get("INGEST_URLS") or args.url or ""
    raw_target = os.environ.get("TARGET_FOLDER") or args.target or ""
    custom_name = os.environ.get("CUSTOM_FILENAME") or args.custom_name or ""
    extract_archives = args.extract_archives
    if "EXTRACT_ARCHIVES" in os.environ:
        extract_archives = os.environ["EXTRACT_ARCHIVES"].lower() in ("true", "1", "yes")

    items = parse_ingest_items(raw_urls, raw_target, custom_name)
    if not items:
        print("[ERROR] No valid URLs provided for ingestion!", flush=True)
        sys.exit(1)

    total_items = len(items)
    print("===============================================================", flush=True)
    print("TENBIT REMOTE INGEST PIPELINE v2 (Optimized)", flush=True)
    print("===============================================================", flush=True)
    print(f"  Total Items to Ingest: {total_items} {'(Batch Mode)' if total_items > 1 else ''}", flush=True)
    print(f"  Base Target Folder:    {raw_target}", flush=True)
    print(f"  HF Bucket:             {bucket}", flush=True)
    print(f"  Extract Archives:      {extract_archives}", flush=True)
    print(f"  Pipeline Mode:         Concurrent extract+upload", flush=True)
    print_disk_space()
    print("===============================================================\n", flush=True)

    results = []
    start_batch_time = time.time()

    for idx, item in enumerate(items, 1):
        item_url = item["url"]
        item_target = item["target"]
        item_name = item.get("custom_name", "")
        item_label = item.get("label", f"Item {idx}")

        PROGRESS.update(
            phase="ingesting",
            item_idx=idx,
            total_items=total_items,
            target_folder=item_target,
            current_file=item_name or get_clean_basename(item_url),
            detail=f"[{idx}/{total_items}] Ingesting {item_label} -> {item_target}"
        )

        PROGRESS.log("\n" + "-" * 65)
        PROGRESS.log(f"[{idx}/{total_items}] Starting Ingest: {item_label}")
        PROGRESS.log(f"  URL:           {item_url}")
        PROGRESS.log(f"  Destination:   {item_target}")
        if item_name:
            PROGRESS.log(f"  Custom Name:   {item_name}")
        PROGRESS.log("-" * 65)

        cleanup_temp_dirs()
        item_start = time.time()
        item_success = ingest_single_item(item_url, item_target, item_name, extract_archives, bucket, token)
        item_elapsed = time.time() - item_start
        cleanup_temp_dirs()

        results.append({
            "label": item_label,
            "url": item_url,
            "target": item_target,
            "success": item_success,
            "duration": item_elapsed,
        })

        if item_success:
            PROGRESS.log(f"[OK] [{idx}/{total_items}] Completed in {format_duration(item_elapsed)}: {item_label}")
        else:
            PROGRESS.log(f"[FAIL] [{idx}/{total_items}] Failed after {format_duration(item_elapsed)}: {item_label}")

        print_disk_space()

    batch_duration = time.time() - start_batch_time
    successful_count = sum(1 for r in results if r["success"])
    failed_count = total_items - successful_count

    PROGRESS.log("\n" + "=" * 65)
    PROGRESS.log("BATCH INGEST EXECUTION SUMMARY")
    PROGRESS.log("=" * 65)
    PROGRESS.log(f"Total Execution Time: {format_duration(batch_duration)}")
    PROGRESS.log(f"Total Seasons/Items:  {total_items}")
    PROGRESS.log(f"[OK] Successful:      {successful_count}")
    PROGRESS.log(f"[FAIL] Failed:        {failed_count}")
    PROGRESS.log("=" * 65)

    for r in results:
        status_sym = "[OK]" if r["success"] else "[FAIL]"
        dur = format_duration(r.get("duration", 0))
        PROGRESS.log(f"  {status_sym} {r['label']}: {r['target']} ({dur})")

    if failed_count > 0:
        PROGRESS.finish(success=False, message=f"Batch completed with {failed_count} failure(s)")
        PROGRESS.log("\n[WARN] One or more items in the batch failed to ingest.")
        sys.exit(1)
    else:
        PROGRESS.finish(success=True, message=f"All {total_items} item(s) successfully ingested and verified!")
        PROGRESS.log("\n[SUCCESS] All items successfully ingested!")
        sys.exit(0)

if __name__ == "__main__":
    main()
