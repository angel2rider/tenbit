# Operations

## The Mac stack (`run-mac.sh`)

Runs `tenbit serve` (the admin panel) as a macOS launchd LaunchAgent (auto-start
at login, auto-restart on crash, one command for everything).

```bash
./run-mac.sh            # start (installs deps / builds on first run)
./run-mac.sh stop       # stop (launchctl unload)
./run-mac.sh restart    # stop + start
./run-mac.sh status     # show what's running
./run-mac.sh reload     # re-register the agent after editing the plist
```

- Panel: `http://127.0.0.1:8788` (bearer token printed at start)
- Logs: `~/.tenbit/logs/serve.log`
- First run builds `apps/tenbit-admin/dist` **before** cargo (the CLI embeds the
  admin UI at compile time; without it `cargo build` fails with
  `folder '../tenbit-admin/dist/' does not exist`).
- `start` refuses to fight another app for port 8788, and only calls the port
  healthy when `/api/status` answers with `"hf_bucket"`; any other app on 8788
  used to look up while the panel was never running.

> After changing `run-mac.sh`, run `./run-mac.sh restart` (or `reload`) so
> launchd picks up the new plist.

## Sync (the "ingest" pipeline)

```bash
./sync.sh               # = cargo run -- sync with hardcoded creds
./sync.sh --force       # ignore caches, full rebuild
```

`tenbit sync` does: pull the freshest state from the bucket → scan the bucket →
probe media (ffprobe over HTTP ranges) → enrich with TMDb → apply overrides →
merge versions → write `manifest.json` → publish to D1 + KV → push the state
files to the bucket → commit `state/` to git.

**The site updates within 30 s** of a sync or an admin publish: the VPS
`server.js` reloads its catalog every 30 s, and the Worker (legacy) reads D1
per request.

**Incremental sync:** only files that are NEW or changed get probed. If a movie
folder gains a version, its existing versions are carried over from the
previous manifest untouched (no re-probing). A movie is matched to the previous
manifest by ANY of its files (primary or version stream), so deleting one
version and letting another become the main file doesn't lose probe data.
`--force` ignores all caches and re-probes everything (use to heal bad data).

**Version labels** (`1080p HDR`, `4K SDR`, …) are recomputed **width-first**
from the probed resolution on every sync — a 1920x1038 1.85:1 rip is `1080p`
(not `720p`), a 3840x1608 ultrawide is `4K`. Manual label overrides still win.

Manual metadata corrections live in `overrides.json` and are applied on every
sync — **do not** hand-edit KV or D1.

**Merging (multi-version):** movies are merged into one entry with a `versions`
array when they share a TMDb id **or** the same title + year (the title fallback
catches duplicates that never matched TMDb, e.g. two Jawan files where one got
no TMDb match). Matching the title (and/or TMDb id) in the admin panel is
enough to merge two entries — no hunting for IDs needed. Safety: two same-titled
movies that matched DIFFERENT TMDb entries (a remake, e.g. Ghajini 2005 vs
2008) are never merged by title, and `noMerge` always wins. The merge pipeline
runs on every sync **and** on every admin-panel publish, so a re-match merges
instantly without a sync.

**Gemini smart-match:** if TMDb's own search finds nothing for a movie, the CLI
asks Gemini (`GEMINI_API_KEY`, model `gemini-3.6-flash`) to identify the film
from the raw filename, then retries TMDb with the canonical title. Non-fatal —
no key or a failed call just leaves the movie unmatched.

**Shows:** the bucket's show folders become `shows[]` with seasons and
episodes, probed like movies. An episode is recognized from an `S01E02` /
`1x02` filename, or from a `Season 01`/`S01` folder plus an `EP02`/`Episode 2`
filename; episodes get their own versions, provider state and subtitles.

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
| `trailer-fetch <url> [--movie <id>] [--cookies <file>]` | download a YouTube trailer (1080p, mp4), upload it to `trailers/<slug>.mp4` |
| `analyze <filename> [--size N] [--duration S] [--no-ai]` | guess a file's quality (rules + optional Gemini AI) |
| `serve [--host 127.0.0.1] [--port 8788]` | admin panel server (embedded UI + API) |
| `vidara <status\|sync\|upload\|link\|unlink\|publish\|mark-ready\|queue\|remove-failed>` | Vidara encodes (see "Encode providers") |
| `contentst <status\|sync\|upload\|link\|unlink\|publish\|mark-ready\|queue\|remove-failed>` | content.st encodes (same shape) |
| `vidmoly <status\|sync\|upload\|link\|unlink\|publish\|mark-ready\|prune-failed>` | legacy Vidmoly encodes |
| `subtitles <sync\|status>` | Vidara WebVTT → HF bucket, `subtitles.json` |

`serve --ui-dir` is accepted but unused (the UI is embedded at compile time);
set `TENBIT_DIST_DIR` to read a dev build instead.

### Live metadata updates (no sync needed)

Every admin-panel edit (metadata, TMDb rematch, trailer, version label/hide,
overrides, show edits) is written to `overrides.json` and **immediately
republished**: the server rebuilds the manifest with overrides applied (the same
merge pipeline sync uses, so re-matches merge instantly) and publishes it in the
background (`spawn_kv_publish`): the JSON blob goes to KV (cache) AND the rows
are upserted into **D1** (the Worker's source of truth), then the state files
are pushed to the bucket and committed to git.

- The Worker reads **D1 first** (strongly consistent), so an edit is visible
  there immediately; the VPS site reads the files, so it sees the edit within
  30 s (its catalog cache).
- `POST /api/publish` does the same rebuild+publish **synchronously** — the
  admin UI uses it to confirm "Published to live site ✓" after saving, and the
  Dashboard's **Republish site** button forces it anytime.
- Only bucket-level changes need a `sync`: new/renamed files, re-probing, TMDb
  enrichment, version merging, trailers re-match.

## Encode providers (in-browser playback)

The site's player offers, per version, whichever provider has an encode:
**Server 1 = Vidara**, **Server 2 = content.st**, **Server 3 = legacy Vidmoly**
(only the ones that exist are shown; a single provider opens directly). The
admin panel's **Vidara** and **content.st** views (and `#/vidmoly`) show status,
storage, today's API budget and per-movie slots.

| | Vidara | content.st | Vidmoly (legacy) |
|---|---|---|---|
| API | keyed | **GET only** (`?key=`) | keyed |
| Remote add | `upload/url` | `upload/url?url=` | remote add |
| Status | list/info | `file/info` | list |
| Delete / rename | no rename | **no delete, no rename** | — |
| Subtitles | yes | **no** | — |
| Embed | `/e/<code>` | `/e/<code>` | `/embed-<code>.html` |
| Budget | — | — | 50 requests/day |

Rules for all three:

- **Uploads pick the smallest version** (`matcher::pick_upload_stream`) — the
  host re-encodes to 720p, so uploading a 4K remux is pure waste.
- **Auto-linking is resolution-aware** (`file_matches_stream` +
  `matcher::tier_allows_link`): a file is only linked to a slot whose resolution tier ≤
  the file's own tier, so a 1080p encode can NEVER land on a 4K slot (that was
  the "4K → Ready but plays 1080p" bug). Slots are considered
  lowest-resolution-first.
