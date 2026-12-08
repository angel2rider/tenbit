# Operations

## The Mac stack (`run-mac.sh`)

Runs `tenbit serve` (the admin panel) as a macOS launchd LaunchAgent (auto-start at
login, auto-restart on crash, one command for everything).

```bash
./run-mac.sh            # start (installs deps / builds on first run)
./run-mac.sh stop       # stop (launchctl unload)
./run-mac.sh restart    # stop + start
./run-mac.sh status     # show what's running
./run-mac.sh reload     # re-register the agent after editing the plist
```

- Panel: `http://127.0.0.1:8788` (bearer token printed at start)
- Logs: `~/.tenbit/logs/serve.log`

> After changing `run-mac.sh`, run `./run-mac.sh restart` (or `reload`) so launchd
> picks up the new plist.

## Sync (the "ingest" pipeline)

```bash
./sync.sh               # = cargo run -- sync with hardcoded creds
./sync.sh --force       # ignore caches, full rebuild
```

`tenbit sync` does: scan bucket → probe media (ffprobe over HTTP ranges) →
enrich with TMDb → apply overrides → merge versions → write manifest.json →
push manifest to Cloudflare KV. After a sync the **public site updates
immediately** (the Worker reads KV per request).

**Incremental sync:** only files that are NEW or changed get probed. If a
movie folder gains a version, its existing versions are carried over from the
previous manifest untouched (no re-probing). A movie is matched to the
previous manifest by ANY of its files (primary or version stream), so deleting
one version and letting another become the main file doesn't lose probe data.
`--force` ignores all caches and re-probes everything (use to heal bad data).

**Version labels** (`1080p HDR`, `4K SDR`, …) are recomputed width-first from
the probed resolution on every sync — a 1920x1038 1.85:1 rip is `1080p` (not
`720p`), a 3840x1608 ultrawide is `4K`. Manual label overrides still win.

Manual metadata corrections live in `overrides.json` and are applied on every sync —
**do not** hand-edit KV.

**Merging (multi-version):** movies are merged into one entry with a `versions`
array when they share a TMDb id **or** the same title + year (the title fallback
catches duplicates that never matched TMDb, e.g. two Jawan files where one got
no TMDb match). Matching the title (and/or TMDb id) in the admin panel is enough
to merge two entries — no hunting for IDs needed. Safety: two same-titled
movies that matched DIFFERENT TMDb entries (a remake, e.g. Ghajini 2005 vs
2008) are never merged by title, and `noMerge` always wins. The merge pipeline
runs on every sync **and** on every admin-panel publish, so a re-match merges
instantly without a sync.

**Gemini smart-match:** if TMDb's own search finds nothing for a movie, the CLI
asks Gemini (`GEMINI_API_KEY`, model `gemini-3.6-flash`) to identify the film
from the raw filename, then retries TMDb with the canonical title. Non-fatal —
no key or a failed call just leaves the movie unmatched.

## CLI commands

```bash
cd apps/tenbit-cli
HF_TOKEN=... HF_BUCKET=sacreblue/tenbit-bkp TMDB_API_KEY=... cargo run -- <cmd>
```

| Command | What it does |
|---|---|
| `sync` | full ingest pipeline (above), incremental — only new/changed files are probed. `--force` rebuilds from scratch. Filenames with URL-special chars (`#Home...`, `?`, `%`) are percent-encoded before probing, so they ingest correctly |
| `validate` | check manifest integrity; `--repair` fixes what it can |
| `doctor` | check system requirements + config (HF reachability, ffmpeg, env) |
| `inspect <movie>` | print a movie's full detail |
| `trailers` | list trailer files in the bucket + match status |
| `analyze <filename> [--size N] [--duration S] [--no-ai]` | guess a file's quality (rules + optional Gemini AI) |
| `serve --host 127.0.0.1 --port 8788` | admin panel server (embedded UI + API) |
| `vidmoly <status|sync|upload|link|unlink|mark-ready|prune-failed>` | Vidmoly encode management (see below). `prune-failed` drops every `failed` entry from the state (no API calls) |

