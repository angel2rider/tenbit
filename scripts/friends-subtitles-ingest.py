#!/usr/bin/env python3
"""
Friends Subtitles Ingest Pipeline
- Scrape tvsubtitles.net for English SRT downloads across all 10 seasons
- Download ZIP directly via subtitle-{id}.html referer session
- Extract SRT, convert to WebVTT
- Upload VTT to Hugging Face bucket
- Upload VTT to Byse via /upload/sub API
- Update subtitles.json on VPS / output subtitles_patch.json
"""

import os, re, io, json, zipfile, time, sys, subprocess
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import requests
from huggingface_hub import HfApi

# --- Config & Environment ---
TVSUBTITLES_SHOW_ID = 65  # Friends on tvsubtitles.net
SEASONS = range(1, 11)
BYSE_UPLOAD_SUB_URL = "https://api.byse.sx/upload/sub"


def load_env_file(path: str):
    """Load key-value pairs from .env file into os.environ if not already set."""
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


for env_path in ["/opt/tenbit/.env", ".env", "state/.env"]:
    load_env_file(env_path)

HF_TOKEN = os.environ.get("HF_TOKEN")
HF_BUCKET = os.environ.get("HF_BUCKET")
BYSE_API_KEY = os.environ.get("BYSE_API_KEY")

if not HF_TOKEN or not HF_BUCKET or not BYSE_API_KEY:
    print(f"[FAIL] Missing required environment variables:")
    print(f"   HF_TOKEN: {'set' if HF_TOKEN else 'MISSING'}")
    print(f"   HF_BUCKET: {'set' if HF_BUCKET else 'MISSING'}")
    print(f"   BYSE_API_KEY: {'set' if BYSE_API_KEY else 'MISSING'}")
    sys.exit(1)


# --- Helpers ---

def srt_to_vtt(srt_text: str) -> str:
    """Convert SRT content to WebVTT."""
    clean = srt_text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    vtt = "WEBVTT\n\n" + re.sub(r"(\d{2}:\d{2}:\d{2}),(\d{3})", r"\1.\2", clean).strip() + "\n"
    return vtt


