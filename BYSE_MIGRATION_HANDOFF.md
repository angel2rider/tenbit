# Byse Migration Handoff & Operational Guide

> **Target Audience:** Future AI coding agents and human maintainers continuing the Vidmoly -> Byse migration for TenBit.
> **Last Updated:** September 15, 2026

---

## 1. Project & Migration Overview

TenBit is migrating its browser-streaming backend from **Vidmoly** to **Byse** (`https://byse.sx`).

### Key Motivations & Differences
- **Vidmoly:** Had severe rate limiting (50 uploads/day), daily IP blocks, and required constant cookie/token refreshes.
- **Byse (`byse.sx` / formerly Filemoon ecosystem):** Unlimited storage tier, fast remote download directly from worker URLs (~30 MB/s), automatic multi-resolution transcoding (1080p, 720p, 480p, 360p), iframe embed player with postMessage progress events (`byse-progress`).

### Architectural Layout
```
                          ┌──────────────────────────┐
                          │  Hugging Face Bucket     │
                          │  (Angelrider/test)       │
                          └─────────────┬────────────┘
                                        │ (Byte-range streams)
                                        ▼
┌──────────────────┐      ┌──────────────────────────┐
│   Oracle VPS     │      │ Cloudflare Worker (Edge) │
│ (140.245.223.105)│◄────►│  `tenbit.dpdns.org`      │
│                  │      └─────────────┬────────────┘
│ • tenbit CLI     │                    │
│ • tenbit-admin   │                    │ (Signed download URLs)
│ • byse.json      │                    ▼
└────────┬─────────┘      ┌──────────────────────────┐
         │                │  Byse CDN (byse.sx)      │
         └───────────────►│  • Remote Add API        │
            (API Calls)   │  • Transcoder            │
                          │  • Embeds (byse.sx/e/...)│
                          └──────────────────────────┘
```

---

## 2. Hard Constraints & Environment Rules

> [!CAUTION]
> **CRITICAL RULE:** Do **NOT** run `tenbit serve`, admin UI dev servers, or background scraper tasks on the **local Mac machine**. The admin server and all continuous tasks must run **exclusively on the Oracle VPS**.

### Oracle VPS Details
- **Host / IP:** `140.245.223.105`
- **SSH User:** `ubuntu`
- **SSH Key:** `~/.ssh/tenbit-vps`
- **Working Directory:** `/opt/tenbit`
- **Systemd Service:** `tenbit.service` (runs `/opt/tenbit/tenbit serve --host 127.0.0.1 --port 8788`)
- **Cloudflare Tunnel:** `cloudflared-tenbit.service` routing:
  - `https://panel.thegt.dpdns.org` -> `http://127.0.0.1:8788`
  - `https://admin.thegt.dpdns.org` -> `http://127.0.0.1:8788`
- **Environment File:** `/opt/tenbit/.env` (owned by `root:root`, mode `0600`).
  - To run CLI commands as `ubuntu`, load the environment:
    ```bash
    ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 \
      "sudo bash -c 'set -a; source /opt/tenbit/.env; set +a; cd /opt/tenbit; ./tenbit byse <COMMAND>'"
    ```

### Byse API Credentials
- **Account Login:** `TheGT`
- **Registered Email:** `vivekpereiraalbert@gmail.com`
- **API Key:** `141515fc05k81wtp2xjc2f`
- **Storage:** Unlimited
- **Base API URL:** `https://api.byse.sx`
- **Assigned Embed Domain:** `bysefujedu.com` (Fetched programmatically via `/get/domain`)
- **Embed URL Base:** `https://bysefujedu.com/e/{file_code}`

> [!IMPORTANT]
> **Embed Domain Policy:** Byse strictly prohibits embedding directly from `https://byse.sx/e/...`. Direct requests to `byse.sx/e/` return the error: *"Unable to load player: access blocked on this domain"* (`videoWatch.byseDomainBlocked`). Every Byse account is assigned a specific playback/embed domain (resolved via `GET https://api.byse.sx/get/domain?key={API_KEY}`). For this account, the assigned domain is `bysefujedu.com`.