### Live metadata updates (no sync needed)

Every admin-panel edit (metadata, TMDb rematch, trailer, version label/hide,
overrides) is written to `overrides.json` and **immediately republished to the
live site** — the server rebuilds the manifest with overrides applied (the
same merge pipeline sync uses, so re-matches merge instantly) and publishes it
in the background (`spawn_kv_publish`): the JSON blob goes to Cloudflare KV
(cache) AND the rows are upserted into **D1** (source of truth). The public
worker reads **D1 first** — strongly consistent — so the edit is visible on
the live site immediately; no `sync` is required. The admin library list +
detail views run the same merge pipeline, so the panel itself never shows
stale un-merged duplicates.

- `POST /api/publish` does the same rebuild+publish **synchronously** — the
  admin UI uses it to confirm "Published to live site ✓" after saving, and
  the Dashboard's **🔄 Republish site** button forces it anytime.
- Only bucket-level changes need a `sync`: new/renamed files, re-probing,
  TMDb enrichment, version merging, trailers re-match.
- KV is now just the cache: D1 is the source of truth, so there is no more
  eventual-consistency lag to wait out after a save.

### Vidmoly policy (video host)

- **Uploads always pick the SMALLEST version** of a movie (`pick_upload_stream`) —
  vidmoly re-encodes everything to 720p, so uploading a 4K remux is pure waste.
  The browser preview only needs the smallest/lower-quality file.
- **Auto-linking is resolution-aware** (`match_vidmoly_files`): a file is only
  linked to a slot whose resolution tier ≤ the file's own tier, so a 1080p
  encode can NEVER land on a 4K slot (that was the "4K → Ready but plays
  1080p" bug). Slots are considered lowest-resolution-first, so a multi-
  version movie's 1080p/720p slot wins the encode over its 4K slot.
- **`vidmoly sync` self-heals** wrong links (`heal_wrong_resolution_links`):
  any entry whose file's resolution (parsed from the vidmoly file title) is
  LOWER than its slot is unlinked before auto-matching, then re-linked to the
  right slot. Release-group noise ("DS4K", "UHDMovies") is ignored — explicit
  `2160p`/`1080p`/`720p` markers win over fuzzy "4K"/"UHD" words.
- `status` is served entirely from local state (never the API); statuses only
  refresh on a day-timescale to respect the 50-requests/day budget.
- **Upload source URLs are the WORKER's `/api/dl/<real filename>`**
  (`upload_source_url` → `https://<worker>/api/dl/<url-encoded real filename>`,
  worker base overridable with `TENBIT_WORKER_URL`). The worker's real-filename
  fast path (any path with a file extension) serves the file straight from the
  bucket WITHOUT the D1 manifest rebuild — so no 1102 CPU-limit risk — and
  vidmoly gets a proper `.mkv` filename. One scheme that DID NOT work:
  - *Slug URLs* (`/api/dl/home?version=2160p-eb2b`): vidmoly names the queued
    file from the URL's last path segment + query, producing an extension-less
    name → "FS: Not video file".
  - Direct HF resolve URLs work too (the original scheme) but go around the
    worker entirely; the worker URL keeps transfers on Cloudflare's network.
    NEVER use per-chunk CDN re-resolution in the worker — it blows the free
    plan's 10ms CPU budget mid-stream ("Worker exceeded CPU time limit" → 502
    → vidmoly deletes the upload). `/api/dl` uses the simple single-fetch
    passthrough.
- **Filenames must contain NO special characters** (`#` especially). vidmoly's
  downloader decodes `%23` back to `#`, which starts a URL fragment and
  truncates the path, so the pull downloads garbage → "FS: Not video file".
  If a file's name starts with `#` (e.g. `#Home.2021…mkv`), rename it in the
  bucket first: `hf buckets cp` to the new name (Xet dedup makes it instant)
  then `hf buckets rm` the old one, then re-sync.
- **State publishes to KV + D1** (`vidmoly publish` / every state-changing
  op): the Worker reads `vidmoly_links` from D1 first (strongly consistent), so
  a video that becomes ready appears on the live site instantly (frontend polls
  `/api/movies` every ~15s) instead of waiting on KV propagation.
