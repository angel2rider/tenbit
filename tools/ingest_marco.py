#!/usr/bin/env python3
"""
Ingest English subtitles for Marco (2024):
1. Convert SRT to WebVTT
2. Upload to Hugging Face bucket (Angelrider/test)
3. Upload to Byse (file_code: q9d3nfmtpsan)
4. Upload to Vidara (file_code: df35fa648a6c)
5. Update subtitles.json, byse.json, and Cloudflare KV & D1
"""

import os, sys, re, io, json, time, urllib.parse
from datetime import datetime, timezone
import requests
from huggingface_hub import HfApi

def load_env(path):
    if not os.path.exists(path):
        return
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip().strip("\"'")
            if k not in os.environ:
                os.environ[k] = v

for p in ["/opt/tenbit/.env", ".env", "state/.env"]:
    load_env(p)

HF_TOKEN = os.environ.get("HF_TOKEN")
HF_BUCKET = os.environ.get("HF_BUCKET", "Angelrider/test")
BYSE_API_KEY = os.environ.get("BYSE_API_KEY")
VIDARA_API_KEY = os.environ.get("VIDARA_API_KEY")
CF_ACCOUNT_ID = os.environ.get("CF_ACCOUNT_ID")
CF_API_TOKEN = os.environ.get("CF_API_TOKEN")
CF_KV_NAMESPACE_ID = os.environ.get("CF_KV_NAMESPACE_ID")
CF_D1_DATABASE_ID = os.environ.get("CF_D1_DATABASE_ID")

STREAM = "Marco.2024.HQ.1080p.Hindi.WEB-DL.DD5.1.x264-HDHub4u.Tv.mkv"
VIDARA_FILE_CODE = "df35fa648a6c"
BYSE_FILE_CODE = "q9d3nfmtpsan"
PROXY_BASE = "https://tenbit.dpdns.org/api/subtitles"

def srt_to_vtt(srt_text: str) -> str:
    clean = srt_text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    return "WEBVTT\n\n" + re.sub(r"(\d{2}:\d{2}:\d{2}),(\d{3})", r"\1.\2", clean).strip() + "\n"

