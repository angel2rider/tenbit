#!/usr/bin/env python3
"""
Web streams: content.st's processed MP4 -> the Hugging Face bucket.

Every content.st import is transcoded by content.st into an HLS rendition (the
same file the ad-gated player streams). This pipeline downloads that rendition
with ffmpeg (it needs a `Referer: https://content.st/` header, which a browser
can't send) and stores a clean, faststart MP4 in the bucket under
`web/<stream>.mp4`. The site then plays it directly from HF — no content.st
player, no 4-click ad gate, no pop-unders.

The stream address isn't in the player page (`pcfg.src: null`): it is handed
out by `POST /x/k/<file_code>` after the ad-block check. That check is not
tamper-proof (its own docs say so), so this script sends a clean result
(`{"bc": ""}`) and receives the direct m3u8. One request per file, once.

Run it on a GitHub Actions runner (`.github/workflows/web-streams.yml`), never on
the Mac or the VPS: a 1080p rendition is ~2-3 GB per movie (~200 GB for the
catalog), which needs the runner's disk and bandwidth. State lives in
`webstreams.json` (stream -> HF path + size + metadata), so the workflow resumes
where it stopped.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib import error, request

CONTENTST_API = "https://content.st/api"
CONTENTST_ORIGIN = "https://content.st"
CONTENTST_API_KEY = os.environ.get("CONTENTST_API_KEY") or os.environ.get("CONTENT_ST_API_KEY") or ""
HF_BUCKET = os.environ.get("HF_BUCKET", "sacreblue/tenbit-bkp")
HF_TOKEN = os.environ.get("HF_TOKEN", "")
STATE_FILE = Path(os.environ.get("WEBSTREAMS_STATE_FILE", "webstreams.json"))
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0 Safari/537.36"
)
MIN_FREE_BYTES = 4 * 1024 * 1024 * 1024  # one ~3 GB rendition + headroom


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def log(message: str) -> None:
    print(message, flush=True)


def load_json(path: Path) -> dict:
    try:
        with path.open(encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        return {}
    except json.JSONDecodeError as exc:
        raise SystemExit(f"{path} is not valid JSON: {exc}") from exc


def save_json(path: Path, data: dict) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=1)
        fh.write("\n")
    tmp.replace(path)


def http_json(url: str, *, method: str = "GET", payload: dict | None = None, attempts: int = 3) -> dict:
    body = None
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
        "Origin": CONTENTST_ORIGIN,
        "Referer": CONTENTST_ORIGIN + "/",
    }
    if payload is not None:
        body = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    last: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            req = request.Request(url, data=body, headers=headers, method=method)
            with request.urlopen(req, timeout=45) as resp:
                return json.load(resp)
        except error.HTTPError as exc:
            last = exc
            if exc.code in (403, 429) and attempt < attempts:
                # content.st answers 403 to an over-large batch or a burst; it
                # clears in a few minutes. One file per call avoids both.
                time.sleep(10 * attempt)
                continue
            raise
        except Exception as exc:  # network hiccup — retry
            last = exc
            if attempt < attempts:
                time.sleep(5 * attempt)
                continue
            raise
    raise SystemExit(f"request failed: {last}")


def stream_source(file_code: str) -> str:
    """`POST /x/k/<code>` -> the direct m3u8 (no ad gate, no plan proof)."""
    data = http_json(
        f"{CONTENTST_ORIGIN}/x/k/{file_code}",
        method="POST",
        payload={"bc": ""},
    )
    if not data.get("ok") or not data.get("src"):
        raise RuntimeError(f"content.st did not hand out a stream: {data}")
    return data["src"]


def ffmpeg_download(src: str, dest: Path) -> None:
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-user_agent",
        USER_AGENT,
        # The HLS segments answer 403 without the content.st referer.
        "-headers",
        "Referer: https://content.st/\r\n",
        "-protocol_whitelist",
        "file,http,https,tcp,tls,crypto",
        "-i",
        src,
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        str(dest),
    ]
    log(f"  ffmpeg -> {dest.name}")
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-3:]
        raise RuntimeError("ffmpeg failed: " + " | ".join(tail))


def probe(path: Path) -> dict:
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        return {}
    try:
        data = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError:
        return {}
    video = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), {})
    fmt = data.get("format", {})
    return {
        "size": int(fmt.get("size") or path.stat().st_size),
        "duration": round(float(fmt.get("duration") or 0), 3),
        "bitrate": int(fmt.get("bit_rate") or 0),
        "width": int(video.get("width") or 0),
        "height": int(video.get("height") or 0),
        "codec": video.get("codec_name") or "",
    }


def upload(path: Path, remote_path: str) -> None:
    dest = f"hf://buckets/{HF_BUCKET}/{remote_path}"
    log(f"  hf buckets cp -> {dest}")
    env = dict(os.environ)
    if HF_TOKEN:
        env["HF_TOKEN"] = HF_TOKEN
    proc = subprocess.run(
        ["hf", "buckets", "cp", str(path), dest],
        capture_output=True,
        text=True,
        timeout=1800,
        env=env,
    )
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-3:]
        raise RuntimeError("hf buckets cp failed: " + " | ".join(tail))


def push_kv(state: dict) -> None:
    """Publish the map to KV (`webstreams`) for the legacy Worker."""
    token = os.environ.get("CF_API_TOKEN", "")
    account = os.environ.get("CF_ACCOUNT_ID", "")
    namespace = os.environ.get("CF_KV_NAMESPACE_ID", "")
    if not (token and account and namespace):
        log("  (KV push skipped: CF_API_TOKEN / CF_ACCOUNT_ID / CF_KV_NAMESPACE_ID unset)")
        return
    url = (
        "https://api.cloudflare.com/client/v4/accounts/"
        f"{account}/storage/kv/namespaces/{namespace}/values/webstreams"
    )
    body = json.dumps(state).encode()
    req = request.Request(url, data=body, method="PUT")
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Content-Type", "application/json")
    try:
        with request.urlopen(req, timeout=60) as resp:
            resp.read()
        log("  KV `webstreams` updated")
    except Exception as exc:  # the Worker is the legacy fallback; never fatal
        log(f"  ~ KV push failed: {exc}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--limit", type=int, default=0, help="how many movies to convert (0 = all)")
    parser.add_argument("--only", default="", help="only streams/titles containing this text")
    parser.add_argument("--force", action="store_true", help="redo entries already marked ready")
    parser.add_argument("--dry-run", action="store_true", help="resolve the stream, download nothing")
    parser.add_argument("--keep-temp", action="store_true", help="keep the downloaded MP4")
    args = parser.parse_args()

    contentst = load_json(Path("contentst.json"))
    manifest = load_json(Path("manifest.json"))
    state = load_json(STATE_FILE)
    entries = state.setdefault("entries", {})
    state.setdefault("version", 1)

    titles: dict[str, str] = {}
    for movie in manifest.get("movies", []):
        for stream in [movie.get("stream")] + [v.get("stream") for v in movie.get("versions", [])]:
            if stream:
                titles[stream] = movie.get("title") or stream
    for show in manifest.get("shows", []):
        for season in show.get("seasons", []):
            for episode in season.get("episodes", []):
                for stream in [episode.get("stream")] + [v.get("stream") for v in episode.get("versions", [])]:
                    if stream:
                        titles[stream] = f"{show.get('title')} S{season.get('seasonNumber', 0):02d}E{episode.get('episodeNumber', 0):02d}"

    todo = []
    for stream, entry in contentst.get("entries", {}).items():
        if entry.get("status") != "ready" or not entry.get("canplay"):
            continue
        existing = entries.get(stream) or {}
        if existing.get("status") == "ready" and not args.force:
            continue
        if args.only and args.only.lower() not in (stream + " " + titles.get(stream, "")).lower():
            continue
        todo.append((stream, entry))

    if not todo:
        log("Nothing to convert — every ready content.st movie already has a web stream.")
        return 0

    log(f"{len(todo)} content.st rendition(s) to convert; bucket {HF_BUCKET}")
    if args.limit:
        todo = todo[: args.limit]
        log(f"limiting to {len(todo)} this run")

    converted = skipped = failed = 0
    temp_dir = Path(tempfile.mkdtemp(prefix="tenbit-webstreams-"))
    try:
        for index, (stream, entry) in enumerate(todo, 1):
            label = titles.get(stream, stream)
            log(f"[{index}/{len(todo)}] {label} — file {entry.get('file_code')}")
            try:
                free = shutil.disk_usage(temp_dir).free
                if free < MIN_FREE_BYTES:
                    raise RuntimeError(f"only {free / 2**30:.1f} GB free on the runner — stopping")
                if args.dry_run:
                    src = stream_source(entry["file_code"])
                    log(f"  (dry run) {src}")
                    skipped += 1
                    continue
                src = stream_source(entry["file_code"])
                temp = temp_dir / f"{entry['file_code']}.mp4"
                ffmpeg_download(src, temp)
                info = probe(temp)
                if not info.get("size"):
                    raise RuntimeError("downloaded file is empty")
                remote_path = f"web/{stream}.mp4"
                upload(temp, remote_path)
                entries[stream] = {
                    "path": remote_path,
                    "file_code": entry["file_code"],
                    "status": "ready",
                    **info,
                    "checked_at": now_iso(),
                }
                converted += 1
                log(
                    f"  ✓ {info.get('width')}x{info.get('height')} {info.get('codec')} "
                    f"{info['size'] / 2**30:.2f} GB — {remote_path}"
                )
                if not args.keep_temp:
                    temp.unlink(missing_ok=True)
                state["updated_at"] = now_iso()
                save_json(STATE_FILE, state)
            except Exception as exc:  # keep going: one bad file never stops the batch
                failed += 1
                entries[stream] = {
                    "path": f"web/{stream}.mp4",
                    "file_code": entry.get("file_code"),
                    "status": "failed",
                    "error": str(exc)[:500],
                    "checked_at": now_iso(),
                }
                state["updated_at"] = now_iso()
                save_json(STATE_FILE, state)
                log(f"  ✗ {exc}")
            time.sleep(2)
    finally:
        if not args.keep_temp:
            shutil.rmtree(temp_dir, ignore_errors=True)

    state["updated_at"] = now_iso()
    save_json(STATE_FILE, state)
    push_kv(state)
    log(f"Done: {converted} converted, {skipped} dry-run, {failed} failed; state in {STATE_FILE}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