def load_manifest_and_byse():
    """Load manifest.json and byse.json from VPS or repo checkout."""
    manifest = {}
    byse_entries = {}

    for mpath in ["/opt/tenbit/manifest.json", "state/manifest.json", "apps/tenbit-cli/manifest.json"]:
        if os.path.exists(mpath):
            manifest = json.load(open(mpath))
            print(f"Loaded manifest from {mpath}")
            break

    for bpath in ["/opt/tenbit/byse.json", "state/byse.json"]:
        if os.path.exists(bpath):
            data = json.load(open(bpath))
            byse_entries = data.get("entries", {})
            print(f"Loaded Byse state from {bpath}")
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
    session.headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

    manifest, byse_entries = load_manifest_and_byse()
    if not manifest:
        print("⚠ No manifest.json found, will skip stream matching")
    else:
        print(f"[OK] Loaded manifest with {len(manifest.get('shows', []))} shows")

    if byse_entries:
        print(f"[OK] Loaded {len(byse_entries)} Byse entries")

    # 1. Discover all subtitle IDs for Friends across seasons 1-10
    print("\n[UPLOAD] Scraping tvsubtitles.net for Friends English subtitles...")
    sub_tasks = []  # (season, reported_ep, sub_id)
    for season in SEASONS:
        url = f"http://www.tvsubtitles.net/tvshow-{TVSUBTITLES_SHOW_ID}-{season}.html"
        try:
            resp = session.get(url, timeout=30)
            html = resp.content.decode("latin1", errors="replace")
            rows = re.findall(
                rf"<td>{season}x(\d+)</td>.*?<a href=\"subtitle-(\d+)\.html\"><img src=\"images/flags/en\.gif\"",
                html, re.DOTALL
            )
            season_items = [(season, int(ep), sid) for ep, sid in rows]
            # S04E23 quirk: tvsubtitles skipped 322093 in the HTML table, but it exists
            if season == 4:
                existing_sids = {sid for _, _, sid in season_items}
                if "322093" not in existing_sids:
                    season_items.append((4, 23, "322093"))
            print(f"  Season {season:02d}: {len(season_items)} subtitle entries found")
            sub_tasks.extend(season_items)
            time.sleep(0.2)
        except Exception as e:
            print(f"  ✗ Season {season:02d} scrape failed: {e}")

    print(f"\n[OK] Total subtitle download tasks: {len(sub_tasks)}")

    # 2. Download ZIPs, extract SRT, convert to VTT
    print("\n[DOWNLOAD] Downloading and converting subtitles...")
    os.makedirs("vtt_output", exist_ok=True)
    results = []  # (season, ep, vtt_path, stream, byse_code)

    def download_and_convert(task):
        season, reported_ep, sub_id = task
        # Must visit subtitle info page first to establish referer/cookie
        info_url = f"http://www.tvsubtitles.net/subtitle-{sub_id}.html"
        dl_url = f"http://www.tvsubtitles.net/download-{sub_id}.html"

        worker_session = requests.Session()
        worker_session.headers["User-Agent"] = session.headers["User-Agent"]
        try:
            worker_session.get(info_url, timeout=30)
            dl_resp = worker_session.get(dl_url, headers={"Referer": info_url}, timeout=30)
            if not dl_resp.content.startswith(b"PK"):
                print(f"  ✗ S{season:02d} sub_id {sub_id}: not a valid zip")
                return None

            z = zipfile.ZipFile(io.BytesIO(dl_resp.content))
            srt_files = [n for n in z.namelist() if n.endswith(".srt")]
            if not srt_files:
                print(f"  ✗ S{season:02d} sub_id {sub_id}: no srt file in zip")
                return None

            srt_name = srt_files[0]
            # Detect actual season & episode from SRT filename if possible
            match = re.search(r"(\d+)x(\d+)", srt_name)
            if match:
                actual_season = int(match.group(1))
                actual_ep = int(match.group(2))
            else:
                actual_season = season
                actual_ep = reported_ep

            srt_text = z.read(srt_name).decode("utf-8", errors="replace")
            vtt_text = srt_to_vtt(srt_text)

            vtt_path = f"vtt_output/friends_s{actual_season:02d}e{actual_ep:02d}.vtt"
            with open(vtt_path, "w", encoding="utf-8") as f:
                f.write(vtt_text)

            stream, byse_code = find_stream_and_byse_code(manifest, byse_entries, actual_season, actual_ep)
            return (actual_season, actual_ep, vtt_path, stream, byse_code)
        except Exception as e:
            print(f"  ✗ Error downloading S{season:02d} sub_id {sub_id}: {e}")
            return None

    with ThreadPoolExecutor(max_workers=6) as ex:
        futures = [ex.submit(download_and_convert, t) for t in sub_tasks]
        for f in as_completed(futures):
            res = f.result()
            if res:
                results.append(res)

    # Deduplicate results by (season, episode)
    dedup = {}
    for r in results:
        dedup[(r[0], r[1])] = r
    final_results = sorted(dedup.values(), key=lambda x: (x[0], x[1]))
    print(f"\n[OK] Converted {len(final_results)} unique VTT files for Friends!")

    # 3. Upload to Hugging Face bucket
    print("\n[CLOUD]️  Uploading to Hugging Face bucket...")
    api = HfApi(token=HF_TOKEN)
    adds = []
    for season, ep, vtt_path, stream, byse_code in final_results:
        hf_dest = f"subtitles/shows/friends/s{season:02d}e{ep:02d}/english.vtt"
        adds.append((vtt_path, hf_dest))

    if adds:
        try:
            api.batch_bucket_files(HF_BUCKET, add=adds, token=HF_TOKEN)
            print(f"  [OK] Uploaded {len(adds)} files to HF bucket: {HF_BUCKET}")
        except Exception as e:
            print(f"  ✗ HF batch upload failed: {e}")

    # 4. Upload to Byse
    print("\n[MEDIA] Uploading subtitles to Byse...")
    byse_ok = 0
    byse_fail = 0
    byse_skip = 0

    for season, ep, vtt_path, stream, byse_code in final_results:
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

        time.sleep(0.1)  # courteous rate limit

    print(f"  [OK] Byse: {byse_ok} uploaded, {byse_fail} failed, {byse_skip} skipped")

    # 5. Generate patch and update subtitles.json
    print("\n[WRITE] Updating subtitles state...")
    now = datetime.now(timezone.utc).isoformat()
    patch = {"streams": {}, "updated_at": now}

    for season, ep, vtt_path, stream, byse_code in final_results:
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

    # If running on the VPS, merge directly into /opt/tenbit/subtitles.json
    vps_subtitles_path = "/opt/tenbit/subtitles.json"
    if os.path.exists(vps_subtitles_path):
        try:
            state = json.load(open(vps_subtitles_path))
            state.setdefault("streams", {}).update(patch["streams"])
            state["updated_at"] = now
            with open(vps_subtitles_path, "w") as f:
                json.dump(state, f, indent=2)
            print(f"  [OK] Merged {len(patch['streams'])} streams into {vps_subtitles_path}")

            # Run enrich-byse
            tenbit_bin = "/opt/tenbit/tenbit"
            if os.path.exists(tenbit_bin):
                print("  [SYNC] Running tenbit subtitles enrich-byse...")
                subprocess.run([tenbit_bin, "subtitles", "enrich-byse"], check=True)
                print("  [OK] Enriched Byse embed URLs with subtitles!")
        except Exception as e:
            print(f"  ✗ Failed merging state on VPS: {e}")

    print(f"\n[COMPLETE] Friends subtitle ingest complete!")
    print(f"   Total VTT files: {len(final_results)}")
    print(f"   HF uploads: {len(adds)}")
    print(f"   Byse uploads: {byse_ok}")
    print(f"   Streams updated: {len(patch['streams'])}")


if __name__ == "__main__":
    main()