- **`sync` self-heals wrong links**: an entry whose file's resolution is LOWER
  than its slot is unlinked before auto-matching, then re-linked. Release-group
  noise ("DS4K", "UHDMovies") is ignored — explicit `2160p`/`1080p`/`720p`
  markers win over fuzzy "4K"/"UHD" words.
- **Status is served from local state** (`vidara.json` / `contentst.json`), never
  from the API per request. A `sync` refreshes statuses to respect quotas; the
  admin summary endpoints (`/api/<provider>/summary`) never call the provider,
  so the Dashboard can poll them freely. The admin server also runs a
  background **Vidara** sync every 30 min (first 15 s after boot) when
  `VIDARA_API_KEY` is set; content.st syncs only when you ask (`contentst sync`
  / the panel button).
- **Upload source URLs are the site's `/api/dl/<real filename>`**
  (`TENBIT_WORKER_URL` + the signed URL) — a real `.mkv` filename, so the host
  accepts it. One scheme that DID NOT work: *slug URLs* (`/api/dl/home?version=2160p`)
  — no extension → "FS: Not video file".
- **Filenames must contain NO special characters** (`#` especially). A host
  decodes `%23` back to `#`, which starts a URL fragment and truncates the
  path → "FS: Not video file". If a file starts with `#` (e.g. `#Home.2021…mkv`),
  rename it in the bucket first (`hf buckets cp` + `hf buckets rm`; Xet dedup
  makes it instant), then re-sync.
- **Failed entries** can be cleared with the admin **✗ Remove failed** button or
  `tenbit vidara remove-failed` / `tenbit contentst remove-failed`
  (`vidmoly prune-failed`) — no API calls spent, state re-published.
- The admin stats counter counts **FILES (version slots)**, not movies — a movie
  with a ready 4K encode AND an uploading 1080p encode shows both.

### content.st specifics

- Remote add is **`GET /api/upload/url?url=<signed /api/dl URL>`** → a
  `file_code` at once; `file/info` then reports `processing` → `ready`.
- There is **no delete endpoint and no subtitle upload**: `unlink` only drops the
  local mapping (remove the file in the dashboard), and subtitles stay Vidara's.
- **Every import is titled by content.st itself** (`Import from <host>` or a
  64-hex hash of the source URL) and there is no rename API — the filename on
  the host is not the release name. The stream path in `contentst.json` is what
  ties an encode to a movie; auto-linking only matches files you renamed in the
  dashboard, while the CLI's own uploads are tracked by stream path and need no
  match.
- An import that moves **0 bytes for 3 hours** is stalled (content.st accepts
  the link, then its fetcher does nothing — it can wedge for every link, even a
  public one; a healthy batch can also sit at 0 bytes for ~25 min while
  queued). `tenbit contentst sync` marks those `failed`; clear them with
  `tenbit contentst remove-failed` and queue again once imports work.
- The API is small and exact: `GET /api/account/info`, `GET /api/file/list`
  (`per_page=100`), `GET /api/file/info` (param `file_code`, not `file`),
  `GET /api/upload/url?url=`. `file/delete`, `file/rename`, `upload/sub`
  answer `{"status":404,"msg":"Unknown endpoint"}` — nothing else exists.
- **`file/info` takes at most 50 codes per call.** A larger batch answers
  `403 Forbidden`, and repeated failures block the API for a few minutes —
  `contentst sync` reads statuses from `file/list` first (one call) and only
  asks `file/info` for codes outside the list, in chunks of 50.
- Re-importing the same URL answers `{"status":400,"msg":"That link is already
  being imported."}` — wait for the first import, don't queue it twice.
- **The embed is an ad gate, not a player.** `contentst`'s page holds no stream
  address (`pcfg.src: null`, `needCheck: true`): the poster with a play button is
  a **4-click gate**, each click opening a smartlink pop-under, then `plan.after`
  injects a social bar. The site's player sandboxes **only** the content.st
  iframe (`allow-scripts allow-same-origin allow-forms allow-presentation`, no
  `allow-popups`/`allow-top-navigation`), so the pop-unders and redirects are
  blocked while the gate still advances (it counts every click whether
  `window.open` works or not). The in-page social bar/overlay may remain.
  Vidara's player shows its 404 page inside a sandbox, so it stays unsandboxed.
- **Downloads are owner-only by default.** The watch page's `pcfg` has
  `dl: false` for viewers (the uploader did not enable downloads), a `dlPage`
  (`/d/<code>`) and an empty `dlOwner`; `/d/<code>` answers `404 Not available
  — This video cannot be downloaded`. The owner/admin gets `dlOwner` — a direct
  download, one click, no ads (`lib/download.js`: "the owner gets the file at
  once"), which is the Download in the content.st dashboard. Enabling downloads
  on content.st makes `dl` true and sends viewers to `/d/<id>` (ad steps +
  ad-block check). There is **no download endpoint in the API**
  (`/api/file/download` and `/api/file/url` answer `Unknown endpoint`), so the
  CLI and the site cannot mint it without the owner's content.st session.
- **The gate is bypassable at the API level.** `POST /x/k/<code>` with a clean
  ad-block result — `{"bc":""}` — answers `{"ok":true,"src":"https://cdn.content.st/_t/<token>/s/<code>/<code>.m3u8"}`;
  the plan proof (`pd/pk/pe`) isn't required. That m3u8 needs
  `Referer: https://content.st/` (403 without) and its CORS allows only
  `https://content.st`, and the `.ts` segments need the same referer — so the
  direct URL can't be played from the site's origin without a VPS proxy.
  Logging in to content.st as the uploader (TheGT) is the clean path: the
  embed then has no ad plan and hands the `src` in the page.
- The embed's play button opens a pop-under ad (like Vidara's), so the player
  offers it as a second server, never as the only one.

### Vidmoly specifics (legacy)

- **50 API requests/day** — cache aggressively, never poll encodes. `status` is
  local; statuses refresh on a day-timescale via `vidmoly sync`.
- Browser playback is Vidmoly's embed only; its files are still uploaded by the
  provider (the old `/api/dl/<real filename>` scheme).

## Web streams (provider → Hugging Face)