- **`tenbit vidmoly publish`** re-pushes the persisted `vidmoly.json` state to
  KV + D1 with **zero API calls** — run it after a deploy to backfill D1 (it's
  also exposed as `VidmolyCommand::Publish` and as the admin Dashboard's
  **📡 Republish** button / *Republish vidmoly state* task).
- **Admin Dashboard strip:** a live Vidmoly encodes bar shows ready / uploading /
  processing / failed counts, storage used, and today's API budget left — from
  `GET /api/vidmoly/summary`, which NEVER calls the vidmoly API (served from
  persisted state), so the Dashboard can poll it freely every 30s.
- **Failed entries** (phantom uploads that never materialized) can be dropped
  with the admin panel's **✗ Remove failed** button or `tenbit vidmoly
  prune-failed` — no API calls spent, state re-published to KV.
- The admin Vidmoly **stats counter counts FILES (version slots)**, not movies
  — a movie with a ready 4K encode AND an uploading 1080p encode shows both.

Example analyze runs:

```bash
# Rule-based only:
tenbit analyze "Oppenheimer.2023.2160p.UHD.BluRay.REMUX.HEVC.DV.TrueHD.Atmos.7.1.mkv" --size 75000000000 --duration 10800 --no-ai

# With Gemini AI (needs GEMINI_API_KEY):
GEMINI_API_KEY=... tenbit analyze "Movie.2024.2160p.HDR10.HEVC.x265.mkv" --size 5600000000
```

## State redundancy & backup (the non-file data)

Everything about the catalog except the actual media files lives in **three
small JSON files**:

| File | Contents |
|---|---|
| `manifest.json` | the generated catalog (movies + versions + tracks) |
| `overrides.json` | **every manual correction** — titles, TMDb ids, badges, hidden flags, version edits, trailer assignments |
| `vidmoly.json` | stream-path → vidmoly file-code mapping |

These are kept in **three places** so losing any one of them loses nothing
(sync stays manual — none of this runs on a timer):

1. **Local disk** — the working directory of whichever machine synced last
   (`/opt/tenbit` on the VPS, `apps/tenbit-cli/` on the Mac).
2. **The HF bucket** (shared home) — `tenbit sync` **pulls** the latest
   `overrides.json` + `vidmoly.json` from the bucket *before* doing work, and
   **pushes** all three back *after* it finishes. The admin publish path
   (`POST /api/publish`, every edit) pushes too. This fixes split-brain: a
   machine that hasn't synced in a while starts from the freshest shared
   overrides, so it can never silently overwrite newer edits from the other
   machine.
3. **Private git** — after every sync and every admin publish, the CLI commits
   the three files into `<repo>/state/` and pushes (`TENBIT_GIT_BACKUP_DIR`
   env var). Enabled on **both** machines: `run-mac.sh` sets it on the Mac
   (repo + GitHub credentials already there), and the VPS has a clone at
   `/opt/tenbit-backup` (`TENBIT_GIT_BACKUP_DIR=/opt/tenbit-backup` in
   `/opt/tenbit/.env`) authenticated with a write **deploy key**
   (`/root/.ssh/tenbit_github`, added via `gh repo deploy-key add
   --allow-write`). `git_backup` rebases onto the remote before committing so
   commits from the two machines never collide. Since you edit mostly on the
   VPS, its backups fire on every admin save. This gives a versioned,
   HF-independent copy with rollback history.

**Recovery chain:** bucket/git has the three state files → any machine runs
`tenbit sync` → D1 + KV republished → live site and admin panel back, with
every manual correction intact. The worker is D1-first, then KV, then the
bucket manifest — all of it derived from these three files.

> **Run syncs from the right working directory.** On the VPS the authoritative
> state lives in `/opt/tenbit` (the systemd service's WorkingDirectory).
> `sudo bash -c "... tenbit sync"` starts in `/home/ubuntu`, so always
> `cd /opt/tenbit` first: `sudo bash -c "cd /opt/tenbit && set -a && source
> .env && set +a && ./tenbit sync"`. A sync from the wrong CWD creates a
> phantom empty `overrides.json` and can push it over the real one — if that
> happens, delete the bad copy from the bucket (`hf buckets rm
> hf://buckets/<bucket>/overrides.json`) and re-sync from `/opt/tenbit`.

