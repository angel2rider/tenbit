#!/usr/bin/env python3
"""
Subtitles extraction and Hugging Face upload helper for Tenbit media ingest.
Extracts embedded subtitle tracks from video files using ffprobe/ffmpeg,
converts to standard WebVTT, uploads to Hugging Face bucket, and
registers tracks in subtitles.json for deferred linking to Vidara and Byse.
"""

import os
import sys
import re
import json
import shutil
import tempfile
import subprocess
import time
from pathlib import Path
from datetime import datetime, timezone

# Supported video extensions for subtitle probing
VIDEO_EXTENSIONS = {".mkv", ".mp4", ".avi", ".mov", ".webm", ".m4v", ".ts"}

# Text-based subtitle codecs that ffmpeg can directly convert to WebVTT
TEXT_SUB_CODECS = {
    "subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"
}

# Bitmap/image subtitle codecs (cannot be converted to text without OCR)
BITMAP_SUB_CODECS = {
    "hdmv_pgs_subtitle", "pgs", "dvd_subtitle", "dvdsub", "vobsub"
}

# ISO 639-1 / 639-2 to Clean English Language label mapping
LANGUAGE_MAP = {
    "eng": "English", "en": "English", "english": "English",
    "hin": "Hindi", "hi": "Hindi", "hindi": "Hindi",
    "tam": "Tamil", "ta": "Tamil", "tamil": "Tamil",
    "tel": "Telugu", "te": "Telugu", "telugu": "Telugu",
    "spa": "Spanish", "es": "Spanish", "spanish": "Spanish",
    "fre": "French", "fra": "French", "fr": "French", "french": "French",
    "ger": "German", "deu": "German", "de": "German", "german": "German",
    "ita": "Italian", "it": "Italian", "italian": "Italian",
    "por": "Portuguese", "pt": "Portuguese", "portuguese": "Portuguese",
    "rus": "Russian", "ru": "Russian", "russian": "Russian",
    "zho": "Chinese", "chi": "Chinese", "zh": "Chinese", "chinese": "Chinese",
    "jpn": "Japanese", "ja": "Japanese", "japanese": "Japanese",
    "kor": "Korean", "ko": "Korean", "korean": "Korean",
    "ara": "Arabic", "ar": "Arabic", "arabic": "Arabic",
    "tur": "Turkish", "tr": "Turkish", "turkish": "Turkish",
    "nor": "Norwegian", "no": "Norwegian", "norwegian": "Norwegian",
    "nld": "Dutch", "dut": "Dutch", "nl": "Dutch", "dutch": "Dutch",
    "pol": "Polish", "pl": "Polish", "polish": "Polish",
    "swe": "Swedish", "sv": "Swedish", "swedish": "Swedish",
    "dan": "Danish", "da": "Danish", "danish": "Danish",
    "fin": "Finnish", "fi": "Finnish", "finnish": "Finnish",
    "heb": "Hebrew", "he": "Hebrew", "hebrew": "Hebrew",
    "ind": "Indonesian", "id": "Indonesian", "indonesian": "Indonesian",
    "tha": "Thai", "th": "Thai", "thai": "Thai",
    "mal": "Malayalam", "ml": "Malayalam", "malayalam": "Malayalam",
    "kan": "Kannada", "kn": "Kannada", "kannada": "Kannada",
}

SEASON_EP_REGEX = re.compile(r'(?:[._\s-]|^)S(\d+)[._\s]*E(\d+)', re.IGNORECASE)
SEASON_DIR_REGEX = re.compile(r'(?:Season|S)\s*(\d+)', re.IGNORECASE)
EP_ONLY_REGEX = re.compile(r'(?:[._\s-]|^)(?:E|Episode)[._\s]*(\d+)', re.IGNORECASE)

def slugify(text: str) -> str:
    """Normalize string to URL-safe alphanumeric slug matching Tenbit Rust slugify."""
    lower = text.lower()
    s = re.sub(r'[^a-z0-9]+', '-', lower).strip('-')
    return s

def slugify_language(raw: str) -> str:
    """Slugify subtitle language tag matching Tenbit Rust subtitles::slugify_language."""
    cleaned = (
        raw.replace("[Default]", "")
           .replace("[default]", "")
           .replace("(", " ")
           .replace(")", " ")
           .replace("[", " ")
           .replace("]", " ")
           .strip()
    )
    s = slugify(cleaned)
    return s if s else "sub"

def clean_title(title: str) -> str:
    """Clean release tags and technical noise from title."""
    s = title
    s = re.sub(r'\b(1080p|720p|2160p|4k|uhd|bluray|web-dl|webrip|hevc|x264|x265|ddp5\.1|10bit|hdr|dv)\b.*', '', s, flags=re.IGNORECASE)
    s = re.sub(r'[._]', ' ', s)
    return s.strip()

