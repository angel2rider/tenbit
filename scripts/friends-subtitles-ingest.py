#!/usr/bin/env python3
"""
Friends Subtitles Ingest Pipeline
- Scrape tvsubtitles.net for English SRT download links (all 10 seasons)
- Download ZIP, extract SRT, convert to VTT
- Upload VTT to Hugging Face bucket
- Upload VTT to Byse via /upload/sub API
- Output subtitles_patch.json for merging into subtitles.json on VPS
"""

import os, re, io, json, zipfile, time, sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import requests
from huggingface_hub import HfApi

# --- Config ---
TVSUBTITLES_SHOW_ID = 65  # Friends on tvsubtitles.net
SEASONS = range(1, 11)
HF_TOKEN = os.environ["HF_TOKEN"]
HF_BUCKET = os.environ["HF_BUCKET"]
BYSE_API_KEY = os.environ["BYSE_API_KEY"]
BYSE_UPLOAD_SUB_URL = "https://api.byse.sx/upload/sub"
MANIFEST_PATH = "state/manifest.json"
BYSE_STATE_PATH = "state/byse.json"

# --- Helpers ---

def srt_to_vtt(srt_text: str) -> str:
    """Convert SRT content to WebVTT."""
    clean = srt_text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    vtt = "WEBVTT\n\n" + re.sub(r"(\d{2}:\d{2}:\d{2}),(\d{3})", r"\1.\2", clean).strip() + "\n"
    return vtt


def scrape_season_links(session: requests.Session, season: int) -> list:
    """Scrape tvsubtitles.net season page for English subtitle download URLs.
    Returns list of (episode_number, direct_zip_url) tuples."""
    url = f"http://www.tvsubtitles.net/tvshow-{TVSUBTITLES_SHOW_ID}-{season}.html"
    html = session.get(url, timeout=30).content.decode("latin1")

    # Find English subtitle page IDs
    rows = re.findall(
        rf"<td>{season}x(\d+)</td>.*?<a href=\"subtitle-(\d+)\.html\"><img src=\"images/flags/en\.gif\"",
        html, re.DOTALL
    )

    results = []
    for ep_str, sub_id in rows:
        ep = int(ep_str)
        try:
            # Get subtitle info page
            sub_page = session.get(
                f"http://www.tvsubtitles.net/subtitle-{sub_id}.html", timeout=30
            ).content.decode("latin1")
            dl_match = re.search(r'href="download-(\d+)\.html"', sub_page)
            if not dl_match:
                continue
            dl_id = dl_match.group(1)

            # Get download page with JS-obfuscated file path
            dl_page = session.get(
                f"http://www.tvsubtitles.net/download-{dl_id}.html", timeout=30
            ).content.decode("latin1")

            file_match = re.search(
                r"var s1= '([^']+)';\s*document\.all\.timeNumer\.innerHTML = [^;]+;\s*"
                r"clearInterval\(timer\);\s*"
                r"var s2= '([^']+)';\s*var s3= '([^']+)';\s*var s4= '([^']+)';",
                dl_page
            )
            if file_match:
                rel_path = "".join(file_match.groups())
                results.append((ep, f"http://www.tvsubtitles.net/{rel_path}"))
        except Exception as e:
            print(f"  ⚠ S{season:02d}E{ep:02d}: scrape error: {e}")
    return results


def load_manifest_and_byse():
    """Load manifest.json and byse.json from the repo checkout."""
    manifest = {}
    byse_entries = {}

    for mpath in [MANIFEST_PATH, "apps/tenbit-cli/manifest.json"]:
        if os.path.exists(mpath):
            manifest = json.load(open(mpath))
            break

    for bpath in [BYSE_STATE_PATH, "state/byse.json"]:
        if os.path.exists(bpath):
            data = json.load(open(bpath))
            byse_entries = data.get("entries", {})
            break

    return manifest, byse_entries


def find_stream_and_byse_code(manifest, byse_entries, season: int, episode: int):
    """Find the stream path and Byse file_code for a Friends episode."""
    for show in manifest.get("shows", []):
        if "friends" not in show.get("title", "").lower():
            continue
        for sn in show.get("seasons", []):
            if sn["seasonNumber"] != season:
                continue
            for ep in sn["episodes"]:
                if ep["episodeNumber"] == episode:
                    stream = ep["stream"]
                    byse = byse_entries.get(stream, {})
                    return stream, byse.get("file_code")
    return None, None


# --- Main ---