## D1 (Cloudflare database) — catalog source of truth

- The catalog lives in the **D1 database `tenbit`** (`a1b495ba-380f-42d7-8ddf-4808d76cdb34`, APAC).
  The CLI (`src/d1.rs`) upserts movies/versions/audio/subtitle rows + `meta` on every
  publish (sync, admin edit, republish); the Worker reassembles the exact manifest
  JSON from those rows and serves it D1-first. Verified byte-identical to the KV copy.
- **Incremental publish:** each movie row has a `fingerprint` (hash of its JSON);
  unchanged movies are skipped, only changed/new ones are rewritten, and movies
  removed from the catalog are deleted. The publish log shows the split, e.g.
  `✓ Manifest written to D1 (0 changed, 54 skipped)` on an unchanged republish.
- Schema is in `apps/tenbit-web/migrations/` (`0001_init.sql` = catalog,
  `0002_state_search.sql` = fingerprint + FTS5,
  `0003_drop_watch_progress.sql` / `0004_drop_favorites.sql` = removed the
  continue-watching + favorites features). Apply/evolve with:
  `cd apps/tenbit-web && npx wrangler d1 migrations apply tenbit --remote`.
- **Search:** the Worker's `/api/search?q=` runs FTS5 over `movies_fts`
  (title + genres, unicode61 tokenizer, prefix match on the last token) and the
  SearchBar uses it server-side (debounced).
- The Worker binding (`DB`) is in `wrangler.toml`; the CLI needs `CF_D1_DATABASE_ID`
  (same `CF_API_TOKEN`/`CF_ACCOUNT_ID` as KV — the token already has D1 Write).
- Env var locations: `run-mac.sh`, `sync.sh`, `/opt/tenbit/.env` (VPS).
- **Why:** D1 reads are strongly consistent — admin edits (poster/title/trailer
  re-matches) appear on the live site instantly, ending the KV eventual-consistency
  lag that caused "edit saved but site still shows old data". KV stays as a cache
  fallback (and the vidmoly map is still served from KV while `vidmoly_links` rows
  only populate on the next vidmoly refresh — vidmoly API budget is scarce).

## Privacy hardening (identity protection)

The public site (`tenbit.dpdns.org`) is the only public-facing surface. Audit
findings + what's done and what remains:

**Done:**
- **Moved off the name-bearing URL** — the worker now serves only at
  `tenbit.dpdns.org` (a Cloudflare zone route, `workers_dev = false`), so the
  `vivekpereiraalbert.workers.dev` subdomain with the real name is gone from
  the internet. NOTE: on the machine that manages the domain, macOS may cache
  the old "domain doesn't exist" answer — flush with
  `sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder` if the
  new domain won't resolve in the browser.
- **Self-hosted fonts** — Inter + Playfair Display woff2 files live in
  `apps/tenbit-web/public/fonts/` (`@font-face` in `src/index.css`). No Google
  Fonts request per visitor (previously every page load sent the site's URL to
  Google as a Referer).
- **No-referrer everywhere** — `<meta name="referrer" content="no-referrer">`
  in `index.html`, plus `Referrer-Policy: no-referrer` + `X-Content-Type-Options:
  nosniff` HTTP headers on every response (API JSON, SPA HTML, assets).
  Requires `run_worker_first = true` in `wrangler.toml` — with the default
  (`false`) the edge serves cached assets directly and the Worker's headers
  never apply. The browser never sends this site's origin to third parties
  (vidmoly embeds, CDNs, anything hotlinked).