Both providers transcode every import into an HLS rendition — the same file
the gated player streams. `--source vidara` (the workflow dispatch default)
converts Vidara renditions: the `/d/<file_code>` download page (downloads must
be enabled on the video/account) gates a tokenized HLS master behind an
arithmetic captcha image (`3 - 2 = ?`); `scripts/captcha_exemplars.json`
(template glyphs from labeled samples, kNN with shift-tolerant bitset
matching) plus a Tesseract fallback solve it, `/api/dl/verify` returns the
master (~8h token), and ffmpeg downloads the highest-bandwidth variant plus
every audio rendition as separate inputs (segments are downloaded with 16 parallel connections and concatenated
locally, then remuxed — Vidara's CDN throttles sequential fetching;
ffmpeg's own HLS path with `-allowed_segment_extensions …js
-extension_picky 0` remains as fallback, since Vidara serves TS as `.js`).
Captcha/verify calls retry with backoff on 403/429, and a wrong solve simply
fetches a fresh captcha. content.st remains available with `--source contentst`.
`scripts/web_streams.py` downloads that rendition with
ffmpeg and stores a clean, faststart MP4 in the bucket under
`web/<stream>.mp4`; the site then plays it straight from Hugging Face with no
content.st player, no 4-click gate and no pop-unders. `webstreams.json` maps
each stream to its clean file (size, duration, resolution).

**Run it on GitHub Actions only** — never on the Mac or the VPS: each rendition
is ~2–3 GB and the whole catalog is ~200 GB, which needs a runner's disk and
bandwidth. `.github/workflows/web-streams.yml`:

```bash
gh workflow run web-streams.yml -f limit=1 -f only='RRR'   # one movie (a test)
gh workflow run web-streams.yml -f limit=10                # a first batch
gh workflow run web-streams.yml                           # the rest (0 = all)
gh workflow run web-streams.yml -f force=true             # redo ready entries
```

- **Unattended mode (2026-12-14):** a `schedule` cron (`23 */5 * * *`) fires
  with no inputs every 5 hours; scheduled runs convert 20 titles (movies
  first, then episodes; `failed` entries retry), so the whole catalog
  finishes with no manual dispatching. After every conversion the script
  uploads `webstreams.json` to the HF bucket, and Pages reads that bucket
  copy first (KV is only a fallback) — no manual KV seeding. Runs also
  merge the bucket copy at startup, so a run killed at the 6h cap resumes
  instead of redoing finished files. Manual `workflow_dispatch` keeps the
  old inputs (limit default 0 = all remaining).
- **Bulletproofing (2026-12-14):** the script stops starting new titles
  after 300 minutes (`--max-minutes` default) so the publish steps always
  run inside the 6h job cap; each finished run chains the next batch
  itself (`gh workflow run`, limit=20) unless it wrote `catalog_complete`
  (nothing left, or only attempt-capped failures — titles stop retrying
  after 5 failed attempts across runs). A VPS cron watchdog
  (`/opt/tenbit/webstreams-watchdog.sh`, hourly) dispatches a batch when
  no run has started in 7h and none is queued/running — covering dropped
  crons and GitHub disabling schedules after 60 days idle. Fetch falls
  back to bucket copies of the state files if the VPS is unreachable, and
  Pages serves its last good webstreams copy if the bucket blips. The
  repo is private, so Actions-minutes quota is the pace limit — runs
  resume automatically when quota resets.
- The workflow fetches `contentst.json` + `vidara.json` + `manifest.json` + `webstreams.json`
  from the VPS, converts/upload, then scp's `webstreams.json` back, publishes
  all seven state files (`/api/publish`) and backs the state up to
  `state-backups`. The script preflights `HF_TOKEN` against `/api/whoami-v2`
  before downloading anything; an expired/revoked token fails the job fast
  (exit 2) and stops the self-chain instead of burning runner time on 401s.
- It resumes: an entry marked `ready` is skipped; a `failed` one is retried only
  with `--force`. One rendition at a time; the temp MP4 is deleted after upload;
  `--limit N` stops after N successes (the runner's 6-hour timeout is the cap).
- The stream address is not in the player page (`pcfg.src: null`): the script
  calls `POST /x/k/<file_code>` with a clean ad-block result (`{"bc": ""}`) and
  receives the direct m3u8. The m3u8 and its `.ts` segments require
  `Referer: https://content.st/` (403 without), which ffmpeg sends.
- **Quality:** it is content.st's transcode (usually 1080p, ~1.5–2.5 Mbps,
  ~2–3 GB) — not the 4K original; that is exactly the copy that streams
  smoothly on HF's ~2.1 MB/s CDN, and much smaller than the originals.
- **Storage:** ~200 GB extra in the bucket (which is already ~2.6 TB); HF
  public storage has no per-file limit, and the clean files are ordinary
  bucket objects.
- The site's **Watch in Browser** defaults to **Direct HF · no ads** when a
  clean MP4 exists; the server switcher keeps Vidara/content.st/Vidmoly as
  fallbacks. The `<video>` follows `/api/dl`'s 302 to the HF CDN, so the CSP
  `media-src` allows `https://*.hf.co`; nothing streams through the VPS.
- The legacy Cloudflare Worker reads the map from KV (`webstreams`) and serves
  the same direct source; the VPS site reads `webstreams.json`.

## Subtitles

Vidara's auto-generated WebVTT tracks are extracted by `subtitles.rs`, uploaded
to the HF bucket under `subtitles/<movie>/<lang>.vtt`, and tracked in
`subtitles.json` (`stream → vidara_file_code → tracks[]`).

```bash
tenbit subtitles status                 # coverage: streams with/without tracks
tenbit subtitles sync [--limit N] [--stream <path>] [--force] [--dry-run]
./tenbit subtitles sync                 # on the VPS (reads .env)
```

- The site serves them at `/api/subtitles/<path>` (local `/opt/tenbit/subtitles`
  first, then the bucket) and the player shows them as tracks when available.
- The pipeline is also a GitHub workflow (`subtitles-sync.yml`, every 6 hours +
  dispatch): it extracts on a runner, copies `subtitles.json` back to the VPS and
  commits it to the `state-backups` branch.
- Language slugs are disambiguated (`English`, `English (SDH)`, `Forced`), full
  dialogue is preferred over forced tracks, and transient errors back off rather
  than wipe the state.
- Marco/Friends-style external subtitles can be ingested with
  `scripts/subtitles_extract.py` or the admin Subtitles view's sync button.
- During a remote ingest, ffmpeg extracts embedded subtitle tracks in the same
  runner pass (`remote-ingest.yml` installs ffmpeg for exactly this).

## Remote media ingest (GitHub Actions)

The VPS cannot download a 4K file, unzip it and upload it (1 GB micro). The
**Remote Media Ingest** workflow does it on a runner:

```bash
gh workflow run remote-ingest.yml \
  -f url='https://…/movie.zip' \
  -f target_folder='movies/Movie Name (2024)' \
  -f extract_archives=true -f resync_vps=true -f runner_type=ubuntu-22.04
```

- `url` accepts one link or several (one per line — e.g. every season of a
  show), and multi-season batches run in **one runner** with a live unzip
  progress (%, MB/s, ETA). Peak disk stays under ~5 GB across seasons.
- It downloads with `aria2c`, unzips as a stream (no intermediate extraction),
  skips files already in the bucket, extracts embedded subtitles, and uploads to
  `target_folder`.
