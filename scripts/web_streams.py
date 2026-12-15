#!/usr/bin/env python3
"""
Web streams: a provider's processed MP4 -> the Hugging Face bucket.

Two sources (--source): content.st (default) and vidara. Vidara's
download page (/d/<file_code>, when the owner enables downloads) gates
the direct file behind a one-line arithmetic captcha image; this script
OCRs it with tesseract, solves it, and the verify call hands back the
tokenized HLS master playlist (valid ~8h) that ffmpeg then downloads.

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
import base64
import html as html_lib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from http import cookiejar
from urllib import error, request
from urllib.parse import urljoin

CONTENTST_API = "https://content.st/api"
CONTENTST_ORIGIN = "https://content.st"
VIDARA_ORIGIN = "https://vidara.to"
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



CAPTCHA_SLOTS = [(8, 58), (58, 100), (100, 142)]  # x-ranges of digit/op/digit glyphs (240px canvas)
CAPTCHA_EXEMPLARS = Path(__file__).with_name("captcha_exemplars.json")
_captcha_exemplars_cache: list[dict] | None = None


def _captcha_exemplars() -> list[dict]:
    global _captcha_exemplars_cache
    if _captcha_exemplars_cache is None:
        try:
            data = json.loads(CAPTCHA_EXEMPLARS.read_text(encoding="utf-8"))
            _captcha_exemplars_cache = data.get("exemplars", [])
        except Exception:
            _captcha_exemplars_cache = []
    return _captcha_exemplars_cache


def _captcha_slot_rows(png_bytes: bytes) -> list[list[int]] | None:
    """Binary ink rows per glyph slot (combined saturation/dark mask)."""
    try:
        from PIL import Image
    except Exception:
        return None
    import colorsys

    im = Image.open(io.BytesIO(png_bytes)).convert("RGB")
    width, height = im.size
    if width != 240 or height != 80:
        return None
    px = im.load()
    rows_all: list[int] = []
    for y in range(height):
        bits = 0
        for x in range(width):
            r, g, b = px[x, y]
            if colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)[1] > 0.30 or max(r, g, b) < 190:
                bits |= 1 << x
        rows_all.append(bits)
    slots: list[list[int]] = []
    for x0, x1 in CAPTCHA_SLOTS:
        mask = (1 << (x1 - x0)) - 1
        slots.append([(row >> x0) & mask for row in rows_all])
    return slots


def _bitset_dist(query: list[int], templ: list[int], dx_range: int = 5) -> int:
    """Min Hamming distance over small shifts (glyph placement jitters)."""
    width = 0
    for row in query + templ:
        width = max(width, row.bit_length())
    full = (1 << width) - 1 if width else 0
    best = 10**9
    for dy in range(-5, 6):
        for dx in range(-dx_range, dx_range + 1):
            dist = 0
            for y in range(len(query)):
                ty = y + dy
                trow = templ[ty] if 0 <= ty < len(templ) else 0
                trow = ((trow << dx) & full) if dx >= 0 else (trow >> (-dx))
                dist += (query[y] ^ trow).bit_count()
                if dist >= best:
                    break
            if dist < best:
                best = dist
    return best


def _template_captcha(png_bytes: bytes) -> int | None:
    """Classify the fixed-slot glyphs against labeled exemplars (kNN)."""
    exemplars = _captcha_exemplars()
    if not exemplars:
        return None
    slots = _captcha_slot_rows(png_bytes)
    if not slots:
        return None
    chars: list[str] = []
    for slot_idx, rows in enumerate(slots):
        allowed = "+-x" if slot_idx == 1 else "0123456789"
        best_char, best_dist = None, None
        for ex in exemplars:
            if ex.get("char") not in allowed:
                continue
            # Digit glyphs pool across both digit slots (the font is the
            # same; only the slot offset differs, absorbed by the wider
            # shift search). Operators only match the operator slot.
            if slot_idx == 1 and ex.get("slot") != 1:
                continue
            if slot_idx != 1 and ex.get("slot") not in (0, 2):
                continue
            templ = [int(h, 16) for h in ex.get("rows", [])]
            if len(templ) != len(rows):
                continue
            d = _bitset_dist(rows, templ, dx_range=14 if slot_idx != 1 else 5)
            if best_dist is None or d < best_dist:
                best_char, best_dist = ex["char"], d
        if best_char is None:
            return None
        chars.append(best_char)
    a, op, b = int(chars[0]), chars[1], int(chars[2])
    return {"+": a + b, "-": a - b}.get(op, a * b)


def _ocr_captcha(png_bytes: bytes) -> int | None:
    answer = _template_captcha(png_bytes)
    if answer is not None:
        return answer
    return _tesseract_captcha(png_bytes)

def _tesseract_captcha(png_bytes: bytes) -> int | None:
    """Solve a Vidara arithmetic captcha ('3 - 2 = ?') with tesseract.
    Tesseract garbles the trailing '= ?' but reads the operands and the
    operator, so we parse just the first expression it finds."""
    if not shutil.which("tesseract"):
        raise RuntimeError("tesseract not installed (needed for the Vidara captcha)")
    with tempfile.TemporaryDirectory(prefix="tenbit-captcha-") as td:
        png = Path(td) / "captcha.png"
        png.write_bytes(png_bytes)
        for psm in ("7", "6"):
            outbase = str(Path(td) / "out")
            proc = subprocess.run(
                ["tesseract", str(png), outbase, "--psm", psm],
                capture_output=True, text=True, timeout=60,
            )
            txt_path = Path(outbase + ".txt")
            text = txt_path.read_text(encoding="utf-8", errors="replace") if txt_path.exists() else ""
            m = re.search(r"(\d+)\s*([+\-x×*])\s*(\d+)", text)
            if m:
                a, op, b = int(m.group(1)), m.group(2), int(m.group(3))
                return {"+": a + b, "-": a - b}.get(op, a * b)
    return None


def _captcha_png(image: str, opener) -> bytes | None:
    if image.startswith("data:"):
        try:
            return base64.b64decode(html_lib.unescape(image.split(",", 1)[1]))
        except Exception:
            return None
    if image.startswith("http"):
        try:
            with opener.open(request.Request(image, headers={"User-Agent": USER_AGENT}), timeout=45) as resp:
                return resp.read()
        except Exception:
            return None
    return None


def stream_source_vidara(file_code: str) -> str:
    """Solve the /d/ captcha and return the tokenized HLS master (.m3u8)."""
    jar = cookiejar.CookieJar()
    opener = request.build_opener(request.HTTPCookieProcessor(jar))
    page_url = f"{VIDARA_ORIGIN}/d/{file_code}"

    def fetch(url: str, payload: dict | None = None, referer: str | None = None) -> bytes:
        headers = {
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/html;q=0.9, */*",
            "Accept-Language": "en-US,en;q=0.9",
            "Referer": referer or f"{VIDARA_ORIGIN}/e/{file_code}",
        }
        data = None
        method = "GET"
        if payload is not None:
            data = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
            headers["Origin"] = VIDARA_ORIGIN
            method = "POST"
        last: Exception | None = None
        nonlocal opener
        for attempt in range(1, 4):
            try:
                req = request.Request(url, data=data, headers=headers, method=method)
                with opener.open(req, timeout=45) as resp:
                    return resp.read()
            except error.HTTPError as exc:
                last = exc
                if exc.code in (403, 429, 502, 503) and attempt < 3:
                    # fresh cookie jar: a flagged DDoS-Guard session can
                    # poison every retry on the same opener
                    opener = request.build_opener(
                        request.HTTPCookieProcessor(cookiejar.CookieJar())
                    )
                    time.sleep(5 * attempt * 3)
                    continue
                raise
        raise RuntimeError(f"request failed: {last}")

    def fresh_captcha() -> tuple[str, str]:
        body = fetch(f"{VIDARA_ORIGIN}/api/dl/captcha", {"filecode": file_code}, referer=page_url)
        j = json.loads(body)
        return j.get("captcha_id", ""), j.get("image", "")

    page = fetch(page_url).decode("utf-8", "replace")
    if "turned off downloads" in page:
        raise RuntimeError("Vidara downloads are turned off for this video")
    cid_match = re.search(r'var captchaID = "([^"]+)"', page)
    img_match = re.search(r'id="dl-captcha" src="([^"]+)"', page)
    if not cid_match or not img_match:
        raise RuntimeError("Vidara download page had no captcha")
    captcha_id, image = cid_match.group(1), html_lib.unescape(img_match.group(1))

    last_error = ""
    for _attempt in range(3):
        png = _captcha_png(image, opener)
        answer = _ocr_captcha(png) if png else None
        if answer is not None and answer >= 0:
            body = fetch(
                f"{VIDARA_ORIGIN}/api/dl/verify",
                {"filecode": file_code, "captcha_id": captcha_id, "answer": str(answer)},
                referer=page_url,
            )
            j = json.loads(body)
            if j.get("url"):
                return j["url"]
            last_error = str(j.get("error") or j)
        else:
            last_error = "captcha OCR failed"
        captcha_id, image = fresh_captcha()
    raise RuntimeError(f"Vidara captcha verify failed: {last_error[:200]}")

# ffmpeg's default allowed HLS segment extensions, plus "js": Vidara
# serves its TS segments as .js files and the demuxer rejects them otherwise.
HLS_SEGMENT_EXTENSIONS = (
    "3gp,aac,avi,ac3,eac3,flac,mkv,m3u8,m4a,m4s,m4v,mpg,mov,mp2,mp3,mp4,mpeg,mpegts,"
    "ogg,ogv,oga,ts,vob,vtt,wav,webvtt,cmfv,cmfa,ec3,fmp4,html,js"
)


def vidara_ffmpeg_inputs(master_url: str) -> list[str]:
    """Parse a Vidara master playlist into [variant, audio...] input URLs.

    ffmpeg presents master-playlist renditions as programs (plain -map
    rejects them), so feed the pieces as separate inputs instead — the
    same assembly the Vidara download page performs in the browser.
    Falls back to the master URL itself when no variant is found.
    """
    text = _fetch_text(master_url)
    audios: list[str] = []
    for line in text.splitlines():
        if "TYPE=AUDIO" in line:
            m = re.search(r'URI="([^"]+)"', line)
            if m:
                audios.append(urljoin(master_url, m.group(1)))
    variants: list[tuple[int, str]] = []
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if line.startswith("#EXT-X-STREAM-INF"):
            bw = re.search(r"BANDWIDTH=(\d+)", line)
            if bw and i + 1 < len(lines):
                variants.append((int(bw.group(1)), lines[i + 1].strip()))
    if not variants:
        return [master_url]
    variants.sort(reverse=True)
    return [urljoin(master_url, variants[0][1])] + audios


VIDARA_SEGMENT_WORKERS = 16  # parallel segment downloads (aria2c-style)


def _fetch_text(url: str) -> str:
    """GET a playlist/manifest text with retries on transient edge errors.

    Vidara's CDN intermittently answers 502/503 under load or IP
    reputation pressure; 404 is definitive and raises immediately."""
    last: Exception | None = None
    for attempt in range(1, 4):
        try:
            req = request.Request(
                url,
                headers={"User-Agent": USER_AGENT, "Referer": f"{VIDARA_ORIGIN}/"},
            )
            with request.urlopen(req, timeout=45) as resp:
                return resp.read().decode("utf-8", "replace")
        except error.HTTPError as exc:
            last = exc
            if exc.code in (403, 429, 502, 503) and attempt < 3:
                time.sleep(5 * attempt)
                continue
            raise
        except Exception as exc:
            last = exc
            if attempt < 3:
                time.sleep(3 * attempt)
                continue
            raise
    raise RuntimeError(f"text fetch failed: {last}")


def _playlist_segments(playlist_url: str) -> list[str]:
    text = _fetch_text(playlist_url)
    urls: list[str] = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-MAP"):
            m = re.search(r'URI="([^"]+)"', line)
            if m:
                urls.append(urljoin(playlist_url, m.group(1)))
        elif not line.startswith("#"):
            urls.append(urljoin(playlist_url, line))
    return urls


def _fetch_segment(url: str, path: Path) -> Path:
    # Vidara's CDN intermittently 429s individual segment fetches under
    # 16-way parallelism; exponential backoff (up to ~33s per segment)
    # rides those out without giving up the rendition.
    last: Exception | None = None
    for attempt in range(1, 6):
        try:
            req = request.Request(
                url,
                headers={"User-Agent": USER_AGENT, "Referer": f"{VIDARA_ORIGIN}/"},
            )
            with request.urlopen(req, timeout=120) as resp:
                path.write_bytes(resp.read())
            return path
        except Exception as exc:
            last = exc
            if attempt < 5:
                time.sleep(min(60, 3 * (2 ** (attempt - 1))))
    raise RuntimeError(f"segment download failed {url.rsplit('/', 1)[-1]}: {last}")


def _download_playlist(playlist_url: str, workdir: Path, name: str) -> Path:
    urls = _playlist_segments(playlist_url)
    if not urls:
        raise RuntimeError(f"no segments in playlist {playlist_url}")
    segdir = workdir / name
    segdir.mkdir(parents=True, exist_ok=True)
    parts = [segdir / f"{i:06d}.ts" for i in range(len(urls))]
    log(f"  segments {name}: {len(urls)} files x{VIDARA_SEGMENT_WORKERS} parallel")
    # Retry rounds fetch only missing segments: one throttled segment
    # must not discard the hundreds already downloaded (the old
    # behavior fell back to sequential ffmpeg and burned an hour).
    last_exc: Exception | None = None
    for round_no in range(1, 4):
        missing = [
            (u, p) for u, p in zip(urls, parts)
            if not p.exists() or p.stat().st_size == 0
        ]
        if not missing:
            break
        try:
            with ThreadPoolExecutor(max_workers=VIDARA_SEGMENT_WORKERS) as pool:
                list(pool.map(lambda pair: _fetch_segment(pair[0], pair[1]), missing))
            last_exc = None
        except Exception as exc:
            last_exc = exc
            log(f"  segments {name}: round {round_no} incomplete ({exc}); retrying missing")
            time.sleep(15 * round_no)
    if last_exc is not None:
        raise RuntimeError(f"segments {name} incomplete after retries: {last_exc}")
    log(f"  segments {name}: downloaded")
    out = workdir / f"{name}.ts"
    with out.open("wb") as fh:
        for part in parts:
            with part.open("rb") as src_fh:
                shutil.copyfileobj(src_fh, fh, length=1024 * 1024)
    return out


def _ffmpeg_download_vidara_parallel(master_url: str, dest: Path) -> None:
    """Download renditions with 16 parallel segment connections (the way
    aria2c would), concatenate each rendition's TS in order, and remux
    locally. Sequential ffmpeg HLS fetching is bound by Vidara's CDN."""
    inputs = vidara_ffmpeg_inputs(master_url)
    if len(inputs) == 1 and inputs[0] == master_url:
        raise RuntimeError("could not parse Vidara master playlist into renditions")
    names = ["video"] + [f"audio{n}" for n in range(1, len(inputs))]
    with tempfile.TemporaryDirectory(prefix="tenbit-vidara-segs-") as td:
        workdir = Path(td)
        local = [_download_playlist(u, workdir, names[i]) for i, u in enumerate(inputs)]
        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
        for p in local:
            cmd += ["-i", str(p)]
        cmd += ["-map", "0:v:0"]
        for n in range(1, len(local)):
            cmd += ["-map", f"{n}:a:0"]
        cmd += ["-c", "copy", "-movflags", "+faststart", str(dest)]
        log(f"  ffmpeg (remux) -> {dest.name}")
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
        if proc.returncode != 0:
            tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-3:]
            raise RuntimeError("ffmpeg remux failed: " + " | ".join(tail))