- **Strict CSP** — `Content-Security-Policy: default-src 'self'; script-src
  'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src
  'self'; media-src 'self' blob:; frame-src https://vidmoly.biz
  https://vidmoly.me; connect-src 'self'; object-src 'none'; base-uri 'self';
  form-action 'self'; frame-ancestors 'none'` on all SPA/asset responses. The
  site loads nothing external, so this blocks any third-party request outright.
  The theme pre-paint snippet is inlined in `index.html`; its exact SHA-256 is
  allowlisted in `script-src` (see `public/_headers` and `worker/index.ts`), so
  the CSP stays strict without a render-blocking extra request.
- **Signed stream URLs** — when `STREAM_SIGNING_SECRET` is set on the worker,
  every `/api/dl` + `/api/stream` request must carry `expires` + `sig`, where
  `sig = HMAC-SHA256(secret, "<bucket path>:<expires>")`. The frontend mints
  URLs via `GET /api/stream-url?movie=<id>&version=<version-id>` (per-file,
  24h expiry — shared links expire and can't be repurposed for other files);
  the CLI signs vidmoly remote-upload URLs with the same message format
  (`vidmoly::upload_source_url`); trailer URLs are signed by the worker in
  `handleTrailerResolve`. Unsigned/tampered/expired → 403. If the secret is
  unset anywhere, signing is simply disabled there (backwards compatible).
  Secret is kept in sync in: `wrangler.toml [vars]`, VPS `/opt/tenbit/.env`,
  and `run-mac.sh` (plist env). **If you rotate it, update all three.**
- **Per-IP rate limits** (in-memory, best-effort): `/api/stream-url` minting
  at 30/min and stream endpoints at 60/min. NOTE: Workers in-memory counters
  are per-isolate, so this throttles single-isolate bursts but is not a hard
  fleet-wide limit — the HMAC signature gate is the real protection.
- **TMDb host stripped from API JSON** — `tmdbPosterUrl`/`tmdbBackdropUrl`
  (and full-URL `poster`/`backdrop` overrides) are rewritten to bare `/t/p/...`
  paths by the worker (`sanitizeManifest`), so `image.tmdb.org` never appears
  in API responses. The frontend routes those through `/api/tmdb-image/` (which
  now accepts full URLs, bare `t/p/...` paths, and bare filenames).
- Media/posters/backdrops/trailers all proxy through the Worker — the browser
  never contacts HF or TMDb directly. Stream responses carry only whitelisted
  headers (no backend headers). Error messages don't include the bucket name.
- No emails / account names / identifying meta in the page source (verified).

**Remaining (user's choice — see conversation):**
- `tenbit.dpdns.org` is on the same Cloudflare account as the admin panel
  (`panel.thegt.dpdns.org` / `admin.thegt.dpdns.org` on the `thegt.dpdns.org` zone) — an investigator
  who finds the public site could connect the two via the account and reach
  the admin panel (which ends at a Google login). "tenbit" is also the
  product name (not a personal identifier), which is the point of this domain.
  A fully neutral domain (WHOIS privacy, separate account) would be the
  ultimate step if this ever matters.
- `panel.thegt.dpdns.org` / `admin.thegt.dpdns.org` / `micro.thegt.dpdns.org` hostnames contain the
  username "thegt" (left as-is for now).
- `HF_TOKEN`/`TMDB_API_KEY` are `[vars]` in wrangler.toml (server-side only,
  not client-visible; could move to `[secrets]` for account hygiene).

## Public site (tenbit-web)

```bash
cd apps/tenbit-web
npm run dev          # Vite (5173) + wrangler dev --local (8787) concurrently
npm run typecheck    # tsc --noEmit
npm run build        # vite build → dist/
npm run start        # node server.js — the VPS site (:8787, DATA_DIR=state)
npm run deploy       # vite build && wrangler deploy  (updates the worker)
```

`wrangler.toml` holds `HF_TOKEN`/`HF_BUCKET`/`TMDB_API_KEY` in `[vars]` and the KV
binding. Deploying is safe/idempotent; KV updates come from `sync.sh`.

The **live site is the Node server on the VPS**, not the Worker: `server.js`
serves the built SPA and the same API from the five state files in `/opt/tenbit`,
and the cloudflared tunnel exposes it at `tenbit.thegt.dpdns.org` (port 8787).
A sync or an admin publish shows up there after its 30 s catalog reload.

**Pushing to `origin/main` deploys the site too.** `.github/workflows/deploy.yml`
builds `dist/`, copies `server.js` into `/opt/tenbit/web/`, rsyncs `dist/` over
`/opt/tenbit/web/dist/` and restarts `tenbit-web.service` — before that step
existed, the live site kept serving the October build while the repo moved on.

**Media never flows through Cloudflare or the VPS.** `/api/stream-url` mints a
signed `/api/dl/...` URL, and `/api/dl/...` answers a **302 to a presigned HF
CDN URL** (`us.aws.cdn.hf.co`) — the player follows it straight to HF. Proxying
through the Worker was disabled after a Cloudflare **abuse flag**; the 302 keeps
the bucket private and keeps the VPS out of the byte path.

### Publishing on FreeMilk (a second front door)

The site is a plain Node app, so it publishes as a FreeMilk **server app**: the
root `Dockerfile` builds `dist/` and `scripts/serve-web.mjs` starts
`apps/tenbit-web/server.js` (it also pulls the six state files from the bucket
first — the image carries no state).

- **API keys** (Project Details → API keys): `HF_TOKEN` (required — the bucket
  is private) and optionally `STREAM_SIGNING_SECRET` (keeps `/api/dl` gated to
  signed URLs — use the value in `wrangler.toml`).
- `PORT` (8080) and `DATA_DIR` (`/app/data`) come from the Dockerfile;
  `STATE_REFRESH_SECONDS` (default 300) sets how often the catalog is refreshed
  — `0` pins it to the moment the container started.
- The CLI pushes the six state files to the bucket after every sync **and** every
  admin publish, so edits reach a published site within `STATE_REFRESH_SECONDS`,
  with no redeploy.
- Run it locally the same way: `node scripts/serve-web.mjs` (state lands in the
  gitignored `.tenbit-web-data/`, port 8080).
- Differences from the VPS server: no `/api/library` (the UI falls back to
  `/api/movies` + `/api/shows`, so the first paint is heavier), no catalog
  embedded in the HTML shell, and no D1 — the API is a pure read of the state
  files. Copied stream links use `window.location.origin`, so they point at
  whichever host served the page.

### content.st (a second browser host)

The Streamtape-family host (`https://content.st`, API `?key=`) with 15 GB per
file, no storage limit, transcoding, and a real `/e/<code>` embed. The API is
GET-only:

| Command | What it does |
|---|---|
| `tenbit contentst status` | account, storage and per-movie encode state |
| `tenbit contentst sync` | file list + `file/info` refresh, auto-link, publish |
| `tenbit contentst queue [--limit N] [--max-size GB]` | batch remote uploads |
| `tenbit contentst upload <movie>` | one movie (smallest version, ≤ 15 GB) |
| `tenbit contentst link <movie> <code>` / `unlink <movie>` | manual mapping |
| `tenbit contentst publish` | re-push the persisted state to KV |

- Remote add is `GET /api/upload/url?url=<signed worker URL>` → a `file_code`
  at once; `file/info` then reports `processing` → `ready`.
- There is no delete endpoint and no subtitle upload: `unlink` only drops the
  local mapping (remove the file in the dashboard), and subtitles stay Vidara's.
- Files queued through the API are titled with a hash of their source URL, so
  auto-linking only matches files you renamed/uploaded in the dashboard; the
  CLI's own uploads are tracked by stream path and need no match.
- content.st titles every import itself (`Import from <host>` or a hash of the
  source URL), so the filename on the host is not the release name — the stream
  path in `contentst.json` is what ties an encode to a movie.
- An import that moves **0 bytes for 3 hours** is stalled (content.st accepts
  the link, then its fetcher does nothing — it can wedge for every link, even a
  public one; a healthy batch can also sit at 0 bytes for ~25 min while queued). `tenbit contentst sync` marks those `failed`; clear them with
  `tenbit contentst remove-failed` and queue again once imports work.
- The embed's play button opens a pop-under ad (like Vidara's), so the player
  offers it as a second server, never as the only one.

### Streaming performance (HF CDN throughput — measured 2026-08-17)

HF bucket storage serves byte-ranges from `us.aws.cdn.hf.co` (US AWS, Xet-backed
— see the `xet-reconstruction-info` response header). From India that leg caps
at **~2.1 MB/s (~16 Mbps) per connection**, verified from the Mac AND the Oracle
VPS, direct and proxied, fresh and persistent connections, parallel or not.

The 302 to HF's CDN is NOT the bottleneck (a proxy measured *slower* than the
direct redirect). The HMAC signing, the rate limits and the single `HEAD` that
resolves each file's CDN URL (cached 15 min) are all confirmed non-causes.