- After upload it can trigger `tenbit sync` on the VPS once (detached) so new
  titles appear immediately, and it commits `subtitles.json` to `state-backups`.
- The admin panel drives the same workflow: **Remote Ingest** in the top bar
  (`/api/actions/dispatch-ingest`), with live progress from
  `/api/actions/ingest-progress` (`IngestProgressView`) and job logs from
  `/api/actions/runs/{id}/logs`. The first use asks for a **GitHub token**
  (`x-github-token`, kept in `localStorage`; the server falls back to
  `GITHUB_TOKEN`) — without one the panel answers
  `GITHUB_TOKEN not configured`.
- `scripts/remote_ingest.py` is the runner script; `remote-ingest.yml` is the
  trigger + env. The runner defaults to Ubuntu 22.04 (1× quota); `macos-latest`
  is the "turbo" option (2.05 Gbps measured).

**YouTube cookies.** Trailer downloads (and the cloud trailer workflow) from
datacenter IPs hit YouTube's "Sign in to confirm you're not a bot". The admin
panel's **Cookies** button (`GET/POST /api/cookies/youtube`) saves a Netscape
cookies file to `/opt/tenbit/youtube-cookies.txt`; the CLI auto-detects it next
to the binary/`youtube-cookies.txt` or `/opt/tenbit/youtube-cookies.txt` and
passes `--cookies` to yt-dlp. `deno` is installed on the VPS because
YouTube's hardened player needs an external JS runtime to solve the
"n challenge" on datacenter IPs.

## Acquire resolver (`tenbit-acquire.service`)

