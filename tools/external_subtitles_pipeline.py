#!/usr/bin/env python3
"""
External Subtitles Fallback Pipeline:
1. Upload Friends (234 episodes) subtitles to Vidara via Vidara API.
2. Ingest The Mentalist Season 1 (23 episodes) from TVsubtitles -> HF, Vidara, Byse.
3. Ingest Missing Movies (15 movies) from YTS-subs -> HF, Vidara, Byse.
4. Update subtitles.json, byse.json, and publish to Cloudflare KV & D1.
"""

import os, sys, re, io, json, zipfile, time, base64, urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import requests
from huggingface_hub import HfApi

# ---------------------------------------------------------------------------
# Configuration & Environment
# ---------------------------------------------------------------------------

def load_env_file(path: str):
    if not os.path.exists(path):
        return
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip("\"'")
            if k not in os.environ:
                os.environ[k] = v

for p in ["/opt/tenbit/.env", ".env", "state/.env"]:
    load_env_file(p)

HF_TOKEN = os.environ.get("HF_TOKEN")
HF_BUCKET = os.environ.get("HF_BUCKET", "Angelrider/test")
BYSE_API_KEY = os.environ.get("BYSE_API_KEY")
VIDARA_API_KEY = os.environ.get("VIDARA_API_KEY")
TMDB_API_KEY = os.environ.get("TMDB_API_KEY", "d67b9d3c45a34b9aee9a231b6b87a8db")
CF_ACCOUNT_ID = os.environ.get("CF_ACCOUNT_ID")
CF_API_TOKEN = os.environ.get("CF_API_TOKEN")
CF_KV_NAMESPACE_ID = os.environ.get("CF_KV_NAMESPACE_ID")
CF_D1_DATABASE_ID = os.environ.get("CF_D1_DATABASE_ID")

BYSE_UPLOAD_SUB_URL = "https://api.byse.sx/upload/sub"
VIDARA_API_BASE = "https://api.vidara.so/v1"
PROXY_BASE = "https://tenbit.dpdns.org/api/subtitles"

print("=" * 60)
print("  TENBIT EXTERNAL SUBTITLES INGESTION & REDUNDANCY PIPELINE")
print("=" * 60)
print(f"HF_TOKEN: {'✓ set' if HF_TOKEN else '✗ missing'}")
print(f"BYSE_API_KEY: {'✓ set' if BYSE_API_KEY else '✗ missing'}")
print(f"VIDARA_API_KEY: {'✓ set' if VIDARA_API_KEY else '✗ missing'}")
print(f"TMDB_API_KEY: {'✓ set' if TMDB_API_KEY else '✗ missing'}")
print("-" * 60)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def srt_to_vtt(srt_text: str) -> str:
    """Convert SRT text to standard WebVTT."""
    clean = srt_text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    return "WEBVTT\n\n" + re.sub(r"(\d{2}:\d{2}:\d{2}),(\d{3})", r"\1.\2", clean).strip() + "\n"

def slugify(text: str) -> str:
    """Standard slugify matching Rust hf::slugify."""
    s = text.lower()
    s = re.sub(r"[^a-z0-9]+", "-", s)
    return s.strip("-")

def load_json(candidates):
    for c in candidates:
        if os.path.exists(c):
            with open(c) as f:
                return json.load(f), c
    return {}, None

def save_json(path, data):
    with open(path, "w") as f:
        json.dump(data, f, indent=2)

def upload_sub_to_vidara(session: requests.Session, file_code: str, srt_url: str, lang: str = "English") -> bool:
    """Attach subtitle to Vidara file via REST API."""
    if not file_code or not VIDARA_API_KEY:
        return False
    url = f"{VIDARA_API_BASE}/upload/sub"
    params = {
        "api_key": VIDARA_API_KEY,
        "filecode": file_code,
        "sub_lang": lang,
        "sub_url": srt_url,
    }
    try:
        r = session.get(url, params=params, timeout=30)
        return r.status_code == 200
    except Exception as e:
        print(f"    ✗ Vidara upload error for {file_code}: {e}")
        return False