def ffmpeg_download(src: str, dest: Path, source: str = "contentst") -> None:
    if source == "vidara":
        try:
            _ffmpeg_download_vidara_parallel(src, dest)
            return
        except Exception as exc:
            log(f"  parallel segment download failed ({exc}); falling back to ffmpeg HLS")
    inputs = vidara_ffmpeg_inputs(src) if source == "vidara" else [src]
    referer = f"Referer: {VIDARA_ORIGIN}/\r\n" if source == "vidara" else "Referer: https://content.st/\r\n"
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
    for url in inputs:
        cmd += [
            "-user_agent", USER_AGENT,
            # The HLS segments answer 403 without the provider referer.
            "-headers", referer,
            "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
        ]
        if source == "vidara":
            cmd += ["-allowed_segment_extensions", HLS_SEGMENT_EXTENSIONS, "-extension_picky", "0"]
        cmd += ["-i", url]
    if source == "vidara" and len(inputs) > 1:
        # Keep the variant's video plus every audio rendition so no
        # language is dropped. Browsers play the default track; players
        # can switch.
        cmd += ["-map", "0:v:0"]
        for n in range(1, len(inputs)):
            cmd += ["-map", f"{n}:a:0"]
    cmd += ["-c", "copy", "-movflags", "+faststart", str(dest)]
    log(f"  ffmpeg -> {dest.name}")
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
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