def main():
    srt_path = "/tmp/marco.srt"
    if not os.path.exists(srt_path):
        print(f"Error: {srt_path} not found")
        sys.exit(1)

    with open(srt_path, "r", encoding="utf-8", errors="replace") as f:
        srt_text = f.read()

    vtt_text = srt_to_vtt(srt_text)
    vtt_path = "/tmp/marco.vtt"
    with open(vtt_path, "w", encoding="utf-8") as f:
        f.write(vtt_text)

    now = datetime.now(timezone.utc).isoformat()
    session = requests.Session()
    session.headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"

    # 1. Upload to Hugging Face
    print("1. Uploading to Hugging Face Bucket...")
    hf_api = HfApi()
    hf_vtt_dest = "subtitles/movies/marco/english.vtt"
    hf_srt_dest = "subtitles/movies/marco/english.srt"

    try:
        hf_api.batch_bucket_files(
            HF_BUCKET,
            add=[(vtt_path, hf_vtt_dest), (srt_path, hf_srt_dest)],
            token=HF_TOKEN,
        )
        print("   ✓ Uploaded to HF bucket!")
    except Exception as e:
        print(f"   Notice / error during HF upload: {e}")

    vtt_proxy_url = f"{PROXY_BASE}/movies/marco/english.vtt"
    srt_proxy_url = f"{PROXY_BASE}/movies/marco/english.srt"

    # 2. Upload to Byse
    print("2. Uploading to Byse...")
    b_ok = False
    try:
        r = session.post(
            "https://api.byse.sx/upload/sub",
            data={"key": BYSE_API_KEY, "file_code": BYSE_FILE_CODE, "sub_lang": "English"},
            files={"sub_file": ("english.vtt", vtt_text.encode("utf-8"), "text/vtt")},
            timeout=30,
        )
        b_ok = r.status_code == 200
        print(f"   ✓ Byse upload response: HTTP {r.status_code} ({r.text[:100]})")
    except Exception as e:
        print(f"   ✗ Byse upload failed: {e}")

    # 3. Upload to Vidara
    print("3. Uploading to Vidara...")
    v_ok = False
    try:
        r = session.get(
            "https://api.vidara.so/v1/upload/sub",
            params={
                "api_key": VIDARA_API_KEY,
                "filecode": VIDARA_FILE_CODE,
                "sub_lang": "English",
                "sub_url": srt_proxy_url,
            },
            timeout=30,
        )
        v_ok = r.status_code == 200
        print(f"   ✓ Vidara upload response: HTTP {r.status_code} ({r.text[:100]})")
    except Exception as e:
        print(f"   ✗ Vidara upload failed: {e}")

    # 4. Update subtitles.json
    print("4. Updating subtitles.json...")
    for spath in ["/opt/tenbit/subtitles.json", "state/subtitles.json", "subtitles.json"]:
        if os.path.exists(spath):
            with open(spath) as f:
                sdata = json.load(f)
            streams = sdata.setdefault("streams", {})
            streams[STREAM] = {
                "stream": STREAM,
                "vidara_file_code": VIDARA_FILE_CODE,
                "byse_file_code": BYSE_FILE_CODE,
                "tracks": [
                    {
                        "language_raw": "English",
                        "language_clean": "English",
                        "hf_path": hf_vtt_dest,
                        "vidara_url": "",
                        "byse_uploaded": b_ok,
                        "file_size": len(vtt_text.encode("utf-8")),
                        "synced_at": now,
                    }
                ],
                "updated_at": now,
            }
            sdata["updated_at"] = now
            with open(spath, "w") as f:
                json.dump(sdata, f, indent=2)
            print(f"   ✓ Updated {spath}")

    # 5. Update byse.json
    print("5. Updating byse.json...")
    enriched_byse_url = f"https://bysefujedu.com/e/{BYSE_FILE_CODE}?c1_file={urllib.parse.quote(vtt_proxy_url, safe='')}&c1_label=English"
    byse_full = None
    for bpath in ["/opt/tenbit/byse.json", "state/byse.json", "byse.json"]:
        if os.path.exists(bpath):
            with open(bpath) as f:
                bdata = json.load(f)
            entries = bdata.setdefault("entries", {})
            entry = entries.setdefault(STREAM, {
                "file_code": BYSE_FILE_CODE,
                "status": "ready",
                "canplay": True,
            })
            entry["embed_url"] = enriched_byse_url
            entry["updated_at"] = now
            bdata["updated_at"] = now
            byse_full = bdata
            with open(bpath, "w") as f:
                json.dump(bdata, f, indent=2)
            print(f"   ✓ Updated {bpath}")

    # 6. Publish to Cloudflare KV & D1
    if CF_ACCOUNT_ID and CF_API_TOKEN and CF_KV_NAMESPACE_ID and byse_full:
        print("6. Publishing to Cloudflare KV...")
        try:
            kv_url = f"https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT_ID}/storage/kv/namespaces/{CF_KV_NAMESPACE_ID}/values/byse"
            r = session.put(
                kv_url,
                headers={"Authorization": f"Bearer {CF_API_TOKEN}", "Content-Type": "application/json"},
                data=json.dumps(byse_full),
                timeout=30,
            )
            print(f"   ✓ KV update HTTP {r.status_code}")
        except Exception as e:
            print(f"   ✗ KV update failed: {e}")

    if CF_ACCOUNT_ID and CF_API_TOKEN and CF_D1_DATABASE_ID:
        print("7. Publishing to Cloudflare D1...")
        try:
            clean_stream = STREAM.replace("'", "''")
            clean_embed = enriched_byse_url.replace("'", "''")
            sql = (
                "INSERT INTO vidmoly_links (stream_path, file_code, embed_url, status, canplay, updated_at) "
                f"VALUES ('{clean_stream}', '{BYSE_FILE_CODE}', '{clean_embed}', 'ready', 1, CURRENT_TIMESTAMP) "
                "ON CONFLICT(stream_path) DO UPDATE SET "
                "embed_url = excluded.embed_url, status = excluded.status, canplay = excluded.canplay, updated_at = CURRENT_TIMESTAMP;"
            )
            d1_url = f"https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT_ID}/d1/database/{CF_D1_DATABASE_ID}/query"
            r = session.post(
                d1_url,
                headers={"Authorization": f"Bearer {CF_API_TOKEN}", "Content-Type": "application/json"},
                json={"sql": sql},
                timeout=30,
            )
            print(f"   ✓ D1 update HTTP {r.status_code}")
        except Exception as e:
            print(f"   ✗ D1 update failed: {e}")

    print("\n✅ MARCO SUBTITLES INGESTION COMPLETE!")

if __name__ == "__main__":
    main()