def normalize_language(raw_code: str, title: str, disposition: dict = None) -> tuple[str, str, str, bool, bool]:
    """
    Derive (clean_lang, raw_lang, lang_slug, is_forced, is_sdh) from ffprobe tags & disposition.
    Example: raw_code='eng', title='English [SDH]' -> ('English', 'English (SDH)', 'english-sdh', False, True)
    """
    code_lower = (raw_code or "").strip().lower()
    title_strip = (title or "").strip()
    title_lower = title_strip.lower()
    disp = disposition or {}

    is_forced = bool(disp.get("forced") == 1 or "forced" in title_lower)
    is_sdh = bool("sdh" in title_lower or "cc" in title_lower or "hearing" in title_lower)

    clean_lang = None
    if code_lower in LANGUAGE_MAP:
        clean_lang = LANGUAGE_MAP[code_lower]
    else:
        for k, v in LANGUAGE_MAP.items():
            if k in title_lower:
                clean_lang = v
                break

    if not clean_lang:
        clean_lang = "English" if "default" in title_lower else "Unknown"

    clean_slug = slugify_language(clean_lang)

    # Detect if title is a release watermark / site domain rather than a language description
    # e.g. "MoviesVerse.mobi", "HDHub4u.Tv", "Vegamovies.To", "PrimeFix", "PSA"
    is_site_tag = bool(re.search(r'\.(mobi|com|to|in|org|net|cc|app|tv|vip|lat|pro|nl|lc|cards|promo|link|ws)\b', title_lower))

    if is_site_tag or not title_strip:
        raw_lang = clean_lang
        lang_slug = clean_slug
    else:
        # Check if title mentions a recognized language or variant (e.g. "English", "Spanish", "SDH", "Commentary")
        has_known_lang = any(k in title_lower for k in LANGUAGE_MAP) or any(w in title_lower for w in ["sdh", "cc", "forced", "commentary", "dub"])
        if has_known_lang:
            raw_lang = title_strip
            lang_slug = slugify_language(title_strip)
        else:
            raw_lang = clean_lang
            lang_slug = clean_slug

    if not lang_slug or lang_slug == "sub":
        lang_slug = clean_slug

    # Ensure forced and sdh are reflected in slug and raw_lang
    if is_forced and "forced" not in lang_slug:
        lang_slug = f"{lang_slug}-forced"
        if "forced" not in raw_lang.lower():
            raw_lang = f"{raw_lang} (Forced)"
    elif is_sdh and "sdh" not in lang_slug:
        lang_slug = f"{lang_slug}-sdh"
        if "sdh" not in raw_lang.lower():
            raw_lang = f"{raw_lang} (SDH)"

    # Convert brackets to parens for the display raw_lang (after slug is computed)
    raw_lang = re.sub(r'\[.*?\]', lambda m: f"({m.group(0)[1:-1]})", raw_lang).strip()
    return clean_lang, raw_lang, lang_slug, is_forced, is_sdh

def determine_hf_sub_path(dest_remote_path: str, target_folder: str, lang_slug: str) -> str:
    """
    Generate canonical Hugging Face bucket destination path for extracted subtitle.
    TV Shows: subtitles/shows/{show_slug}/s{season:02d}e{ep:02d}/{lang_slug}.vtt
    Movies:   subtitles/movies/{movie_slug}/{lang_slug}.vtt
    Fallback: subtitles/streams/{file_stem_slug}/{lang_slug}.vtt
    """
    dest_path = Path(dest_remote_path)
    file_name = dest_path.name
    full_str = f"{target_folder.strip('/')}/{file_name}"

    # 1. Check for TV Show pattern
    m_s_e = SEASON_EP_REGEX.search(file_name) or SEASON_EP_REGEX.search(full_str)
    is_show = "shows/" in full_str.lower() or "season" in full_str.lower() or m_s_e is not None

    if is_show:
        season_num = 1
        ep_num = 1

        if m_s_e:
            season_num = int(m_s_e.group(1))
            ep_num = int(m_s_e.group(2))
        else:
            m_s = SEASON_DIR_REGEX.search(target_folder)
            if m_s:
                season_num = int(m_s.group(1))
            m_ep = EP_ONLY_REGEX.search(file_name)
            if m_ep:
                ep_num = int(m_ep.group(1))

        show_name = None
        if "shows/" in full_str.lower():
            parts = full_str.split("/")
            for i, p in enumerate(parts):
                if p.lower() == "shows" and i + 1 < len(parts):
                    show_name = parts[i + 1]
                    break

        if not show_name:
            if m_s_e:
                raw_prefix = file_name[:m_s_e.start()]
                show_name = clean_title(raw_prefix)
            else:
                show_name = target_folder.split("/")[0]

        show_slug = slugify(show_name or "show")
        return f"subtitles/shows/{show_slug}/s{season_num:02d}e{ep_num:02d}/{lang_slug}.vtt"

    # 2. Check for Movie pattern
    if "movies/" in full_str.lower() or target_folder.lower().startswith("movies"):
        parts = target_folder.split("/")
        movie_name = None
        for i, p in enumerate(parts):
            if p.lower() == "movies" and i + 1 < len(parts):
                movie_name = parts[i + 1]
                break
        if not movie_name:
            movie_name = clean_title(dest_path.stem)
        movie_slug = slugify(movie_name)
        return f"subtitles/movies/{movie_slug}/{lang_slug}.vtt"

    # 3. Fallback: stream-based slug
    stem_slug = slugify(dest_path.stem)
    return f"subtitles/streams/{stem_slug}/{lang_slug}.vtt"