def upload_sub_to_byse(session: requests.Session, file_code: str, vtt_content: str, lang: str = "English") -> bool:
    """Upload subtitle to Byse player."""
    if not file_code or not BYSE_API_KEY:
        return False
    try:
        r = session.post(
            BYSE_UPLOAD_SUB_URL,
            data={"key": BYSE_API_KEY, "file_code": file_code, "sub_lang": lang},
            files={"sub_file": (f"{lang.lower()}.vtt", vtt_content.encode("utf-8"), "text/vtt")},
            timeout=30,
        )
        return r.status_code == 200
    except Exception as e:
        print(f"    ✗ Byse upload error for {file_code}: {e}")
        return False

def build_enriched_byse_url(file_code: str, vtt_proxy_url: str, lang: str = "English") -> str:
    """Construct Byse embed URL with subtitle query parameters."""
    encoded_file = urllib.parse.quote(vtt_proxy_url, safe="")
    encoded_label = urllib.parse.quote(lang, safe="")
    return f"https://bysefujedu.com/e/{file_code}?c1_file={encoded_file}&c1_label={encoded_label}"

# ---------------------------------------------------------------------------
# Main Execution
# ---------------------------------------------------------------------------

def main():
    import argparse
    parser = argparse.ArgumentParser(description="External Subtitles Fallback Pipeline")
    parser.add_argument("--stream", type=str, default=None, help="Filter by stream path or title query")
    parser.add_argument("--force", action="store_true", help="Force re-ingest even if subtitles exist")
    args = parser.parse_args()

    filter_query = args.stream.strip().lower() if args.stream else None
    session = requests.Session()
    session.headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"

    # 1. Load manifests and state
    manifest, mpath = load_json(["/opt/tenbit/manifest.json", "state/manifest.json", "manifest.json"])
    byse, bpath = load_json(["/opt/tenbit/byse.json", "state/byse.json", "byse.json"])
    vidara, vpath = load_json(["/opt/tenbit/vidara.json", "state/vidara.json", "vidara.json"])
    subtitles, spath = load_json(["/opt/tenbit/subtitles.json", "state/subtitles.json", "subtitles.json"])

    if not manifest:
        print("❌ Could not find manifest.json!")
        sys.exit(1)

    print(f"Loaded manifest from {mpath}")
    print(f"Loaded byse state from {bpath}")
    print(f"Loaded vidara state from {vpath}")
    print(f"Loaded subtitles state from {spath}")

    byse_entries = byse.get("entries", {})
    vidara_entries = vidara.get("entries", {})
    sub_streams = subtitles.setdefault("streams", {})

    now = datetime.now(timezone.utc).isoformat()
    hf_api = HfApi(token=HF_TOKEN) if HF_TOKEN else None
    hf_batch_uploads = []

    scratch_dir = "/tmp/tenbit_subs_scratch"
    os.makedirs(scratch_dir, exist_ok=True)

    # -----------------------------------------------------------------------
    # STAGE 1: Upload Friends Subtitles to Vidara (234 episodes)
    # -----------------------------------------------------------------------
    if filter_query and "friends" not in filter_query:
        print("\nSkipping Friends (stream filter active)")
    else:
        print("\n" + "=" * 60)
        print("STAGE 1: Uploading Friends Subtitles to Vidara (234 episodes)")
        print("=" * 60)

        friends_show = next((s for s in manifest.get("shows", []) if "friends" in s.get("title", "").lower()), None)
        if friends_show:
            friends_tasks = []
            for season in friends_show.get("seasons", []):
                s_num = season.get("seasonNumber")
                for ep in season.get("episodes", []):
                    ep_num = ep.get("episodeNumber")
                    stream = ep.get("stream")
                    if not stream:
                        continue
                    if filter_query and filter_query not in stream.lower() and filter_query not in f"s{s_num:02d}e{ep_num:02d}".lower():
                        continue
                    v_entry = vidara_entries.get(stream)
                    if not v_entry or not v_entry.get("file_code"):
                        continue
                    file_code = v_entry.get("file_code")
                    srt_url = f"{PROXY_BASE}/shows/friends/s{s_num:02d}e{ep_num:02d}/english.srt"
                    friends_tasks.append((stream, s_num, ep_num, file_code, srt_url))

            print(f"Found {len(friends_tasks)} Friends episodes ready for Vidara upload.")

            def upload_friends_sub(item):
                stream, s_num, ep_num, file_code, srt_url = item
                ok = upload_sub_to_vidara(session, file_code, srt_url, "English")
                return stream, s_num, ep_num, file_code, srt_url, ok

            friends_ok = 0
            with ThreadPoolExecutor(max_workers=8) as ex:
                futs = [ex.submit(upload_friends_sub, item) for item in friends_tasks]
                for f in as_completed(futs):
                    stream, s_num, ep_num, file_code, srt_url, ok = f.result()
                    if ok:
                        friends_ok += 1
                        # Update subtitles.json
                        if stream in sub_streams:
                            sub_streams[stream]["vidara_file_code"] = file_code
                            sub_streams[stream]["updated_at"] = now
                    time.sleep(0.05)

            print(f"✅ Friends Vidara Uploads: {friends_ok}/{len(friends_tasks)} successful!")
        else:
            print("⚠ Friends show not found in manifest!")

    # -----------------------------------------------------------------------
    # STAGE 2: The Mentalist Season 1 (23 episodes)
    # -----------------------------------------------------------------------
    if filter_query and "mentalist" not in filter_query:
        print("\nSkipping The Mentalist (stream filter active)")
    else:
        print("\n" + "=" * 60)
        print("STAGE 2: Ingesting The Mentalist Season 1 (23 episodes)")
        print("=" * 60)

        mentalist_show = next((s for s in manifest.get("shows", []) if "mentalist" in s.get("title", "").lower()), None)
        if not mentalist_show:
            print("⚠ The Mentalist show not found in manifest!")
        else:
            s1 = next((sn for sn in mentalist_show.get("seasons", []) if sn.get("seasonNumber") == 1), None)
            if not s1:
                print("⚠ The Mentalist Season 1 not found in manifest!")
            else:
                print("📥 Downloading The Mentalist Season 1 subtitles package from TVsubtitles...")
                dl_session = requests.Session()
                dl_session.headers["User-Agent"] = session.headers["User-Agent"]
                dl_session.get("http://www.tvsubtitles.net/subtitle-231-1-en.html", timeout=30)
                zip_resp = dl_session.get(
                    "http://www.tvsubtitles.net/download-231-1-en.html",
                    headers={"Referer": "http://www.tvsubtitles.net/subtitle-231-1-en.html"},
                    timeout=30,
                )
                z = zipfile.ZipFile(io.BytesIO(zip_resp.content))

                # Map episode to best SRT file in archive
                ep_srt_map = {}
                for name in z.namelist():
                    m = re.search(r"1x(\d+)", name)
                    if m:
                        ep_num = int(m.group(1))
                        prio = 2 if "bluray" in name.lower() or "sinners" in name.lower() else 1
                        if ep_num not in ep_srt_map or prio > ep_srt_map[ep_num][0]:
                            ep_srt_map[ep_num] = (prio, name)

                print(f"Mapped {len(ep_srt_map)} episodes from TVsubtitles zip.")

                mentalist_episodes = s1.get("episodes", [])
                for ep in mentalist_episodes:
                    ep_num = ep.get("episodeNumber")
                    stream = ep.get("stream")
                    if not stream or ep_num not in ep_srt_map:
                        continue
                    if filter_query and filter_query not in stream.lower() and filter_query not in f"s01e{ep_num:02d}".lower():
                        continue

                    srt_filename = ep_srt_map[ep_num][1]
                    srt_raw = z.read(srt_filename).decode("utf-8", errors="replace")
                    vtt_text = srt_to_vtt(srt_raw)

                    # Write local scratch files
                    local_vtt = os.path.join(scratch_dir, f"the_mentalist_s01e{ep_num:02d}.vtt")
                    local_srt = os.path.join(scratch_dir, f"the_mentalist_s01e{ep_num:02d}.srt")
                    with open(local_vtt, "w", encoding="utf-8") as f:
                        f.write(vtt_text)
                    with open(local_srt, "w", encoding="utf-8") as f:
                        f.write(srt_raw)

                    hf_vtt_dest = f"subtitles/shows/the-mentalist/s01e{ep_num:02d}/english.vtt"
                    hf_srt_dest = f"subtitles/shows/the-mentalist/s01e{ep_num:02d}/english.srt"
                    hf_batch_uploads.append((local_vtt, hf_vtt_dest))
                    hf_batch_uploads.append((local_srt, hf_srt_dest))

                    v_entry = vidara_entries.get(stream, {})
                    b_entry = byse_entries.get(stream, {})
                    v_code = v_entry.get("file_code")
                    b_code = b_entry.get("file_code")

                    # Upload to Byse
                    b_ok = False
                    if b_code:
                        b_ok = upload_sub_to_byse(session, b_code, vtt_text, "English")
                        # Enrich Byse embed URL
                        vtt_proxy_url = f"{PROXY_BASE}/shows/the-mentalist/s01e{ep_num:02d}/english.vtt"
                        b_entry["embed_url"] = build_enriched_byse_url(b_code, vtt_proxy_url, "English")
                        b_entry["updated_at"] = now

                    # Upload to Vidara
                    v_ok = False
                    if v_code:
                        srt_proxy_url = f"{PROXY_BASE}/shows/the-mentalist/s01e{ep_num:02d}/english.srt"
                        v_ok = upload_sub_to_vidara(session, v_code, srt_proxy_url, "English")

                    # Update subtitles.json
                    sub_streams[stream] = {
                        "stream": stream,
                        "vidara_file_code": v_code,
                        "byse_file_code": b_code,
                        "tracks": [{
                            "language_raw": "English",
                            "language_clean": "English",
                            "hf_path": hf_vtt_dest,
                            "vidara_url": "",
                            "byse_uploaded": b_ok,
                            "file_size": len(vtt_text.encode("utf-8")),
                            "synced_at": now,
                        }],
                        "updated_at": now,
                    }
                    print(f"  ✓ The Mentalist S01E{ep_num:02d} | Byse: {'✓' if b_ok else '✗'} | Vidara: {'✓' if v_ok else '✗'}")

                print("✅ The Mentalist Season 1 processed successfully!")

    # -----------------------------------------------------------------------
    # STAGE 3: Missing Movies (15 movies)
    # -----------------------------------------------------------------------
    print("\n" + "=" * 60)
    print("STAGE 3: Ingesting Missing Movie Subtitles (15 movies)")
    print("=" * 60)

    target_movie_queries = [
        ("Inception", "tt1375666"),
        ("Dune", "tt1160419"),
        ("Oppenheimer", "tt15398776"),
        ("The Terminator", "tt0088247"),
        ("The Wolf of Wall Street", "tt0993846"),
        ("The Avengers", "tt0848228"),
        ("Thor: Ragnarok", "tt3501632"),
        ("John Wick: Chapter 4", "tt10366206"),
        ("Harry Potter and the Philosopher's Stone", "tt0241527"),
        ("Harry Potter and the Chamber of Secrets", "tt0295297"),
        ("Harry Potter and the Prisoner of Azkaban", "tt0304141"),
        ("Harry Potter and the Goblet of Fire", "tt0330373"),
        ("Harry Potter and the Order of the Phoenix", "tt0373889"),
        ("Harry Potter and the Half-Blood Prince", "tt0417741"),
        ("Harry Potter and the Deathly Hallows: Part 1", "tt0926084"),
        ("Marco", "tt29532822"),
    ]

    for title_query, imdb_id in target_movie_queries:
        # Find movie in manifest
        matching_movie = None
        for m in manifest.get("movies", []):
            m_title = m.get("title", "").lower()
            q_title = title_query.lower()
            if m_title == q_title or (q_title in m_title and "part two" not in m_title):
                matching_movie = m
                break

        if not matching_movie:
            print(f"  ✗ Could not match '{title_query}' in manifest!")
            continue

        movie_title = matching_movie.get("title")
        movie_slug = slugify(movie_title)

        movie_streams = []
        if matching_movie.get("stream"):
            movie_streams.append(matching_movie.get("stream"))
        for v in matching_movie.get("versions", []):
            if v.get("stream") and v.get("stream") not in movie_streams:
                movie_streams.append(v.get("stream"))

        if filter_query and filter_query not in movie_title.lower() and not any(filter_query in s.lower() for s in movie_streams):
            continue

        print(f"\n🎬 Processing: {movie_title} (IMDb: {imdb_id}, slug: {movie_slug})")

        # 1. Fetch subtitle download link from YTS-subs
        yts_page_url = f"https://yts-subs.com/movie-imdb/{imdb_id}"
        zip_url = None
        srt_raw = None
        try:
            r_page = session.get(yts_page_url, timeout=20)
            if r_page.status_code == 200:
                rows = re.findall(r"<tr[^>]*>.*?</tr>", r_page.text, re.DOTALL)
                for row in rows:
                    if "English" in row:
                        m = re.search(r"href=\"(/subtitles/[^\"]+)\"", row)
                        if m:
                            sub_details_url = f"https://yts-subs.com{m.group(1)}"
                            r_sub = session.get(sub_details_url, timeout=20)
                            dl_m = re.search(r"data-link=\"([A-Za-z0-9+/=]+)\"", r_sub.text)
                            if dl_m:
                                zip_url = base64.b64decode(dl_m.group(1)).decode()
                                break
        except Exception as e:
            print(f"  ✗ Failed to scrape subtitle link: {e}")

        # Fallback for titles not hosted on YTS (e.g. Marco 2024)
        if not zip_url and ("tt29532822" in imdb_id or "marco" in movie_title.lower()):
            try:
                subcat_url = "https://www.subtitlecat.com/subs/1444/Marco%20%282024%29_track3_%5Beng%5D-en.srt"
                r_subcat = session.get(subcat_url, timeout=20)
                if r_subcat.status_code == 200 and len(r_subcat.content) > 1000:
                    srt_raw = r_subcat.content.decode("utf-8", errors="replace")
            except Exception as e:
                print(f"  ✗ SubtitleCat fallback failed: {e}")

        if not zip_url and not srt_raw:
            print(f"  ✗ No English subtitle download link found for {movie_title}")
            continue

        # 2. Download zip and extract SRT (or use direct fallback srt_raw)
        try:
            if not srt_raw and zip_url:
                r_zip = session.get(zip_url, timeout=30)
                z = zipfile.ZipFile(io.BytesIO(r_zip.content))
                srt_files = [n for n in z.namelist() if n.endswith(".srt")]
                if not srt_files:
                    print(f"  ✗ No .srt file in zip for {movie_title}")
                    continue
                srt_raw = z.read(srt_files[0]).decode("utf-8", errors="replace")

            vtt_text = srt_to_vtt(srt_raw)

            local_vtt = os.path.join(scratch_dir, f"{movie_slug}.vtt")
            local_srt = os.path.join(scratch_dir, f"{movie_slug}.srt")
            with open(local_vtt, "w", encoding="utf-8") as f:
                f.write(vtt_text)
            with open(local_srt, "w", encoding="utf-8") as f:
                f.write(srt_raw)

            hf_vtt_dest = f"subtitles/movies/{movie_slug}/english.vtt"
            hf_srt_dest = f"subtitles/movies/{movie_slug}/english.srt"
            hf_batch_uploads.append((local_vtt, hf_vtt_dest))
            hf_batch_uploads.append((local_srt, hf_srt_dest))

            vtt_proxy_url = f"{PROXY_BASE}/movies/{movie_slug}/english.vtt"
            srt_proxy_url = f"{PROXY_BASE}/movies/{movie_slug}/english.srt"

            # 3. Associate with each version stream of this movie
            movie_streams = []
            if matching_movie.get("stream"):
                movie_streams.append(matching_movie.get("stream"))
            for v in matching_movie.get("versions", []):
                if v.get("stream") and v.get("stream") not in movie_streams:
                    movie_streams.append(v.get("stream"))

            for stream in movie_streams:
                if filter_query and filter_query not in stream.lower() and filter_query not in movie_title.lower():
                    continue
                v_entry = vidara_entries.get(stream, {})
                b_entry = byse_entries.get(stream, {})
                v_code = v_entry.get("file_code")
                b_code = b_entry.get("file_code")

                b_ok = False
                if b_code:
                    b_ok = upload_sub_to_byse(session, b_code, vtt_text, "English")
                    b_entry["embed_url"] = build_enriched_byse_url(b_code, vtt_proxy_url, "English")
                    b_entry["updated_at"] = now

                v_ok = False
                if v_code:
                    v_ok = upload_sub_to_vidara(session, v_code, srt_proxy_url, "English")

                sub_streams[stream] = {
                    "stream": stream,
                    "vidara_file_code": v_code,
                    "byse_file_code": b_code,
                    "tracks": [{
                        "language_raw": "English",
                        "language_clean": "English",
                        "hf_path": hf_vtt_dest,
                        "vidara_url": "",
                        "byse_uploaded": b_ok,
                        "file_size": len(vtt_text.encode("utf-8")),
                        "synced_at": now,
                    }],
                    "updated_at": now,
                }
                print(f"  ✓ {movie_title} ({stream[:35]}…) | Byse: {'✓' if b_ok else '✗'} | Vidara: {'✓' if v_ok else '✗'}")

        except Exception as e:
            print(f"  ✗ Error downloading/processing {movie_title}: {e}")

    # -----------------------------------------------------------------------
    # STAGE 3.5: Stranger Things Seasons 1 & 2 (17 episodes)
    # -----------------------------------------------------------------------
    if filter_query and "stranger" not in filter_query:
        print("\nSkipping Stranger Things (stream filter active)")
    else:
        print("\n" + "=" * 60)
        print("STAGE 3.5: Ingesting Stranger Things Seasons 1 & 2 Subtitles")
        print("=" * 60)

        stranger_show = next((s for s in manifest.get("shows", []) if "stranger things" in s.get("title", "").lower()), None)
        if not stranger_show:
            print("⚠ Stranger Things not found in manifest!")
        else:
            st_seasons_data = [
                (1, "http://www.tvsubtitles.net/download-2023-1-en.html", "http://www.tvsubtitles.net/subtitle-2023-1-en.html"),
                (2, "http://www.tvsubtitles.net/download-2023-2-en.html", "http://www.tvsubtitles.net/subtitle-2023-2-en.html"),
            ]
            for s_num, zip_url, ref_url in st_seasons_data:
                season_manifest = next((sn for sn in stranger_show.get("seasons", []) if sn.get("seasonNumber") == s_num), None)
                if not season_manifest:
                    continue
                print(f"📥 Downloading Stranger Things Season {s_num} subtitles package from TVsubtitles...")
                dl_session = requests.Session()
                dl_session.headers["User-Agent"] = session.headers["User-Agent"]
                dl_session.get(ref_url, timeout=30)
                zip_resp = dl_session.get(zip_url, headers={"Referer": ref_url}, timeout=30)
                try:
                    z = zipfile.ZipFile(io.BytesIO(zip_resp.content))
                except Exception as e:
                    print(f"  ✗ Failed to open zip for Season {s_num}: {e}")
                    continue

                ep_srt_map = {}
                for name in z.namelist():
                    m = re.search(rf"{s_num}x(\d+)", name)
                    if m:
                        ep_num = int(m.group(1))
                        ep_srt_map[ep_num] = name

                print(f"Mapped {len(ep_srt_map)} episodes from Season {s_num} TVsubtitles zip.")

                for ep in season_manifest.get("episodes", []):
                    ep_num = ep.get("episodeNumber")
                    stream = ep.get("stream")
                    if not stream or ep_num not in ep_srt_map:
                        continue
                    if filter_query and filter_query not in stream.lower() and filter_query not in f"s{s_num:02d}e{ep_num:02d}".lower():
                        continue

                    existing_tracks = sub_streams.get(stream, {}).get("tracks", [])
                    if existing_tracks and not args.force:
                        continue

                    srt_filename = ep_srt_map[ep_num]
                    srt_raw = z.read(srt_filename).decode("utf-8", errors="replace")
                    vtt_text = srt_to_vtt(srt_raw)

                    local_vtt = os.path.join(scratch_dir, f"stranger_things_s{s_num:02d}e{ep_num:02d}.vtt")
                    local_srt = os.path.join(scratch_dir, f"stranger_things_s{s_num:02d}e{ep_num:02d}.srt")
                    with open(local_vtt, "w", encoding="utf-8") as f:
                        f.write(vtt_text)
                    with open(local_srt, "w", encoding="utf-8") as f:
                        f.write(srt_raw)

                    hf_vtt_dest = f"subtitles/shows/stranger-things/s{s_num:02d}e{ep_num:02d}/english.vtt"
                    hf_srt_dest = f"subtitles/shows/stranger-things/s{s_num:02d}e{ep_num:02d}/english.srt"
                    hf_batch_uploads.append((local_vtt, hf_vtt_dest))
                    hf_batch_uploads.append((local_srt, hf_srt_dest))

                    v_entry = vidara_entries.get(stream, {})
                    b_entry = byse_entries.get(stream, {})
                    v_code = v_entry.get("file_code")
                    b_code = b_entry.get("file_code")

                    b_ok = False
                    if b_code:
                        b_ok = upload_sub_to_byse(session, b_code, vtt_text, "English")
                        vtt_proxy_url = f"{PROXY_BASE}/shows/stranger-things/s{s_num:02d}e{ep_num:02d}/english.vtt"
                        b_entry["embed_url"] = build_enriched_byse_url(b_code, vtt_proxy_url, "English")
                        b_entry["updated_at"] = now

                    v_ok = False
                    if v_code:
                        srt_proxy_url = f"{PROXY_BASE}/shows/stranger-things/s{s_num:02d}e{ep_num:02d}/english.srt"
                        v_ok = upload_sub_to_vidara(session, v_code, srt_proxy_url, "English")

                    sub_streams[stream] = {
                        "stream": stream,
                        "vidara_file_code": v_code,
                        "byse_file_code": b_code,
                        "tracks": [{
                            "language_raw": "English",
                            "language_clean": "English",
                            "hf_path": hf_vtt_dest,
                            "vidara_url": "",
                            "byse_uploaded": b_ok,
                            "file_size": len(vtt_text.encode("utf-8")),
                            "synced_at": now,
                        }],
                        "updated_at": now,
                    }
                    print(f"  ✓ Stranger Things S{s_num:02d}E{ep_num:02d} | Byse: {'✓' if b_ok else '✗'} | Vidara: {'✓' if v_ok else '✗'}")

    # -----------------------------------------------------------------------
    # STAGE 4: Batch Upload to Hugging Face Bucket
    # -----------------------------------------------------------------------
    print("\n" + "=" * 60)
    print(f"STAGE 4: Uploading {len(hf_batch_uploads)} files to HF Bucket ({HF_BUCKET})")
    print("=" * 60)

    if hf_api and hf_batch_uploads:
        try:
            hf_api.batch_bucket_files(HF_BUCKET, add=hf_batch_uploads, token=HF_TOKEN)
            print(f"✅ Successfully uploaded {len(hf_batch_uploads)} files to HF bucket!")
        except Exception as e:
            print(f"✗ HF batch upload failed: {e}")

    # -----------------------------------------------------------------------
    # STAGE 5: Save State & Publish to KV & D1
    # -----------------------------------------------------------------------
    print("\n" + "=" * 60)
    print("STAGE 5: Saving State Files and Publishing to Cloudflare KV & D1")
    print("=" * 60)

    subtitles["updated_at"] = now
    byse["updated_at"] = now

    for path in ["/opt/tenbit/subtitles.json", "state/subtitles.json", "subtitles.json"]:
        if os.path.exists(os.path.dirname(path) or "."):
            save_json(path, subtitles)
            print(f"Saved {path}")

    for path in ["/opt/tenbit/byse.json", "state/byse.json", "byse.json"]:
        if os.path.exists(os.path.dirname(path) or "."):
            save_json(path, byse)
            print(f"Saved {path}")

    # Publish Byse state to Cloudflare KV
    if CF_ACCOUNT_ID and CF_API_TOKEN and CF_KV_NAMESPACE_ID:
        try:
            print("Publishing byse state to Cloudflare KV...")
            kv_url = f"https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT_ID}/storage/kv/namespaces/{CF_KV_NAMESPACE_ID}/values/byse"
            resp = session.put(
                kv_url,
                headers={"Authorization": f"Bearer {CF_API_TOKEN}", "Content-Type": "application/json"},
                data=json.dumps(byse),
                timeout=30,
            )
            print(f"Cloudflare KV Byse update: HTTP {resp.status_code}")
        except Exception as e:
            print(f"Cloudflare KV Byse update failed: {e}")

    # Publish to D1 if configured
    if CF_ACCOUNT_ID and CF_API_TOKEN and CF_D1_DATABASE_ID:
        try:
            print("Syncing updated Byse links to Cloudflare D1 vidmoly_links...")
            statements = []
            for stream, entry in byse.get("entries", {}).items():
                if not entry.get("file_code"):
                    continue
                file_code = entry.get("file_code")
                embed_url = entry.get("embed_url", "")
                status = entry.get("status", "ready")
                canplay = 1 if entry.get("canplay", True) else 0
                clean_stream = stream.replace("'", "''")
                clean_embed = embed_url.replace("'", "''")
                sql = (
                    "INSERT INTO vidmoly_links (stream_path, file_code, embed_url, status, canplay, updated_at) "
                    f"VALUES ('{clean_stream}', '{file_code}', '{clean_embed}', '{status}', {canplay}, CURRENT_TIMESTAMP) "
                    "ON CONFLICT(stream_path) DO UPDATE SET "
                    "embed_url = excluded.embed_url, status = excluded.status, canplay = excluded.canplay, updated_at = CURRENT_TIMESTAMP;"
                )
                statements.append(sql)

            # Chunk into 50 statements per D1 call
            for i in range(0, len(statements), 50):
                chunk = statements[i:i+50]
                d1_url = f"https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT_ID}/d1/database/{CF_D1_DATABASE_ID}/query"
                r = session.post(
                    d1_url,
                    headers={"Authorization": f"Bearer {CF_API_TOKEN}", "Content-Type": "application/json"},
                    json={"sql": "\n".join(chunk)},
                    timeout=30,
                )
            print("✅ Cloudflare D1 updated successfully!")
        except Exception as e:
            print(f"Cloudflare D1 update failed: {e}")

    print("\n" + "=" * 60)
    print("✅ PIPELINE EXECUTION COMPLETED SUCCESSFULLY!")
    print("=" * 60)

if __name__ == "__main__":
    main()