---

## 3. Byse API Reference (Tested & Verified)

Byse runs an API based on the Filemoon/XFileSharing architecture:

| Endpoint | Method | Params | Description |
|---|---|---|---|
| `/account/info` | GET | `key={KEY}` | Account details, storage usage, limits |
| `/get/domain` | GET | `key={KEY}` | Resolves the account's assigned embed domain (`embed_domain`) |
| `/file/list` | GET | `key={KEY}&page={P}` | List uploaded files, length, canplay status |
| `/file/info` | GET | `key={KEY}&file_code={CODE1,CODE2}` | Batch file info (`canplay: 1` means ready) |
| `/remote/add` | GET | `key={KEY}&url={URL}` | Queue remote download, returns `{ result: { filecode } }` |
| `/remote/status` | GET | `key={KEY}&file_code={CODE}` | Download progress `0` to `100`, status `WORKING`/`ERROR` |
| `/encoding/status` | GET | `key={KEY}&file_code={CODE}` | Transcoding queue status |

---

## 4. Codebase Components Modified for Byse

### 1. Backend CLI (`apps/tenbit-cli`)
- **[byse.rs](file:///Users/thegt/tenbit/apps/tenbit-cli/src/byse.rs):**
  - Full client implementation (`ByseClient`).
  - Persistent state in `byse.json` (`/opt/tenbit/byse.json` on VPS).
  - HMAC-SHA256 signed stream URL generation matching Cloudflare Worker's `STREAM_SIGNING_SECRET`.
  - `pick_upload_stream`: Automatically selects the smallest 1080p/720p version to avoid pushing unnecessary 20GB 4K remuxes to the transcoder.
  - `queue_batch`: Bulk queueing of movies with `--limit` and `--max-size` filters, sorted by file size ascending.
  - `remove_failed`: Clears failed/errored download tasks so they don't block the catalog.
  - `publish_state`: Pushes state to Cloudflare KV (`byse` and `vidmoly` keys) and writes directly to Cloudflare D1 table `vidmoly_links` for zero-latency worker sync.
- **[server.rs](file:///Users/thegt/tenbit/apps/tenbit-cli/src/server.rs):**
  - Routes `/api/byse/*` (`/byse`, `/byse/summary`, `/byse/upload`, `/byse/bulk-upload`, `/byse/refresh`, `/byse/remove-failed`, `/byse/mark-ready`, `/byse/link`, `/byse/unlink`).
  - Automatically redirects legacy `/api/vidmoly/*` handlers to Byse when `BYSE_API_KEY` is present.
- **[main.rs](file:///Users/thegt/tenbit/apps/tenbit-cli/src/main.rs):**
  - CLI commands: `tenbit byse status`, `sync`, `upload`, `queue`, `remove-failed`, `link`, `unlink`, `publish`, `mark-ready`.

### 2. Cloudflare Worker (`apps/tenbit-web/worker/index.ts`)
- **Content Security Policy:** Added `frame-src https://byse.sx https://*.byse.sx https://filemoon.to https://*.filemoon.to https://videothumbs.me` and `img-src ... https://videothumbs.me`.
- **Endpoints:**
  - `GET /api/byse` (and `/api/vidmoly` alias): Returns ready encode map directly from D1 / KV.
  - Movie and Show transformers attach both `.vidmoly` and `.byse` objects to each movie/version.
- **Encoded Key HMAC Verification:** If `slug` fails signature verification, checks `rawSlug` fallback to correctly verify bucket keys containing percent-encoded sequences (such as `DD%2B5.1`).

### 3. Frontend Web Player (`apps/tenbit-web/src/components/WebPlayer.tsx`)
- Embed resolution prioritizes `byseEmbedUrl` -> `version.byse.embed_url` -> `movie.byse.embed_url`.
- Listens to Byse postMessage progress events (`byse-progress`).

### 4. Admin UI (`apps/tenbit-admin/src/components/Vidmoly.tsx`)
- Renamed display to Byse.
- "Upload Next Batch" triggers bulk upload via the VPS server API with automatic optimal stream selection.
- "Remove Failed" removes failed entries and updates the database.

---

## 5. Current Migration Status (As of Sep 18, 2026 - 18:20 IST)

- **Total Catalog Movies:** 62
- **Tracked Byse Entries:** 29
- **Ready in Browser (24 Movies):**
  1. `Avengers: Age of Ultron` (`fxor14dxow1s`)
  2. `Avengers: Infinity War` (`wt0yjxkwz7tj`)
  3. `Mad Max: Fury Road` (`3zqpubtkw63s`)
  4. `Blade Runner 2049` (`ik8dq848mctc`)
  5. `The Matrix` (`iku9tqejuqqr`)
  6. `The Prestige` (`zqghi944yigw`)
  7. `The Terminator` (`hmk0guzkm3lj`)
  8. `American Psycho` (`n81y6s58lmlr`)
  9. `Drishyam (2013)` (`vgotprqpml0g`)
  10. `Drishyam 2 (2021)` (`18be6twy0im4`)
  11. `Drishyam 3 (2026)` (`2txct6exwcq0`)
  12. `Harry Potter and the Philosopher's Stone` (`w1sh5egb9x3c`)
  13. `Harry Potter and the Chamber of Secrets` (`lacn5xqxfeiu`)
  14. `Harry Potter and the Prisoner of Azkaban` (`83jh8edi2y2k`)
  15. `Harry Potter and the Goblet of Fire` (`14peuazk6ws8`)
  16. `Harry Potter and the Order of the Phoenix` (`49cco1urernw`)
  17. `Harry Potter and the Half-Blood Prince` (`qt6gi7ak9o0q`)
  18. `Harry Potter and the Deathly Hallows: Part 1` (`ioz4g256w6c3`)
  19. `Harry Potter and the Deathly Hallows: Part 2` (`9xsowvnjy74c`)
  20. `Jawan` (`3tffylisudjc`)
  21. `Kantara` (`vdch7oaxuhil`)
  22. `Manichitrathazhu` (`d7exu9yx2unr`)
  23. `Om Shanti Om` (`8u0vijjkeln0`)
  24. `Athiradi` (`hr3j75rq1w6m`)
- **Currently In-Progress (Encoding/Downloading - 5 Movies):**
  - `Michael` (`d6stih7bo7he` — download 100%, encoding)
  - `RRR` (`q7z2rev65u4v` — downloading)
  - `Avengers: Endgame` (`vsw9g7ebyjnh` — downloading)
  - `Terrifier 2` (`hm0fvchy1xiv` — downloading)
  - `Eyes Wide Shut` (`x96rdz7482ly` — downloading)
- **Breakdown:** 24 ready, 5 encoding/downloading, 0 failed.

---

## 6. How to Run & Continue the Migration

### A. Check Status from VPS
```bash
ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 \
  "sudo bash -c 'set -a; source /opt/tenbit/.env; set +a; cd /opt/tenbit; ./tenbit byse status'"
```

### B. Sync Latest State & Encoding Progress
```bash
ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 \
  "sudo bash -c 'set -a; source /opt/tenbit/.env; set +a; cd /opt/tenbit; ./tenbit byse sync'"
```

### C. Queue the Next Batch of Movies
Queue the next 10 unuploaded movies under 5.5 GB (smallest files uploaded first):
```bash
ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 \
  "sudo bash -c 'set -a; source /opt/tenbit/.env; set +a; cd /opt/tenbit; ./tenbit byse queue --limit 10 --max-size 5.5'"
```

Or queue specific movies:
```bash
ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 \
  "sudo bash -c 'set -a; source /opt/tenbit/.env; set +a; cd /opt/tenbit; ./tenbit byse queue \"Jawan\" \"Kantara\" \"Blade Runner 2049\"'"
```

### D. Clear Failed Entries
```bash
ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 \
  "sudo bash -c 'set -a; source /opt/tenbit/.env; set +a; cd /opt/tenbit; ./tenbit byse remove-failed'"
```

### E. Using the Web Admin Panel
1. Open `https://panel.thegt.dpdns.org`.
2. Navigate to the **Byse** tab.
3. Click **⚡ Upload Next Batch** to automatically queue movies.
4. Click **✗ Remove Failed** if any remote download encounters a network hiccup.

---

## 7. How to Deploy Updates from Local Machine

If you edit any code on your local machine, deploy in this order:

1. **Build Admin UI:**
   ```bash
   npm --prefix apps/tenbit-admin run build
   ```
2. **Compile Linux musl Binary:**
   ```bash
   cargo zigbuild --target x86_64-unknown-linux-musl --release -p tenbit
   ```
3. **Copy to VPS & Restart Service:**
   ```bash
   scp -i ~/.ssh/tenbit-vps apps/tenbit-cli/target/x86_64-unknown-linux-musl/release/tenbit ubuntu@140.245.223.105:/tmp/tenbit-new
   scp -i ~/.ssh/tenbit-vps -r apps/tenbit-admin/dist/* ubuntu@140.245.223.105:/opt/tenbit/dist/
   ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 \
     "sudo systemctl stop tenbit && sudo cp /tmp/tenbit-new /opt/tenbit/tenbit && sudo chmod 755 /opt/tenbit/tenbit && sudo systemctl start tenbit && systemctl status tenbit"
   ```
4. **Deploy Cloudflare Worker (if worker/web changed):**
   ```bash
   npx --prefix apps/tenbit-web wrangler deploy
   ```

---

## 8. Resolved Issue: "Unable to load player: access blocked on this domain"

### Root Cause
When embedding Byse videos directly via `https://byse.sx/e/{file_code}`, the player script throws:
> `"Unable to load player: access blocked on this domain"` (`videoWatch.byseDomainBlocked`: *"Videos can't be embedded or watched through the Byse domain. Please use your assigned domain or a custom domain."*)

Byse's architecture forbids embedding directly through the `byse.sx` root domain. Instead, accounts are allocated a private assigned embed domain accessible via `GET https://api.byse.sx/get/domain?key={API_KEY}`. For our account, this is `bysefujedu.com`.

### Solution Applied
1. **Dynamic Domain Resolution:** `ByseClient::get_embed_domain()` calls `/get/domain` during `sync` and saves `embed_domain` to `byse.json`.
2. **Embed Base URL:** Updated default to `https://bysefujedu.com/e/{file_code}`. Existing entries are automatically upgraded during `tenbit byse sync`.
3. **Cloudflare Worker CSP & Sanitization:**
   - Added `bysefujedu.com`, `*.bysefujedu.com`, `n1mwq.org`, and `*.n1mwq.org` to the Worker CSP `frame-src` and `connect-src`.
   - Added runtime fallback `normalizeEmbedUrl()` in [`apps/tenbit-web/worker/index.ts`](file:///Users/thegt/tenbit/apps/tenbit-web/worker/index.ts) and [`apps/tenbit-web/src/components/WebPlayer.tsx`](file:///Users/thegt/tenbit/apps/tenbit-web/src/components/WebPlayer.tsx).
4. **Resolution Matcher Fix:** Inverted logic bug in `heal_wrong_resolution_links` fixed.

### Current Status (as of Sept 18, 2026)
- **Catalog Total:** 62 movies
- **Tracked in Byse:** 25 entries
- **Ready & Playable:** 14 movies (Drishyam 1, 2, 3; Harry Potter 1-6, 7p2; Blade Runner 2049; Avengers: Age of Ultron; Kantara; Jawan)
- **Encoding/Transcoding:** 6 movies (The Matrix, Athiradi, The Prestige, Om Shanti Om, The Terminator, Harry Potter 7p1)
- **Uploading:** 5 movies (Manichitrathazhu, Eyes Wide Shut, Mad Max: Fury Road, American Psycho, Avengers: Infinity War)
- **Failed:** 0