def load_subtitles_state(candidates=None) -> tuple[dict, str]:
    """Load subtitles.json from standard candidate locations."""
    if candidates is None:
        candidates = [
            "subtitles.json",
            "state/subtitles.json",
            "/opt/tenbit/subtitles.json"
        ]
    for c in candidates:
        if os.path.exists(c):
            try:
                with open(c, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if "streams" not in data:
                        data["streams"] = {}
                    return data, c
            except Exception:
                pass
    return {"streams": {}, "updated_at": None}, "subtitles.json"

def save_subtitles_state(state: dict, primary_path: str = "subtitles.json"):
    """Persist subtitles.json to working dir and state/ directory if available."""
    state["updated_at"] = datetime.now(timezone.utc).isoformat()
    json_bytes = json.dumps(state, indent=2, ensure_ascii=False)

    paths_to_write = {primary_path}
    if os.path.isdir("state"):
        paths_to_write.add("state/subtitles.json")
    if os.path.isdir("/opt/tenbit"):
        paths_to_write.add("/opt/tenbit/subtitles.json")

    for p in paths_to_write:
        try:
            os.makedirs(os.path.dirname(os.path.abspath(p)), exist_ok=True)
            with open(p, "w", encoding="utf-8") as f:
                f.write(json_bytes)
        except Exception as e:
            print(f"   [SUB] [WARN] Failed to save subtitles state to {p}: {e}", flush=True)

def extract_and_upload_subtitles(
    local_video_path: Path,
    dest_remote_path: str,
    target_folder: str,
    bucket: str,
    token: str,
    upload_fn
) -> list[dict]:
    """
    Ultra-efficient subtitle extraction using single-pass ffmpeg demuxing
    and concurrent parallel uploads to Hugging Face bucket.
    """
    if not local_video_path.exists():
        return []

    if local_video_path.suffix.lower() not in VIDEO_EXTENSIONS:
        return []

    if shutil.which("ffprobe") is None:
        print(f"   [SUB] [ERROR] ffprobe binary not found in PATH! Make sure ffmpeg is installed.", flush=True)
        return []

    if shutil.which("ffmpeg") is None:
        print(f"   [SUB] [ERROR] ffmpeg binary not found in PATH! Make sure ffmpeg is installed.", flush=True)
        return []

    probe_cmd = [
        "ffprobe", "-v", "error",
        "-select_streams", "s",
        "-show_entries", "stream=index,codec_name:stream_tags=language,title:stream_disposition=default,forced",
        "-of", "json",
        str(local_video_path)
    ]

    try:
        res = subprocess.run(probe_cmd, capture_output=True, text=True, timeout=60)
        if res.returncode != 0:
            return []
        data = json.loads(res.stdout)
    except Exception as e:
        print(f"   [SUB] [WARN] ffprobe failed for {local_video_path.name}: {e}", flush=True)
        return []

    streams = data.get("streams", [])
    if not streams:
        return []

    print(f"   [SUB] Probing found {len(streams)} embedded subtitle stream(s) in {local_video_path.name}", flush=True)

    plan = []
    used_slugs = set()
    temp_dir = Path(tempfile.mkdtemp(prefix="tenbit_subs_"))

    try:
        for s in streams:
            stream_idx = s.get("index")
            codec = (s.get("codec_name") or "").lower()
            tags = s.get("tags") or {}
            disp = s.get("disposition") or {}
            raw_lang_code = tags.get("language") or ""
            title = tags.get("title") or ""

            if codec in BITMAP_SUB_CODECS:
                print(f"   [SUB] Stream #{stream_idx} is bitmap ({codec}) — skipping text conversion", flush=True)
                continue

            if codec not in TEXT_SUB_CODECS:
                print(f"   [SUB] Stream #{stream_idx} has unsupported codec ({codec}) — skipping", flush=True)
                continue

            clean_lang, raw_lang, lang_slug, is_forced, is_sdh = normalize_language(raw_lang_code, title, disp)

            # Avoid collision if multiple tracks share the same slug
            base_slug = lang_slug
            counter = 2
            while lang_slug in used_slugs:
                lang_slug = f"{base_slug}-{counter}"
                counter += 1
            used_slugs.add(lang_slug)

            temp_vtt = temp_dir / f"stream_{stream_idx}_{lang_slug}.vtt"
            hf_dest = determine_hf_sub_path(dest_remote_path, target_folder, lang_slug)

            plan.append({
                "stream_idx": stream_idx,
                "clean_lang": clean_lang,
                "raw_lang": raw_lang,
                "lang_slug": lang_slug,
                "is_forced": is_forced,
                "is_sdh": is_sdh,
                "temp_vtt": temp_vtt,
                "hf_dest": hf_dest
            })

        if not plan:
            return []

        # SINGLE-PASS ffmpeg extraction for all subtitle streams at once!
        # -vn -an prevents video/audio demuxing & decoding overhead
        batch_cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(local_video_path), "-vn", "-an"]
        for item in plan:
            batch_cmd.extend(["-map", f"0:{item['stream_idx']}", "-c:s", "webvtt", str(item["temp_vtt"])])

        t0 = time.time()
        ff_res = subprocess.run(batch_cmd, capture_output=True, text=True, timeout=180)
        batch_duration = max(time.time() - t0, 0.001)

        # Fallback to per-stream if batch ffmpeg fails
        if ff_res.returncode != 0:
            print(f"   [SUB] [WARN] Batch extraction returned {ff_res.returncode}, attempting per-stream fallback...", flush=True)
            for item in plan:
                single_cmd = [
                    "ffmpeg", "-y", "-v", "error",
                    "-i", str(local_video_path),
                    "-vn", "-an",
                    "-map", f"0:{item['stream_idx']}",
                    "-c:s", "webvtt",
                    str(item["temp_vtt"])
                ]
                subprocess.run(single_cmd, capture_output=True, text=True, timeout=60)
        else:
            print(f"   [SUB] Single-pass demuxed {len(plan)} track(s) in {batch_duration:.2f}s", flush=True)

        # Filter successfully extracted files
        valid_items = []
        for item in plan:
            tv = item["temp_vtt"]
            if tv.exists() and tv.stat().st_size >= 10:
                item["file_size"] = tv.stat().st_size
                valid_items.append(item)
            else:
                print(f"   [SUB] [WARN] Empty or failed extraction for #{item['stream_idx']} ({item['raw_lang']})", flush=True)

        if not valid_items:
            return []

        # Concurrent upload using thread pool for maximum speed
        from concurrent.futures import ThreadPoolExecutor

        extracted_tracks = []

        def do_upload(item):
            print(f"   [SUB] Extracted [{item['clean_lang']}] -> {item['hf_dest']} ({item['file_size']} B)", flush=True)
            ok = upload_fn(str(item["temp_vtt"]), item["hf_dest"], bucket, token)
            if ok:
                now_iso = datetime.now(timezone.utc).isoformat()
                return {
                    "language_raw": item["raw_lang"],
                    "language_clean": item["clean_lang"],
                    "hf_path": item["hf_dest"],
                    "vidara_url": "",
                    "byse_uploaded": False,
                    "file_size": item["file_size"],
                    "is_forced": item["is_forced"],
                    "is_sdh": item["is_sdh"],
                    "synced_at": now_iso
                }
            else:
                print(f"   [SUB] [ERROR] Failed to upload {item['hf_dest']} to HF", flush=True)
                return None

        max_workers = min(len(valid_items), 4)
        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            results = list(executor.map(do_upload, valid_items))
            for r in results:
                if r:
                    extracted_tracks.append(r)

    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)

    if extracted_tracks:
        state, state_path = load_subtitles_state()
        stream_key = dest_remote_path

        existing_entry = state["streams"].get(stream_key)
        if existing_entry:
            existing_tracks = existing_entry.get("tracks", [])
            seen_hf = {t["hf_path"] for t in existing_tracks}
            for t in extracted_tracks:
                if t["hf_path"] not in seen_hf:
                    existing_tracks.append(t)
            existing_entry["tracks"] = existing_tracks
            existing_entry["updated_at"] = datetime.now(timezone.utc).isoformat()
        else:
            state["streams"][stream_key] = {
                "stream": stream_key,
                "vidara_file_code": None,
                "byse_file_code": None,
                "tracks": extracted_tracks,
                "updated_at": datetime.now(timezone.utc).isoformat()
            }

        save_subtitles_state(state, state_path)
        print(f"   [SUB] [OK] Recorded {len(extracted_tracks)} subtitle track(s) in subtitles.json for deferred provider linking!", flush=True)

    return extracted_tracks