Practical consequence: movies with bitrate **≤ ~15 Mbps stream smoothly**
(most 1080p, plus efficient 4K encodes like Endgame 6.0, Oppenheimer 7.3, Dune
9.9, #Home 8.8). Movies above ~16 Mbps **stutter in IINA/VLC** — that's
Prestige 28.7, Eyes Wide Shut 25.4, Wolf of Wall Street 23.2, Interstellar
19.8, and similar high-bitrate 4K. Check the bitrate on the details page before
streaming high-bitrate 4K.

Mitigations (in order): 1) pick the 1080p / lower-bitrate version in the
quality selector for multi-version movies; 2) raise IINA's network buffer for
borderline titles (15–19 Mbps); 3) re-test HF throughput occasionally — it may
recover if HF's CDN routing changes. The durable fix, if wanted later, is
moving high-bitrate 4K to Cloudflare **R2** (~$0.015/GB/mo, same network as the
worker, no egress fees) or generating ~8 Mbps streaming encodes on HF.

## Admin panel

```bash
cd apps/tenbit-admin
npm install
npm run build        # → dist/ (served by tenbit serve)
npm run dev          # dev server on 5188, proxies /api → 8788
```

The panel can do **everything** the CLI can from a browser: sync, validate,
metadata edits, TMDb re-match, trailer assignment, version management, Vidmoly
uploads, and the **Analyze** tab (filename quality guesser with optional Gemini
AI). See [admin-panel.md](admin-panel.md).