def verify_hf_token() -> bool:
    """Fail fast on an expired/revoked HF token before downloading anything."""
    if not HF_TOKEN:
        log("FATAL: HF_TOKEN is not set")
        return False
    req = request.Request(
        "https://huggingface.co/api/whoami-v2",
        headers={"Authorization": f"Bearer {HF_TOKEN}", "User-Agent": USER_AGENT},
    )
    try:
        with request.urlopen(req, timeout=30) as resp:
            return resp.status == 200
    except error.HTTPError as exc:
        if exc.code in (401, 403):
            body = ""
            try:
                body = exc.read().decode("utf-8", "replace")[:200]
            except Exception:
                pass
            log(f"FATAL: HF_TOKEN rejected (HTTP {exc.code}): {body}")
            return False
        log(f"  (HF auth preflight returned HTTP {exc.code}; continuing)")
        return True
    except Exception as exc:
        log(f"  (HF auth preflight skipped: {exc})")
        return True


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
        detail = " | ".join(tail)
        if "401" in detail or "unauthorized" in detail.lower() or "expired" in detail.lower():
            raise PermissionError("hf buckets cp auth failed: " + detail)
        raise RuntimeError("hf buckets cp failed: " + detail)


def _entry_better(candidate: dict, current: dict | None) -> bool:
    if current is None:
        return True
    cand_ready = candidate.get("status") == "ready"
    cur_ready = current.get("status") == "ready"
    if cand_ready != cur_ready:
        return cand_ready
    return str(candidate.get("checked_at") or "") > str(current.get("checked_at") or "")