The **Acquire** view in the admin panel searches an external source and resolves a
title to direct links. The resolver is `hdhub_agent.py` from the
[`archive`](https://github.com/angel2rider/archive) repo (`movies/`), running as a
localhost HTTP service on the VPS:

```
/opt/tenbit/acquire/
├── hdhub_agent.py        # the HTTP API (`serve --port 8377`)
├── hdhub4u_bypass.py     # the hubdrive -> hubcloud -> gamerxyt -> R2 chain
├── domains.json          # HDHub4u domain registry (rotates)
├── scripts/gmdecrypt.py  # greenmotors handle decode (imported lazily by the chain)
└── venv/                 # curl_cffi (Chrome TLS fingerprint; plain curl gets a CF challenge)
```

`/etc/systemd/system/tenbit-acquire.service` binds `127.0.0.1:8377`; the admin
server proxies it at `/api/acquire/*` (override the target with
`TENBIT_ACQUIRE_URL`). Check it with:

```bash
curl -s http://127.0.0.1:8377/health          # {"ok":true,"domain":"new18.hdhub4u.cl",...}
curl -s 'http://127.0.0.1:8377/search?q=fighter'
sudo journalctl -u tenbit-acquire -n 50
```

To update it, run `scripts/deploy-acquire.sh <archive-repo>/movies` — it copies
`hdhub_agent.py`, `hdhub4u_bypass.py` and `domains.json` to `/opt/tenbit/acquire/`
and restarts the service (`VPS_HOST`/`VPS_KEY` override the defaults). Always do
this after changing the resolver: a stale copy silently resolves fewer mirrors
(2026-12-15). The venv is created once:
`python3 -m venv venv && ./venv/bin/pip install curl_cffi`.

**Resolved links expire in 5–8 hours**, so send a link to Remote Ingest right
after resolving.

Mirror quality varies by host: R2 presigned and `*.workers.dev` links are
Range-capable (fast with aria2c's 16 connections); Google-hosted
(`video-downloads.googleusercontent.com`) and `transfer.it` links ignore Range,
so Remote Ingest detects that in its pre-flight and downloads them
single-stream (parallel connections only earn 429s). Opaque-token URLs are named
from the server's `Content-Disposition` (capped to the filesystem limit), not
from the token. Prefer the `Download File`/FSL mirror when a quality offers several. The HDHub4u chain works headless; sources that need a real
browser (Cloudflare clearance, e.g. `a.111477.xyz`) belong on a GitHub runner,
not the VPS.

## State redundancy & backup (the non-file data)

Everything about the catalog except the media files lives in **six small JSON
files**:

| File | Contents |
|---|---|
| `manifest.json` | the generated catalog (movies + shows + versions + tracks) |
| `overrides.json` | **every manual correction** — titles, TMDb ids, badges, hidden flags, version edits, trailer assignments |
| `vidara.json` | stream path → Vidara file code + encode status |
| `contentst.json` | stream path → content.st file code + encode status |
| `webstreams.json` | stream path → clean HF MP4 (`web/<stream>.mp4`) + size/duration |
| `vidmoly.json` | stream path → legacy Vidmoly code + status |
| `subtitles.json` | stream path → WebVTT tracks in the bucket |

These are kept in **three places** so losing any one of them loses nothing
(sync stays manual — none of this runs on a timer):

1. **Local disk** — the working directory of whichever machine synced last
   (`/opt/tenbit` on the VPS, `apps/tenbit-cli/` on the Mac).
2. **The HF bucket** (shared home) — `tenbit sync` **merges** the bucket state
   files into the local copies *before* doing work (local values win conflicts,
   remote-only entries are kept), and **pushes** all seven back after it
   finishes. The admin publish path (`POST /api/publish`, every edit) pushes
   too. This fixes split-brain: a machine that hasn't synced in a while starts
   from the freshest shared state, so it can never silently overwrite newer
   edits from the other machine.
3. **Private git** — after every sync and every admin publish, the CLI commits
   the seven files into `<repo>/state/` and pushes (`TENBIT_GIT_BACKUP_DIR` env
   var). Enabled on **both** machines: `run-mac.sh` sets it on the Mac (repo +
   GitHub credentials already there), and the VPS has a clone at
   `/opt/tenbit-backup` (`TENBIT_GIT_BACKUP_DIR=/opt/tenbit-backup` in
   `/opt/tenbit/.env`) authenticated with a write **deploy key**
   (`/root/.ssh/tenbit_github`, added via `gh repo deploy-key add --allow-write`).
   `git_backup` rebases onto the remote before committing so commits from the
   two machines never collide. Since you edit mostly on the VPS, its backups
   fire on every admin save. This gives a versioned, HF-independent copy with
   rollback history. `.github/workflows/nightly-sync.yml` (03:00 UTC) and
   `subtitles-sync.yml` also snapshot state to the `state-backups` branch.

**Recovery chain:** bucket/git has the seven state files → any machine runs
`tenbit sync` → D1 + KV republished → live site and admin panel back, with
every manual correction intact.

> **Run syncs from the right working directory.** On the VPS the authoritative
> state lives in `/opt/tenbit` (the systemd service's WorkingDirectory).
> `sudo bash -c "... tenbit sync"` starts in `/home/ubuntu`, so always
> `cd /opt/tenbit` first: `sudo bash -c "cd /opt/tenbit && set -a && source
> .env && set +a && ./tenbit sync"`. A sync from the wrong CWD creates a
> phantom empty `overrides.json` and can push it over the real one — if that
> happens, delete the bad copy from the bucket (`hf buckets rm
> hf://buckets/<bucket>/overrides.json`) and re-sync from `/opt/tenbit`.

## D1 (Cloudflare database) — the Worker's source of truth

- The catalog lives in the **D1 database `tenbit`** (`c6890343-5542-43a2-a0ff-8f92619b694f`, APAC).
  The CLI (`src/d1.rs`) upserts movies/versions/audio/subtitle rows + shows +
  provider rows + `meta` on every publish (sync, admin edit, republish); the
  Worker reassembles the exact manifest JSON from those rows and serves it
  D1-first. Verified byte-identical to the KV copy.
- The VPS site does **not** read D1 — it reads the six JSON files. Both see the
  same catalog because the CLI publishes to both.
- **Incremental publish:** each movie row has a `fingerprint` (hash of its JSON);
  unchanged movies are skipped, only changed/new ones are rewritten, and movies
  removed from the catalog are deleted. The publish log shows the split, e.g.
  `✓ Manifest written to D1 (0 changed, 54 skipped)`.
- **D1 has a write budget** — background provider syncs must not write per
  tick, and only a real change writes (`2d6d200`, `d326b5e`, `6a1ece8`).
- Schema is in `apps/tenbit-web/migrations/` (`0001_init.sql` = catalog,
  `0002_state_search.sql` = fingerprint + FTS5, `0003_drop_watch_progress.sql`
  / `0004_drop_favorites.sql` = removed those server features,
  `0005_tv_shows.sql` = shows, `0006_content_rating.sql` = age ratings).
  Apply/evolve with:
  `cd apps/tenbit-web && npx wrangler d1 migrations apply tenbit --remote`.
- **Search:** the Worker's `/api/search?q=` runs FTS5 over `movies_fts`
  (title + genres, unicode61 tokenizer, prefix match on the last token); the
  VPS site filters in memory.
- The Worker binding (`DB`) is in `wrangler.toml`; the CLI needs
  `CF_D1_DATABASE_ID` (same `CF_API_TOKEN`/`CF_ACCOUNT_ID` as KV — the token
  already has D1 Write).
- **Why:** D1 reads are strongly consistent — admin edits appear on the Worker
  instantly, ending the KV eventual-consistency lag that caused "edit saved but
  site still shows old data".

## Public site (tenbit-web)

```bash
cd apps/tenbit-web
npm run dev          # Vite (5173) + wrangler dev --local (8787) — Pages Functions API
npm run typecheck    # tsc --noEmit
npm run build        # vite build → dist/
npm run start        # node server.js — the live server (:8787; set DATA_DIR, e.g. .tenbit-web-data)
npm run deploy       # vite build && wrangler pages deploy  (burner-account Pages, see below)
```

**The live site is the Node server on the VPS**: `server.js`
serves the built SPA and the API from the seven state files in `/opt/tenbit`, and
the cloudflared tunnel exposes it at `tenbit.thegt.dpdns.org` (port 8787).

**Burner-account Pages deployment (2026-12-13).** `npm run deploy` publishes
`dist/` + `functions/` to a separate burner Cloudflare account as a **Pages**
project (`tenbit-web`, at `tenbit-web.pages.dev`; `npx wrangler login` OAuth —
no API token; verify with `npx wrangler whoami`). The API is Pages Functions:
`functions/api/[[path]].ts` delegates to `functions/_lib/handler.ts`, and
`functions/_middleware.ts` only injects the hero preload/catalog bootstrap into
`/`. There is no Worker deployment. `tenbit.dpdns.org` still resolves through
the old account/VPS. Its KV namespace is seeded by hand from `state/`
(`manifest`, `vidmoly`, `vidara`), the bucket's `contentst.json` and
`.tenbit-web-data/webstreams.json` — always pass `--remote` (Wrangler 4 `kv key
put` defaults to local storage). `HF_TOKEN` is a Pages secret
(`npx wrangler pages secret put HF_TOKEN --project-name tenbit-web`).
**Video is never proxied through Cloudflare**: `/api/dl` and `/api/stream`
return `302` to the HF CDN URL (content-length 0), on this deployment and
the VPS alike.

| Route | Purpose |
|---|---|
| `/api/library` | compact catalog for the first paint (`/api/movies` + `/api/shows` fallback) |
| `/api/movies` / `/api/movies/:id` | movies list / detail |
| `/api/shows` / `/api/shows/:id` / `/api/shows/:id/season/:n` | shows, seasons, episodes |
| `/api/search?q=` | title/genre search (in-memory on the VPS; FTS5 when D1 is populated) |
| `/api/manifest` | the whole manifest |
| `/api/vidara` / `/api/contentst` / `/api/vidmoly` | provider state maps |
| `/api/stream-url` | mint a signed `/api/dl` URL (`?movie=`, `?version=`, `?episode=`, `?stream=`) |
| `/api/stream/:slug`, `/api/dl/:slug` | **302 to a presigned HF CDN URL** — media never flows through the VPS |
| `/api/poster/*`, `/api/backdrop/*`, `/api/tmdb-image/*` | image relays |
| `/api/subtitles/*` | WebVTT (local dir first, then the bucket) |
| `/api/trailer/:slug` | trailer (Range-aware) |
| `/api/speedtest?size=` | 64 KB ping or 1/2/5/10 MB download for the speed test page |

The API is read-only (`GET`/`HEAD`; `POST` to any route answers `405`), rate
limited per IP (300/min; media redirects excluded), and CSP/headers are strict.
`/api/library` returns cards only (~68 KB), so the first paint does not download
the whole catalog.

**Pushing to `origin/main` deploys the site too.** `.github/workflows/deploy.yml`
builds the admin UI + the site SPA, cross-compiles the musl binary and then:
`scp server.js → /opt/tenbit/web/server.js`, `rsync dist/ →
/opt/tenbit/web/dist/`, `sudo systemctl restart tenbit-web.service`. Before
that step existed, the live site kept serving the October build while the repo
moved on.

### Publishing on FreeMilk (a second front door)

The site is a plain Node app, so it publishes as a FreeMilk **server app**: the
root `Dockerfile` builds `dist/` and `scripts/serve-web.mjs` starts
`apps/tenbit-web/server.js` (it also pulls the seven state files from the bucket
first — the image carries no state).

- **API keys** (Project Details → API keys): `HF_TOKEN` (required — the bucket
  is private) and optionally `STREAM_SIGNING_SECRET` (keeps `/api/dl` gated to
  signed URLs — use the value in `wrangler.toml`).
- `PORT` (8080) and `DATA_DIR` (`/app/data`) come from the Dockerfile;
  `STATE_REFRESH_SECONDS` (default 300) sets how often the catalog is refreshed
  — `0` pins it to the moment the container started.
- The CLI pushes the seven state files to the bucket after every sync **and** every
  admin publish, so edits reach a published site within `STATE_REFRESH_SECONDS`,
  with no redeploy.
- The app's **Run** uses `.freemilk/launch.json` → `npm run start:web` (build,
  then `scripts/serve-web.mjs` on port 8080).
- Run it locally the same way: `node scripts/serve-web.mjs` (state lands in the
  gitignored `.tenbit-web-data/`, port 8080), or `npm run start:web` from the
  repo root (build + serve).
- Differences from the VPS server: no D1 (the API is a pure read of the state
  files) and no embedded HTML catalog. Copied stream links use
  `window.location.origin`, so they point at whichever host served the page.

## Speed test (the site's player, in numbers)

`/speedtest` (and a card on every movie page) measures the line between the
visitor and the site: three 64 KB `size=probe` pings (latency + jitter), then a
2/5/10 MB download (5 MB default) from `/api/speedtest?size=…` (the server
writes a deterministic 64 KB chunk; no disk, no cache). The result is stored in
`localStorage` and the **Playback suitability** card compares it with the
selected version's bitrate (Flawless 4K / 100% Smooth / Smooth Playback /
Connection Too Slow), with a "run again" modal when the line changes. It is a
*site* measurement (it includes the VPS/tunnel), which is the right number for
the browser player; VLC/IINA measure their own path.

## Trailers

Trailers live in the bucket under `trailers/<name>.mp4`. The CLI matches them
to movies by slug; the site proxies them at `/api/trailer/:slug` (Range-aware);
the player plays them behind the content on the detail page. To update a
trailer, just re-upload the file with the same name into the bucket and re-run
a sync (or use the admin panel's trailer tools) — no code change needed.

The batch downloader (`download-trailers.sh`) reads `~/tenbit-trailers.txt`
(`Movie Name = YouTube URL`), downloads with yt-dlp, compresses with ffmpeg
(H.264 CRF 23, 1080p max, AAC 128k), and uploads to the bucket's `trailers/`
folder. Run it on a machine with yt-dlp + ffmpeg.

### Fetching a trailer from the admin panel (`trailer-fetch`)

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
huggingface_hub[cli]`) — not `pip install --user` — because the tenbit service
runs as root and can't see another user's site-packages (the trailer fetch
failed with `ModuleNotFoundError: huggingface_hub` until this was fixed).

**Datacenter IPs and YouTube's bot check:** YouTube often answers VPS/datacenter
IPs with "Sign in to confirm you're not a bot". The command prints a hint when
that happens. The fix is a browser cookies file: export cookies for youtube.com
(e.g. the "Get cookies.txt LOCALLY" extension), save it as
`youtube-cookies.txt` next to the CLI (or `/opt/tenbit/youtube-cookies.txt` on
the server), and retry — the command auto-detects both locations and passes
`--cookies` to yt-dlp. On a residential IP (e.g. the Mac) downloads usually
work without cookies thanks to the `web_embedded` player client.

On the VPS this is already configured: cookies live at
`/opt/tenbit/youtube-cookies.txt` (root-only) and `deno` is installed at
`/usr/local/bin/deno` — YouTube's hardened player needs an external JS runtime
to solve the "n challenge" on datacenter IPs (yt-dlp's "EJS" requirement).
The panel's **Cookies** modal can replace that file without SSH.

## Open-in-VLC / Open-in-IINA (macOS)

Both buttons launch a local player with the signed `/api/dl` URL:
`vlc://<percent-encoded URL>` and `iina://weblink?url=<percent-encoded URL>`.
`setup-vlc-scheme.sh` registers the `vlc://` handler (an AppleScript applet in
`~/Applications/OpenInVLC.app`) that decodes the payload and hands it to VLC;
it logs to `/tmp/openinvlc.log`.

> The URL must be percent-encoded: a browser re-parses `vlc://http://host/…` as
> `vlc://http//host/…` (the colon after the scheme is eaten), and VLC receives
> a broken path. Re-run `setup-vlc-scheme.sh` after changing it (the applet is a
> separate installed app, not rebuilt by this repo).

VLC/IINA can also just paste the copied stream URL into Open Network Stream.
There was no MPV button: MPV has no URL scheme to launch it, so a button could
never work.

## Deploying to the VPS

Everything deploys from `.github/workflows/deploy.yml` on a push to `main`
that touches `apps/tenbit-cli/**`, `apps/tenbit-admin/**`, `apps/tenbit-web/**`
or the workflow:

1. `npm ci` + build the admin UI (`tenbit-admin`) and the site (`tenbit-web`).
2. Cross-compile the CLI for `x86_64-unknown-linux-musl` (the admin UI is
   embedded into the binary at compile time).
3. `scp` the binary to `/tmp/tenbit-new`, move it to `/opt/tenbit/tenbit`, and
   restart `tenbit.service`.
4. `scp server.js` to `/opt/tenbit/web/server.js`, `rsync --delete dist/` to
   `/opt/tenbit/web/dist/`, and restart `tenbit-web.service`.

**Never build cargo on the VPS** (the 1 GB micro OOMs). The manual fallback is
in [credentials-and-env.md](credentials-and-env.md) → "VPS layout"; see also
[admin-panel.md](admin-panel.md) for the tunnel setup.

### Provider uploads need a reachable origin

Vidara/content.st uploads are *remote adds*: the provider downloads
`TENBIT_WORKER_URL/api/dl/<stream>` (signed with `STREAM_SIGNING_SECRET`) itself.
If that origin does not resolve publicly, the panel answers **502** and the
provider says `invalid url` / `Could not find that website` even though the
API keys are fine. Check with
`curl -I "$TENBIT_WORKER_URL/api/dl/anything"` (any HTTP answer beats no
answer). Since `tenbit.thegt.dpdns.org` lost its DNS record, the VPS `.env`
points at `https://tenbit-web.pages.dev`, which serves the same signed route.

## GitHub Actions (the other compute)

| Workflow | Trigger | What it does |
|---|---|---|
| `deploy.yml` | push to main (cli/admin/web/workflow paths) + dispatch | admin UI + site build, musl binary, deploys binary + site, restarts services |
| `remote-ingest.yml` | dispatch | aria2c + stream-unzip ingest to the bucket, ffmpeg subtitles, optional VPS sync |
| `subtitles-sync.yml` | every 6 hours + dispatch | Vidara WebVTT → bucket, `subtitles.json` → VPS + `state-backups` |
| `remux-media.yml` | dispatch | ffmpeg remux of a broken/corrupt stream, upload, VPS resync |
| `fetch-trailer.yml` | dispatch | yt-dlp + ffmpeg trailer → bucket |
| `nightly-sync.yml` | 03:00 UTC + dispatch | health check, state pull from the VPS → `state-backups` |
| `runner-benchmark.yml` | dispatch + push | aria2c bandwidth leaderboard across Linux/macOS/Windows runners |

## Admin panel

```bash
cd apps/tenbit-admin
npm install
npm run build        # → dist/ (embedded into the CLI binary)
npm run dev          # dev server on 5188, proxies /api → 8788
```

The panel can do **everything** the CLI can from a browser: sync, validate,
metadata edits, TMDb re-match, trailer assignment/fetch, version management,
show editing, deletions, Vidara/content.st/legacy Vidmoly uploads, subtitle
sync, remote ingest, YouTube cookies, and the **Analyze** tab (filename quality
guesser with optional Gemini AI). See [admin-panel.md](admin-panel.md).

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Site shows movies but stale | the site's 30 s catalog cache expired and the files are old → run `./sync.sh`; check that the sync pushed the state to `/opt/tenbit` (right CWD, see above) |
| `./run-mac.sh` says `port 8788 is held by another app` | another app (often a terminal agent/router) holds 8788 → stop it, or change `SERVE_PORT` |
| Admin "Upload" does nothing | the panel is not `tenbit serve` → `./run-mac.sh status` (it checks `/api/status` for `hf_bucket`) and restart |
| Admin upload button is disabled / upload fails with `CONTENTST_API_KEY is not set` | the VPS `.env` lacks `CONTENTST_API_KEY` → add it to `/opt/tenbit/.env`, restart `tenbit.service`; the provider summary shows `"configured": false` |
| The whole panel dies during a bulk upload | old `pick_upload_stream` recursion (`3e9a253`, fixed in `00abf67`) → deploy the current binary |
| content.st files sit at 0 bytes | content.st's importer can wedge (or is queued ~25 min). A 3-hour 0-byte import is marked `failed` by `contentst sync`; `contentst remove-failed` then re-queue |
| content.st titles are `Import from …` / a hash | content.st names imports itself and has no rename API → link/queue by stream path; renamed dashboard files auto-link, others need `contentst link <movie> <code>` |
| A content.st movie has no Server 2 in the player, but the host says `ready` | its status in `contentst.json` is still `processing` (the panel syncs Vidara, not content.st) → `sudo bash -c "cd /opt/tenbit && set -a && . ./.env && set +a && ./tenbit contentst sync"` on the VPS |
| content.st shows `failed` imports (HTTP 403) | dead duplicate imports — the film has a working encode | ignore them; remove them in the content.st dashboard (no delete API) |
| Vidara/content.st says "That link is already being imported" | the same source URL is queued twice → wait for it, or `link` the existing code |
| Vidara upload fails `File too large` | the version is over 15 GB → queue picks the smallest version; `contentst queue --max-size 10` lowers it |
| `FS: Not video file` on a provider | the filename has `#` or the URL has no extension (slug) → rename in the bucket / use `/api/dl/<real filename>` |
| 4K encode "Ready" but plays 1080p | a low-resolution file linked to a high slot → `vidara sync` / `contentst sync` self-heals (tier rules) |
| `720p` badge on a 1080p file | old height-first tier (fixed in `35abfad`-era probes) → re-sync the movie |
| Posters look stale after a TMDb rematch | TMDb's CDN caches images ~1 year. Both UIs cache-bust with the manifest timestamp; the admin API is `no-store`, the admin UI appends `?_ts=<now>`. Purge the Cloudflare zone cache if it persists |
| Admin API answers 4-hour-old JSON | Cloudflare's zone cache on the tunnel → the API sends `no-store` and the UI cache-busts; never re-add long cache headers to the admin API |
| "Analyze shows AI pass failed" | Gemini model retired or key invalid → update `GEMINI_MODEL` / `GEMINI_API_KEY`; rules still work |
| "Analyze takes a while with AI on" | the Gemini call adds ~1–3 s; use `--no-ai` for instant rule-based results |
| `/api/dl/<file>` 404s | the path in the URL must match the bucket path exactly (folder + filename, URL-encoded). Unknown files 404; TMDb `t/p/` paths route to `image.tmdb.org` |
| `/api/dl/...` 403 | missing/expired `expires` + `sig` (`STREAM_SIGNING_SECRET` differs between the site and the CLI, or the link is older than 24 h) |
| `/api/dl/...` 429 | the per-IP rate limit (60/min) → a player making many range requests should not hit it; check the site/VPS log for a scraper |
| Admin asks to log in repeatedly | Google OAuth cookie scoped to the public domain → use the bearer token locally; check the OAuth client's redirect URI |
| Admin panel shows an old poster after a rematch | Cloudflare's edge cache on the tunnel may hold it; the admin UI cache-busts every GET, so a refresh fixes it, or purge the zone |
| `cargo run -- sync` KV/D1 step fails | wrong `CF_KV_NAMESPACE_ID` / `CF_API_TOKEN` / `CF_D1_DATABASE_ID`, or D1 write limit reached — the CLI pushes via REST, not `wrangler` |
| VLC "scheme does not have a registered handler" | `setup-vlc-scheme.sh` not run (or not re-run after a change), or the browser blocked the scheme |
| VLC says it cannot open the stream | the URL was not percent-encoded (the browser ate the `:` after `vlc://`), or the copied URL expired |
| 4K stalls in IINA/VLC every few seconds | HF's US CDN caps at ~2.1 MB/s from India; the bitrate exceeds it (see "Streaming performance"). Use the 1080p version, raise IINA's network buffer, or move the file to R2 |
| `d1: too many writes` / `too many reads` | a bulk publish or background provider sync — the CLI publishes incrementally; avoid `--force` republishes |
| `hf buckets rm` / upload `PermissionError` | a runner/user cannot see the file; check the token's write scope and the path |
| The site deploy succeeded but the site is old | the deploy step did not run (path filter) → check `deploy.yml` ran the "Deploy the public site" job; otherwise scp/rsync manually |
| `tenbit-web.service` is not running | `sudo systemctl status tenbit-web.service`; the site needs `/opt/tenbit/web/{server.js,dist}` and `HF_TOKEN` in `/opt/tenbit/.env` |
| FreeMilk page shows an empty library | `HF_TOKEN` not entered, or `STATE_REFRESH_SECONDS=0` with an empty `/app/data` → check the container logs |
| Sync created an empty `overrides.json` | sync ran from the wrong directory (`/home/ubuntu` instead of `/opt/tenbit`) → delete the bad copy from the bucket and re-sync from `/opt/tenbit` |
| Trailers fail with "Sign in to confirm you're not a bot" | YouTube checks datacenter IPs → Cookies modal / `youtube-cookies.txt`, and `deno` must be installed |
| Trailer fetch fails `ModuleNotFoundError: huggingface_hub` | the `hf` CLI was installed with `pip install --user`, invisible to the root service → install it system-wide |
| Remote Ingest says `GITHUB_TOKEN not configured` | enter a GitHub token in the Remote Ingest modal (or set `GITHUB_TOKEN` in `/opt/tenbit/.env`) — it needs Actions write on this repo |
| Remote Ingest dispatched but never starts | the token lacks Actions write, or the repo's Actions are disabled → check the run on GitHub |

## Streaming performance (HF CDN throughput — measured 2026-08-17)

HF bucket storage serves byte-ranges from `us.aws.cdn.hf.co` (US AWS,
Xet-backed — see the `xet-reconstruction-info` response header). From India
that leg caps at **~2.1 MB/s (~16 Mbps) per connection**, verified from the
Mac AND the Oracle VPS, direct and proxied, fresh and persistent connections,
parallel or not.

The 302 to HF's CDN is NOT the bottleneck (a proxy measured *slower* than the
direct redirect). The HMAC signing, the rate limits and the single `HEAD` that
resolves each file's CDN URL (cached 15 min) are all confirmed non-causes.

Practical consequence: movies with bitrate **≤ ~15 Mbps stream smoothly**
(most 1080p, plus efficient 4K encodes like Endgame 6.0, Oppenheimer 7.3, Dune
9.9, #Home 8.8). Movies above ~16 Mbps **stutter in IINA/VLC** — Prestige 28.7,
Eyes Wide Shut 25.4, Wolf of Wall Street 23.2, Interstellar 19.8, and similar
high-bitrate 4K. Check the bitrate on the details page (and the Playback
suitability card) before streaming high-bitrate 4K.

Mitigations (in order): 1) pick the 1080p / lower-bitrate version in the
quality selector for multi-version movies; 2) raise IINA's network buffer for
borderline titles (15–19 Mbps); 3) re-test HF throughput occasionally — it may
recover if HF's CDN routing changes. The durable fix, if wanted later, is
moving high-bitrate 4K to Cloudflare **R2** (~$0.015/GB/mo, same network as
the worker, no egress fees) or generating ~8 Mbps streaming encodes on HF.