## Trailers

Trailers live in the bucket under `trailers/<name>.mp4`. The CLI matches them to
movies by slug; the Worker proxies them at `/api/trailer/:slug`. To update a
trailer, just re-upload the file with the same name into the bucket and re-run a
sync (or use the admin panel's trailer tools) — no code change needed.

The batch downloader (`download-trailers.sh`) reads `~/tenbit-trailers.txt`
(`Movie Name = YouTube URL`), downloads with yt-dlp, compresses with ffmpeg
(H.264 CRF 23, 1080p max, AAC 128k), and uploads to the bucket's `trailers/`
folder. Run it on a machine with yt-dlp + ffmpeg (the user runs it on a VPS).

### Fetching a trailer from the admin panel (`trailer fetch`)

The admin panel's **Trailers** group has a **"Fetch trailer from YouTube"**
command: paste a YouTube URL + the movie (id or title) and the server does
everything — yt-dlp downloads it (max 1080p, locked, merged to mp4), uploads it
to `trailers/<slug>.mp4` via the `hf` CLI, and deletes the temp file. CLI
equivalent: `tenbit trailer-fetch <url> --movie <id-or-title> [--cookies <file>]`.
The slug is derived from the movie title in the manifest, so the existing
slug-matching picks it up automatically after a sync.

Requirements on the server: `yt-dlp` and the `hf` CLI (`pip install
huggingface_hub[cli]`; the server reads the token from `HF_TOKEN`). Both are
installed on the VPS at `/usr/local/bin`. The `hf` CLI must be installed
**system-wide** (`sudo pip3 install --break-system-packages -U
huggingface_hub[cli]`) — not `pip install --user` — because the tenbit
service runs as root and can't see another user's site-packages (the trailer
fetch failed with `ModuleNotFoundError: huggingface_hub` until this was
fixed).

**Datacenter IPs and YouTube's bot check:** YouTube often answers VPS/datacenter
IPs with "Sign in to confirm you're not a bot". The command prints a hint when
that happens. The fix is a browser cookies file: export cookies for youtube.com
(e.g. the "Get cookies.txt LOCALLY" extension), save it as
`youtube-cookies.txt` next to the CLI (or `/opt/tenbit/youtube-cookies.txt` on
the server), and retry — the command auto-detects both locations and passes
`--cookies` to yt-dlp. On a residential IP (e.g. the Mac) downloads usually work
without cookies thanks to the `web_embedded` player client.

On the VPS this is already configured: cookies live at
`/opt/tenbit/youtube-cookies.txt` (root-only) and `deno` is installed at
`/usr/local/bin/deno` — YouTube's hardened player needs an external JS runtime
to solve the "n challenge" on datacenter IPs (yt-dlp's "EJS" requirement).

**Vidmoly uploads use the worker's `/api/dl/<real filename>` URL** (see the
Vidmoly policy section above) — never slug URLs (extension-less names → "FS:
Not video file") and never raw filenames containing `#` (vidmoly's downloader
decodes `%23` back to `#`, the URL truncates at the fragment, and the pull
downloads garbage). `/api/dl/<real filename>` also resolves slugified movie
titles for human-friendly links, and HEAD requests return headers only (no
full-body hang for probers).

## Open-in-VLC (macOS)

`setup-vlc-scheme.sh` registers a custom URL scheme so the site's "copy stream URL"
links can launch VLC with one click. On the site, copy the `/api/dl/<file>` URL and
paste it into VLC → Open Network Stream; VLC streams it through the Worker proxy
(which handles Range requests).

## Deploying to the VPS

See [credentials-and-env.md](credentials-and-env.md) → "VPS layout" for the binary
deploy commands and [admin-panel.md](admin-panel.md) for the tunnel setup.

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Site shows movies but stale | KV manifest is old → run `./sync.sh` |
| A movie's posters don't load | bucket file missing, or override points at a wrong TMDb id → re-match in admin |
| Posters look stale after a TMDb rematch | TMDb's CDN caches images ~1yr. Both UIs cache-bust with the manifest timestamp (admin appends `?v=<generated_at>`; the worker serves images with short cache + stale-while-revalidate). The admin server also sends `Cache-Control: no-store` on every `/api/*` response and the admin UI appends `?_ts=<now>` to GETs — Cloudflare's zone cache rules on `thegt.dpdns.org` used to serve 4h-old JSON (the stale-poster bug), so never re-add long cache headers to the admin API. |
| `VIDMOLY_API_KEY is not set` in admin | VPS `.env` missing the key → add `VIDMOLY_API_KEY=...` to `/opt/tenbit/.env`, restart service |
| Analyze shows "AI pass failed" | Gemini model retired or key invalid → update `GEMINI_MODEL` (or `GEMINI_API_KEY`); rules still work |
| Analyze takes a while with AI on | Gemini call adds ~1–3 s; use `--no-ai` / uncheck the AI box for instant rule-based results |
| `/api/dl/<file>` 404s | file path in the URL must match the bucket path exactly (folder + filename), URL-encoded |
| Admin asks to log in repeatedly | Google OAuth session cookie vs token mismatch on the public domain; check OAuth client config |
| Admin panel shows an old poster after a rematch | Cloudflare edge cache on the tunnel (`thegt.dpdns.org`) may still hold the pre-rematch JSON until its TTL expires. The admin UI now cache-busts every API GET (`?_ts=`), so a refresh fixes it immediately; or purge the zone cache from the CF dashboard. |
| `cargo run -- sync` KV step fails | wrong `CF_KV_NAMESPACE_ID`/token, or `wrangler kv` args mismatch — the CLI pushes via REST, not `wrangler` CLI |
| VLC "scheme does not have a registered handler" | `setup-vlc-scheme.sh` not run, or browser not allowed to open custom schemes |
| 4K stalls in IINA/VLC every few seconds | HF's US CDN caps at ~2.1 MB/s from India; the movie's bitrate exceeds it (see "Streaming performance"). Use the 1080p version, raise IINA's network buffer, or move the file to R2 |