def merge_bucket_state(state: dict, bucket_path: Path) -> int:
    """Merge entries from the bucket copy of webstreams.json into state.

    The workflow uploads the state to the bucket after every conversion,
    so a run killed at the 6h cap still resumes from the bucket copy
    instead of redoing finished files. Ready beats failed; ties go to
    the newest checked_at. Returns how many entries changed."""
    if not bucket_path.exists():
        return 0
    try:
        bucket = load_json(bucket_path)
    except SystemExit:
        return 0
    entries = state.setdefault("entries", {})
    changed = 0
    for stream, entry in (bucket.get("entries") or {}).items():
        if _entry_better(entry, entries.get(stream)):
            entries[stream] = entry
            changed += 1
    if bucket.get("updated_at"):
        state["updated_at"] = max(str(state.get("updated_at") or ""), str(bucket["updated_at"]))
    return changed


def publish_bucket_state() -> None:
    """Best-effort upload of the state file to the HF bucket (non-fatal).

    Runs after every conversion so Pages (bucket-first reader) and the
    next workflow run always see the latest progress, even if this job
    is later killed at the timeout cap."""
    try:
        upload(STATE_FILE, "webstreams.json")
    except Exception as exc:
        log(f"  ~ bucket state publish failed (non-fatal): {exc}")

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
    parser.add_argument("--source", choices=["contentst", "vidara"], default="contentst", help="provider rendition to convert from")
    parser.add_argument("--limit", type=int, default=0, help="how many movies to convert (0 = all)")
    parser.add_argument("--only", default="", help="only streams/titles containing this text")
    parser.add_argument("--force", action="store_true", help="redo entries already marked ready")
    parser.add_argument("--dry-run", action="store_true", help="resolve the stream, download nothing")
    parser.add_argument("--keep-temp", action="store_true", help="keep the downloaded MP4")
    parser.add_argument("--max-minutes", type=int, default=300, help="stop starting new titles after N minutes so publish steps run inside the job cap (0 = unlimited)")
    args = parser.parse_args()

    # Check the HF token before downloading so an expired/revoked token fails
    # fast instead of converting titles that cannot be uploaded.
    if not args.dry_run and not verify_hf_token():
        return 2

    source_state = load_json(Path("vidara.json" if args.source == "vidara" else "contentst.json"))
    manifest = load_json(Path("manifest.json"))
    state = load_json(STATE_FILE)
    entries = state.setdefault("entries", {})
    state.setdefault("version", 1)
    merged = merge_bucket_state(state, Path("webstreams_bucket.json"))
    if merged:
        log(f"merged {merged} entries from bucket state; saving")
        save_json(STATE_FILE, state)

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
    for stream, entry in source_state.get("entries", {}).items():
        if entry.get("status") != "ready" or not entry.get("canplay"):
            continue
        existing = entries.get(stream) or {}
        if existing.get("status") == "ready" and not args.force:
            continue
        # Permanently dead files (404s, persistent 403s) stop retrying
        # after 5 failed attempts across runs; a manual --only/--force
        # run bypasses the cap.
        if (
            not args.force
            and not args.only
            and existing.get("status") == "failed"
            and (existing.get("attempts") or 0) >= 5
        ):
            continue
        if args.only and args.only.lower() not in (stream + " " + titles.get(stream, "")).lower():
            continue
        todo.append((stream, entry))

    # Movies first: the catalog's most visible titles go Direct HF
    # early; episodes follow (stable within each group).
    movie_streams = {
        stream
        for movie in manifest.get("movies", [])
        for stream in [movie.get("stream")] + [v.get("stream") for v in movie.get("versions", [])]
        if stream
    }
    todo.sort(key=lambda pair: 0 if pair[0] in movie_streams else 1)

    if not todo:
        log(f"Nothing to convert — every ready {args.source} movie already has a web stream.")
        if source_state.get("entries"):
            # Real completion (all remaining are ready or attempt-capped):
            # tell the workflow's chain step not to dispatch another run.
            # (Not written when the source state failed to load at all.)
            Path("catalog_complete").write_text(now_iso() + "\n", encoding="utf-8")
            log("marked catalog_complete")
        return 0

    log(f"{len(todo)} {args.source} rendition(s) to convert; bucket {HF_BUCKET}")
    if args.limit:
        todo = todo[: args.limit]
        log(f"limiting to {len(todo)} this run")

    converted = skipped = failed = 0
    run_started = time.time()
    temp_dir = Path(tempfile.mkdtemp(prefix="tenbit-webstreams-"))
    try:
        for index, (stream, entry) in enumerate(todo, 1):
            label = titles.get(stream, stream)
            log(f"[{index}/{len(todo)}] {label} — file {entry.get('file_code')}")
            if args.max_minutes and (time.time() - run_started) > args.max_minutes * 60:
                log(f"  time budget {args.max_minutes}m reached - stopping cleanly so publish steps run")
                break
            try:
                free = shutil.disk_usage(temp_dir).free
                if free < MIN_FREE_BYTES:
                    raise RuntimeError(f"only {free / 2**30:.1f} GB free on the runner — stopping")
                resolve = stream_source_vidara if args.source == "vidara" else stream_source
                if args.dry_run:
                    src = resolve(entry["file_code"])
                    log(f"  (dry run) {src}")
                    skipped += 1
                    continue
                src = resolve(entry["file_code"])
                temp = temp_dir / f"{entry['file_code']}.mp4"
                ffmpeg_download(src, temp, args.source)
                info = probe(temp)
                if not info.get("size"):
                    raise RuntimeError("downloaded file is empty")
                remote_path = f"web/{stream}.mp4"
                upload(temp, remote_path)
                entries[stream] = {
                    "path": remote_path,
                    "file_code": entry["file_code"],
                    "source": args.source,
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
                publish_bucket_state()
            except PermissionError as exc:
                log(f"  ✗ FATAL: {exc}")
                log("  HF token rejected — stopping batch so we don't burn runner time on doomed uploads")
                state["updated_at"] = now_iso()
                save_json(STATE_FILE, state)
                return 2
            except Exception as exc:  # keep going: one bad file never stops the batch
                failed += 1
                entries[stream] = {
                    "path": f"web/{stream}.mp4",
                    "file_code": entry.get("file_code"),
                    "source": args.source,
                    "status": "failed",
                    "error": str(exc)[:500],
                    # Only definitive failures burn attempts (404 gone,
                    # 403 blocked asset, ffmpeg decode errors): transient
                    # 502/503 storms must not cap a title (2026-12-14
                    # lesson), but a persistent 403 must eventually stop
                    # retrying or the batch chain never completes.
                    "attempts": (entries.get(stream) or {}).get("attempts", 0)
                    + (1 if any(tok in str(exc) for tok in ("404", "403", "410", "ffmpeg")) else 0),
                    "checked_at": now_iso(),
                }
                state["updated_at"] = now_iso()
                save_json(STATE_FILE, state)
                publish_bucket_state()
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