def main():
    session = requests.Session()
    session.headers["User-Agent"] = "Mozilla/5.0 (compatible; Tenbit/1.0)"

    manifest, byse_entries = load_manifest_and_byse()
    if not manifest:
        print("⚠ No manifest.json found, will skip stream matching")
    else:
        print(f"✅ Loaded manifest with {len(manifest.get('shows', []))} shows")

    if byse_entries:
        print(f"✅ Loaded {len(byse_entries)} Byse entries")

    # 1. Scrape all download links
    print("\n📡 Scraping tvsubtitles.net for Friends English subtitles...")
    all_links = {}  # (season, episode) -> url
    for season in SEASONS:
        links = scrape_season_links(session, season)
        for ep, url in links:
            all_links[(season, ep)] = url
        print(f"  Season {season}: {len(links)} episodes")
        time.sleep(0.3)  # be polite

    print(f"\n✅ Total download links: {len(all_links)}")

    # 2. Download, extract, convert
    print("\n📥 Downloading and converting subtitles...")
    os.makedirs("vtt_output", exist_ok=True)

    results = []  # (season, ep, vtt_path, stream, byse_code)

    def process_episode(season, ep, zip_url):
        try:
            resp = session.get(zip_url, timeout=30)
            resp.raise_for_status()
            z = zipfile.ZipFile(io.BytesIO(resp.content))
            srt_files = [n for n in z.namelist() if n.endswith(".srt")]
            if not srt_files:
                return None
            srt_text = z.read(srt_files[0]).decode("utf-8", errors="replace")
            vtt_text = srt_to_vtt(srt_text)

            vtt_path = f"vtt_output/friends_s{season:02d}e{ep:02d}.vtt"
            with open(vtt_path, "w", encoding="utf-8") as f:
                f.write(vtt_text)

            stream, byse_code = find_stream_and_byse_code(manifest, byse_entries, season, ep)
            return (season, ep, vtt_path, stream, byse_code)
        except Exception as e:
            print(f"  ✗ S{season:02d}E{ep:02d}: {e}")
            return None

    with ThreadPoolExecutor(max_workers=8) as ex:
        futures = {
            ex.submit(process_episode, s, e, url): (s, e)
            for (s, e), url in all_links.items()
        }
        for future in as_completed(futures):
            result = future.result()
            if result:
                results.append(result)

    results.sort()
    print(f"\n✅ Converted {len(results)} VTT files")

    # 3. Upload to HF bucket
    print("\n☁️  Uploading to Hugging Face bucket...")
    api = HfApi(token=HF_TOKEN)
    adds = []
    for season, ep, vtt_path, stream, byse_code in results:
        hf_dest = f"subtitles/shows/friends/s{season:02d}e{ep:02d}/english.vtt"
        adds.append((vtt_path, hf_dest))

    if adds:
        api.batch_bucket_files(HF_BUCKET, add=adds, token=HF_TOKEN)
        print(f"  ✅ Uploaded {len(adds)} files to HF bucket")

    # 4. Upload to Byse
    print("\n🎬 Uploading subtitles to Byse...")
    byse_ok = 0
    byse_fail = 0
    byse_skip = 0

    for season, ep, vtt_path, stream, byse_code in results:
        if not byse_code:
            byse_skip += 1
            continue
        try:
            with open(vtt_path, "rb") as f:
                vtt_bytes = f.read()
            resp = requests.post(
                BYSE_UPLOAD_SUB_URL,
                data={"key": BYSE_API_KEY, "file_code": byse_code, "sub_lang": "English"},
                files={"sub_file": ("english.vtt", vtt_bytes, "text/vtt")},
                timeout=30,
            )
            body = resp.json()
            if body.get("status") == 200:
                byse_ok += 1
            else:
                byse_fail += 1
                print(f"  ✗ S{season:02d}E{ep:02d} Byse: {body.get('msg')}")
        except Exception as e:
            byse_fail += 1
            print(f"  ✗ S{season:02d}E{ep:02d} Byse error: {e}")

        time.sleep(0.1)  # rate limit

    print(f"  ✅ Byse: {byse_ok} uploaded, {byse_fail} failed, {byse_skip} skipped (no file_code)")

    # 5. Generate subtitles_patch.json
    print("\n📝 Generating subtitles_patch.json...")
    now = datetime.now(timezone.utc).isoformat()
    patch = {"streams": {}, "updated_at": now}

    for season, ep, vtt_path, stream, byse_code in results:
        if not stream:
            continue
        hf_dest = f"subtitles/shows/friends/s{season:02d}e{ep:02d}/english.vtt"
        file_size = os.path.getsize(vtt_path)

        patch["streams"][stream] = {
            "stream": stream,
            "vidara_file_code": None,
            "byse_file_code": byse_code,
            "tracks": [{
                "language_raw": "English",
                "language_clean": "English",
                "hf_path": hf_dest,
                "vidara_url": "",
                "byse_uploaded": byse_code is not None and byse_code != "",
                "file_size": file_size,
                "synced_at": now,
            }],
            "updated_at": now,
        }

    with open("subtitles_patch.json", "w") as f:
        json.dump(patch, f, indent=2)

    print(f"  ✅ Patch contains {len(patch['streams'])} streams")
    print(f"\n🎉 Friends subtitle ingest complete!")
    print(f"   VTT files: {len(results)}")
    print(f"   HF uploads: {len(adds)}")
    print(f"   Byse uploads: {byse_ok}")
    print(f"   Patch streams: {len(patch['streams'])}")


if __name__ == "__main__":
    main()