## Privacy hardening (identity protection)

The public site (`tenbit.thegt.dpdns.org`, or the FreeMilk host) is the only
public-facing surface. What is done and what remains:

**Done:**
- **Off the name-bearing URL** — the Worker's `workers.dev` subdomain (which
  carried the owner's real name) is disabled (`workers_dev = false`), and the
  live site is the VPS Node server on `tenbit.thegt.dpdns.org`.
- **Self-hosted fonts** — the site ships one file,
  `apps/tenbit-web/public/fonts/Inter-latin-wght.woff2` (the official variable
  Inter, weights 100–900, declared as `font-weight: 100 900`; preloaded from
  `index.html`). No Google Fonts request per visitor (previously every page
  load sent the site's URL to Google as a Referer). The old per-weight files
  were all the same 25 KB regular cut, so every heading was rendered
  faux-bold; the variable build fixed that on 2026-12-10. (The admin panel
  keeps its own static Inter + Playfair Display files.)
- **No-referrer everywhere** — `<meta name="referrer" content="no-referrer">`
  in `index.html`, plus `Referrer-Policy: no-referrer` + `X-Content-Type-Options:
  nosniff` headers on every response (API JSON, SPA HTML, assets), in
  `server.js`, the Worker and `public/_headers`.
- **CSP** — `public/_headers` and the Worker send the strict policy:
  `default-src 'self'; script-src 'self'
  'sha256-kvRSfuK2re7aQpf1DGtuDbCleWiSdrATMAoyJJ3XqHs='; style-src 'self'
  'unsafe-inline'; img-src 'self' data: blob: https://content.st
  https://*.content.st; font-src 'self'; media-src 'self' blob:; frame-src
  'self' https://vidara.to https://*.vidara.to https://content.st
  https://*.content.st https://vidmoly.me https://*.vidmoly.me https://vidmoly.biz
  https://*.vidmoly.biz blob:;
  connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self';
  frame-ancestors 'none'`, with `X-Frame-Options: DENY`. The theme pre-paint
  snippet is inlined in `index.html`; its exact SHA-256 is allowlisted in
  `script-src`, so the CSP stays strict.
  **Known divergence:** the live `server.js` still sends a looser policy
  (`script-src 'self' 'unsafe-inline'`, `img-src`/`media-src`/`connect-src`
  allow `https:`, `X-Frame-Options: SAMEORIGIN`) — tighten it to the strict
  policy (and the hash) when the inline snippet is verified against it; it is
  the one remaining privacy gap on the live site.
- **Signed stream URLs** — when `STREAM_SIGNING_SECRET` is set, every
  `/api/dl` + `/api/stream` request must carry `expires` + `sig`, where
  `sig = HMAC-SHA256(secret, "<bucket path>:<expires>")`. The frontend mints
  URLs via `GET /api/stream-url` (per-file, 24h expiry — shared links expire
  and can't be repurposed for other files); the CLI signs provider
  remote-upload URLs with the same message format; trailer URLs are signed by
  the Worker in `handleTrailerResolve`. Unsigned/tampered/expired → 403. If the
  secret is unset anywhere, signing is simply disabled there (backwards
  compatible). Keep the secret in sync in: `wrangler.toml [vars]`, VPS
  `/opt/tenbit/.env`, `run-mac.sh` (plist env) and FreeMilk (API key).
  **If you rotate it, update all four.**
- **Per-IP rate limits** (in-memory, best-effort): the Worker throttles
  `/api/stream-url` minting at 30/min and stream endpoints at 60/min; the VPS
  site applies 300/min to its API and exempts media redirects (a player makes
  many range requests). Counters are per-process/isolate, so this throttles
  single-process bursts but is not a hard fleet-wide limit — the HMAC signature
  gate is the real protection.
- **TMDb host stripped from API JSON** — `tmdbPosterUrl`/`tmdbBackdropUrl`
  (and full-URL `poster`/`backdrop` overrides) are rewritten to bare `/t/p/...`
  paths, so `image.tmdb.org` never appears in API responses. The frontend
  routes those through `/api/tmdb-image/` (which accepts full URLs, bare
  `t/p/...` paths, and bare filenames).
- **Media/posters/trailers do not expose HF** — the browser reaches
  `tenbit.thegt.dpdns.org` and `us.aws.cdn.hf.co` (the 302 for media) only;
  the bucket name and file list never appear in API JSON. Stream responses
  carry only whitelisted headers (no backend headers), and error messages don't
  include the bucket name.
- No emails / account names / identifying meta in the page source (verified).

**Remaining (user's choice — see conversation):**
- `tenbit.thegt.dpdns.org` is on the same Cloudflare account as the admin
  panel (`panel.thegt.dpdns.org` / `admin.thegt.dpdns.org` on the
  `thegt.dpdns.org` zone) — an investigator who finds the public site could
  connect the two via the account and reach the admin panel (which ends at a
  Google login). "tenbit" is also the product name (not a personal identifier),
  which is the point of this domain. A fully neutral domain (WHOIS privacy,
  separate account) would be the ultimate step if this ever matters.
- `panel.thegt.dpdns.org` / `admin.thegt.dpdns.org` / `micro.thegt.dpdns.org`
  hostnames contain the username "thegt" (left as-is for now).
- `HF_TOKEN`/`TMDB_API_KEY` are `[vars]` in `wrangler.toml` (server-side only,
  not client-visible; could move to `[secrets]` for account hygiene). The VPS
  `.env` holds them in plain text, root-readable.
