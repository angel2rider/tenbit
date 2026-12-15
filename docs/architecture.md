# Architecture

## The repository

```
tenbit/
├── apps/
│   ├── tenbit-cli/              # Rust CLI — the brain (ingest, admin server, providers)
│   │   ├── src/
│   │   │   ├── main.rs          # clap dispatch for every command, .env loading
│   │   │   ├── scanner.rs       # bucket scan, probes, TMDb enrich, movies + shows, manifest
│   │   │   ├── hf.rs            # HF bucket API (tree listing, download/upload, trailer + show discovery, slugify)
│   │   │   ├── tmdb.rs          # TMDb client (movie + TV search/details) and smart matching
│   │   │   ├── manifest.rs      # manifest types, validate, inspect
│   │   │   ├── overrides.rs     # overrides.json read/apply (manual corrections win)
│   │   │   ├── server.rs        # admin panel: axum API (:8788) + embedded React UI
│   │   │   ├── analyze.rs       # filename analyzer: rules + bitrate heuristics + Gemini AI
│   │   │   ├── vidara.rs        # Vidara provider (remote add, status, linking, embeds)
│   │   │   ├── contentst.rs     # content.st provider (same shape, GET-only API)
│   │   │   ├── vidmoly.rs       # legacy Vidmoly provider + resolution_tier
│   │   │   ├── matcher.rs       # shared provider matching (tokens, tiers, pick_upload_stream)
│   │   │   ├── d1.rs            # publish manifest + provider rows + FTS to D1 (by fingerprint)
│   │   │   ├── state_backup.rs   # seven state files: bucket pull/push + git backup
│   │   │   ├── probe.rs         # ffprobe over HTTP ranges, width-first resolution_tier
│   │   │   ├── subtitles.rs     # Vidara WebVTT → bucket, subtitles.json
│   │   │   ├── trailer.rs       # yt-dlp + hf CLI trailer fetch (1080p mp4)
│   │   │   ├── remover.rs       # delete a movie/show: bucket files, state, D1
│   │   │   ├── log.rs           # live console log (seq-numbered lines for /api/logs)
│   │   │   └── utils.rs         # small shared helpers
│   ├── tenbit-web/              # the public site: React SPA + Node server + Pages Functions (burner-account deploy)
│   │   ├── server.js            # the LIVE site (zero deps, Node, :8787)
│   │   ├── worker/index.ts      # legacy Cloudflare Worker (same API, D1 + KV)
│   │   ├── src/                 # React SPA (home, movie, show, speedtest)
│   │   ├── migrations/          # D1 schema (0001 catalog → 0006 content rating)
│   │   ├── public/              # _headers (CSP), fonts, robots.txt
│   │   └── wrangler.toml        # Worker bindings + vars (legacy deploy)
│   ├── tenbit-admin/            # React admin panel → dist/, embedded into the CLI
│   │   └── src/components/      # Dashboard, Movies, Vidara, content.st, Subtitles, Analyze, editors, modals
│   └── shared/types/            # shared TypeScript types (site + admin)
│
├── scripts/
│   ├── serve-web.mjs            # FreeMilk entrypoint: pull state, run server.js, refresh on a timer
│   ├── remote_ingest.py         # aria2c + streaming unzip ingest (GitHub runner)
│   ├── subtitles_extract.py     # embedded subtitle extraction (ingest runner)
│   ├── web_streams.py          # content.st rendition -> clean HF MP4 (`web/`)
│   ├── remux_stream.py          # ffmpeg remux (repair corrupted audio)
│   ├── benchmark_runner.py      # runner bandwidth benchmark
│   └── benchmark_summary.py     # benchmark leaderboard
├── .github/workflows/           # … + web-streams.yml (renditions -> HF)
│
├── .github/workflows/           # deploy, remote-ingest, subtitles-sync, remux-media,
│                                # fetch-trailer, nightly-sync, runner-benchmark
├── docs/                        # this documentation
├── shared/types/                # TS types reused by the apps
├── run-mac.sh                   # launchd-managed admin panel (Mac)
├── sync.sh                      # one-shot CLI sync with hardcoded credentials
├── download-trailers.sh         # yt-dlp + ffmpeg batch trailer pipeline
├── setup-vlc-scheme.sh          # registers the `vlc://` URL scheme handler (macOS)
├── Dockerfile                   # FreeMilk server app (build SPA, run server.js)
└── state/                       # git backup of the state files (manifest.json tracked)
```

## Data flow: ingest (`tenbit sync`)

1. `state_backup::pull_state_from_bucket` merges the bucket copies of
   `overrides.json`, `vidara.json`, `contentst.json`, `vidmoly.json`,
   `webstreams.json` and `subtitles.json` into the local files — it never
   blindly overwrites local state. Overrides are a field-level union with local
   values winning conflicts; timestamped state files use the newer copy as the
   base but keep entries that exist only in the other copy. A machine that has
   not synced in a while still picks up remote entries without clobbering
   newer local edits (such as manual TMDb matches).
2. `tenbit sync` lists the HF bucket tree (`/api/buckets/.../tree?recursive=1`,
   paginated). Movie **folders** are grouped by folder name; files inside are
   classified (video, poster, nfo, trailer, subtitle). Bucket-layout roots
   (`movies/`, `web/`) are stripped before title parsing, so a folder ingest
   like `movies/Kaithi (2019)/Kaithi...mkv` resolves as **Kaithi**, not
   `Movies/Kaithi`. Direct-HF conversion mirrors under `web/` are skipped by
   both movie and TV discovery — they are overlaid onto the original entry via
   `webstreams.json`, never added as their own catalog items. Cached movies
   left with a `web/` primary stream are rebuilt from their real files so the
   original becomes primary. TV **show folders** are discovered separately
   (`hf::discover_tv_shows`) and grouped into seasons and episodes.
3. Each video file is **probed without downloading**: ffprobe reads remote media
   over HTTP range requests (headers + index only). Probes are cached, so
   unchanged files are never re-probed; `--force` re-probes everything.
4. Movies are **enriched with TMDb**: the filename is parsed (title/year),
   TMDb is searched, and the best match's poster/backdrop/overview/rating/
   genres/content rating are stored. `overrides.json` is applied afterwards and
   always wins.
5. **Multiple versions** (1080p + 4K of the same movie) are merged into one
   entry with a `versions` array when they share a TMDb id **or** the same
   title + year (the title fallback covers duplicates that never matched).
   Same-titled movies matched to *different* TMDb entries are never merged by
   title. The merge pipeline is shared by sync and the admin publish path
   (`apply_merges_and_overrides`), so a TMDb re-match merges instantly.
6. **Gemini smart-match** (`analyze::gemini_identify_movie`): when TMDb's
   rules-based search finds nothing, Gemini (`GEMINI_API_KEY`) identifies the
   movie from the raw filename and TMDb is retried with the canonical title.
   Non-fatal: no key or a failed call leaves the movie unmatched.
7. Trailers: the bucket's `trailers/` folder is matched to movies by slug, and
   a matched trailer becomes the movie's `trailer` field. Subtitles live under
   `subtitles/` and are tracked in `subtitles.json` by `subtitles.rs`.
8. The manifest is written to `manifest.json` and published: first to **D1**
   (`d1.rs`, movies/versions/tracks/shows + `movies_fts` + a `meta` row) and
   to **KV** (`manifest` — the cache), then to the bucket
   (`state_backup::push_state_to_bucket`), then git (`state/`).
9. Provider state is refreshed by `vidara sync` / `contentst sync` (statuses,
   auto-linking), never per request — those APIs have quotas. The admin server
   runs a background **Vidara** sync every 30 min (the first 15 s after boot)
   when `VIDARA_API_KEY` is set; content.st syncs only on demand.

## Data flow: serve (the live site)

`server.js` on the VPS (port `8787`, behind cloudflared at
`tenbit.thegt.dpdns.org`) serves the built SPA and the whole read API from the
six JSON files in `/opt/tenbit` (or `DATA_DIR`). It has **no D1 and no KV**: its
catalog is the files, reloaded every 30 s (`loadCatalog` cache).

| Route (site) | Purpose |
|---|---|
| `/` and SPA paths | the React app (`/movie/:id`, `/show/:id`, `/speedtest`) |
| `GET /api/manifest` | the whole manifest |
| `GET /api/library` | **compact catalog** (cards/hero fields only, ~68 KB) — what the UI fetches first |
| `GET /api/movies`, `/api/movies/:id` | movies list / detail |
| `GET /api/shows`, `/api/shows/:id`, `/api/shows/:id/season/:n` | TV shows, seasons, episodes |
| `GET /api/search?q=` | title/genre search (in-memory filter on the VPS) |
| `GET /api/vidmoly`, `/api/vidara`, `/api/contentst` | per-movie provider state (files) |
| `GET /api/webstreams` | clean HF MP4 map (`web/<stream>.mp4`) |
| `GET /api/stream-url?movie=&version=` (`?episode=`, `?stream=`) | mint a signed `/api/dl` URL |
| `GET /api/stream/:slug`, `/api/dl/:slug` | **302** to a presigned HF CDN URL (`us.aws.cdn.hf.co`) — media never touches the VPS |
| `GET /api/poster/*`, `/api/backdrop/*` | image relay (bucket, or a 302 for TMDb paths) |
| `GET /api/tmdb-image/*` | TMDb image relay |
| `GET /api/subtitles/*` | WebVTT from `/opt/tenbit/subtitles` or the bucket |
| `GET /api/trailer/:slug` | trailer video (Range-aware relay) |
| `GET /api/speedtest?size=` | 64 KB `probe` ping or 1/2/5/10 MB download for the site's speed test |

The API is **read-only**: `GET`/`HEAD` only (`OPTIONS` for CORS preflight),
`405` for anything else, and rate-limited per IP (300/min; media redirects are
excluded). `/api/dl` requires the HMAC signature when `STREAM_SIGNING_SECRET` is
set (`expires` + `sig`, HMAC-SHA256 over `<path>:<expires>`); `/api/stream-url`
is the mint (a signed link can be shared, expires, and cannot be repurposed).

**Publish is observable in 30 s.** The CLI pushes the seven state files to the
bucket after every sync and every admin publish, and the site's `loadCatalog`
cache expires after 30 s, so an admin edit appears on the VPS site within half a
minute without a redeploy.

**FreeMilk is a second front door**: the root `Dockerfile` builds `dist/` and
`scripts/serve-web.mjs` pulls the seven files from the bucket at boot and every
`STATE_REFRESH_SECONDS` (default 300; `0` pins the catalog to boot), then starts
`server.js`. The container carries no state.

**The site also runs on Cloudflare Pages** — deployed manually (`npm run deploy`:
`wrangler pages deploy dist`, Wrangler OAuth login, no API token) to a separate
**burner Cloudflare account** (project `tenbit-web`, `tenbit-web.pages.dev`);
the custom-domain zone still lives on the old account, so `tenbit.dpdns.org`
keeps serving from the VPS. The API is Pages Functions
(`functions/api/[[path]].ts` → `functions/_lib/handler.ts`, plus a root
middleware that only injects the hero preload/catalog bootstrap into `/`):
KV manifest first, bucket fallback; D1 exists but search falls back to the
in-memory filter until CLI publishing is retargeted to the burner account.
There is no Worker deployment anymore.
**Media is redirect-only on Pages too**: `/api/dl` and `/api/stream`
answer `302` to the presigned HF CDN URL and no video byte ever transits
Cloudflare — the domain was suspended once for proxying video, so this is a
hard rule on every deployment, VPS and Pages alike.

## Data flow: the admin panel (`tenbit serve`, :8788)

`tenbit serve` is one Rust binary (axum) serving the API and the **embedded**
React admin UI (`rust-embed` from `apps/tenbit-admin/dist` at compile time). The
build order matters: build the admin UI **before** cargo, or the binary is built
without it.

**Views** (`#/…` hash router): Dashboard, Library (movies + shows), Vidara,
content.st, Subtitles, Analyze, movie editor (`#/editor/<id>`), show editor
(`#/show-editor/<id>`). The top bar adds **Remote Ingest** (dispatch a GitHub
Actions ingest, with live progress), **Cookies** (YouTube cookies for yt-dlp),
and the current run.

**API** (under `/api`, bearer token when `TENBIT_ADMIN_TOKEN` is set, Google
OAuth on the public hostname; every response `Cache-Control: no-store`):

| Group | Routes |
|---|---|
| health / console | `GET /status`, `GET /logs?after=N`, `GET /commands`, `POST /run` |
| auth (public) | `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout` |
| library | `GET /movies`, `GET /movies/{*id}`, `PUT /movies/{*id}`, `DELETE /movies/{*id}`, `POST /movies/{*id}/split`, `POST /movies/{*id}/versions`, `GET /shows`, `GET /shows/{*id}`, `PUT /shows/{*id}`, `DELETE /shows/{*id}` |
| TMDb | `GET /tmdb/search`, `GET /tmdb/search-tv`, `POST /tmdb/rematch`, `POST /tmdb/rematch-tv` |
| analyze / trailers | `POST /analyze`, `GET /trailers`, `POST /trailers/assign` |
| publish | `POST /publish` (synchronous rebuild + D1/KV publish) |
| providers | `/vidara/*`, `/contentst/*`, `/vidmoly/*` — `summary`, `upload`, `bulk-upload`, `refresh`, `mark-ready`, `link`, `unlink`, `remove-failed` (Vidmoly: `prune-failed`) |
| subtitles | `GET /subtitles/overview`, `GET /subtitles/progress`, `POST /subtitles/sync` |
| GitHub Actions | `POST /actions/dispatch-ingest`, `POST /actions/dispatch-subtitles`, `GET /actions/runs`, `GET /actions/runs/{id}/jobs`, `POST /actions/runs/{id}/cancel`, `GET /actions/runs/{id}/logs`, `GET /actions/ingest-progress`, `POST /actions/probe-url` (alias `/ingest/probe-url`) |
| cookies | `GET/POST /cookies/youtube` |

The panel runs `sync`/`validate`/`doctor`/`trailers`/`trailer-fetch` as child
processes and streams their output to a live console. Every metadata edit writes
`overrides.json`, rebuilds the manifest with overrides applied (same merge
pipeline), publishes D1 + KV in the background, pushes the state files to the
bucket and commits `state/`. The GitHub Actions and cookies routes need a
GitHub token: the panel sends `x-github-token` (entered in the UI, kept in
`localStorage`), the server falls back to `GITHUB_TOKEN` in its environment.

## Encode providers (in-browser playback)

Three providers can hold an encode of a version, tried in this order by the
player: **Vidara** (`Server 1`), **content.st** (`Server 2`), legacy **Vidmoly**
(`Server 3`). The CLI's provider commands share one shape
(`status`, `sync [--force]`, `upload <movie>`, `link <movie> <code>`,
`unlink <movie>`, `publish`, `mark-ready [<movie>]`, `queue`, `remove-failed`;
Vidmoly has `prune-failed` instead of `remove-failed`).

| | Vidara (`vidara.to`) | content.st | Vidmoly (legacy) |
|---|---|---|---|
| API | GET with `api_key` | **GET only** (`?key=`) | keyed API |
| Upload | `upload/url` → file code | `upload/url?url=` → file code at once | remote add |
| Status | file list/info → processing/ready | `file/info` → processing/ready | list → processing/ready |
| Delete | — | **none** | — |
| Subtitles | **yes** (WebVTT via API) | **none** | — |
| Embed | `/e/<code>` | `/e/<code>` | `/embed-<code>.html` |
| Limits | 15 GB/file | 15 GB/file, no storage limit | 50 requests/day |

Rules that apply to all three (details in [operations.md](operations.md)):

- **Upload the smallest version** (`matcher::pick_upload_stream`): a host
  re-encodes to 720p anyway, so a 4K remux is waste and often fails the size
  cap.
- **Never link a file to a higher-resolution slot** (`tier_allows_link`): 1080p
  encodes can never fill a 4K slot. Matching is resolution-aware and considers
  the lowest slot first.
- **Link by stream path, not filename.** Vidara/content.st title imports
  themselves (`Import from <host>` or a hash of the source URL); the state files
  key on the movie's stream path.
- **Status comes from local state**, never from the API per request; a sync
  refreshes statuses to respect quotas.

## Web streams (content.st → HF)

The player's first source is **Direct HF**: `scripts/web_streams.py` downloads
content.st's HLS rendition of each ready import with ffmpeg (the `/x/k` clean
m3u8 + `Referer: https://content.st/`), stores `web/<stream>.mp4` in the
bucket, and records it in `webstreams.json`. The site's `server.js`/Worker
merge the map into `movie.webStream` / `version.webStream` /
`episode.webStream`; `WebPlayer` renders a native `<video>` on
`/api/dl/<web path>` (302 to the HF CDN, CSP `media-src https://*.hf.co`)
and defaults to it; the provider embeds remain fallbacks. The capture runs in
`.github/workflows/web-streams.yml` on a runner only (each file ~2–3 GB,
~200 GB for the catalog; the pipeline resumes from the state file).

## Filename analyzer (`analyze.rs`)

A quality guesser for any video filename — the admin **Analyze** tab and
`tenbit analyze <filename>` in the CLI. Two passes:

1. **Rules (always, deterministic):** resolution tier + exact dimensions from
   `2160p`/`1080p`/… and `WxH` tokens (width-first, so a 1920×1038 1.85:1 rip
   is `1080p`); codec (HEVC/H.264/AV1/VP9), HDR flavor (SDR/HDR10/HDR10+/Dolby
   Vision/HLG), bit depth, audio codec + channels (Atmos, TrueHD, DTS-HD MA,
   EAC3, AC3, AAC…), source (REMUX/BluRay/WEB-DL/WEBRip/HDTV/CAM), container,
   clean title + year. A bitrate estimate comes from size ÷ duration (or ~2 h
   assumed), plus a size-tier sanity check that flags a file far above its
   resolution's typical bitrate (likely a remux) or far below (likely a soft
   re-encode). A composite **quality score (0–100)** becomes Reference /
   Premium / High / Good / Fair / Low, with badges and a confidence figure.
2. **Gemini (optional):** with `GEMINI_API_KEY`, the filename + size + duration
   go to Gemini for a structured second opinion (`gemini-3.6-flash` by default,
   `GEMINI_MODEL` overrides). The AI **only fills gaps** — it never overrides a
   rule-parsed value — and transient errors (429/500/503) fall back silently.

## Where each piece runs

| Piece | Production home | Why |
|---|---|---|
| tenbit serve (admin) | Oracle VPS `140.245.223.105` (systemd `tenbit`), also the Mac (launchd) | always-on, small footprint |
| the public site (`server.js`) | the same VPS (`tenbit-web.service`, :8787) behind cloudflared; also FreeMilk | zero deps, reads the state files, 302 for media |
| Cloudflare Worker | Cloudflare edge (manual deploy) | legacy API at the edge; no longer the site |
| CLI sync / ingest | Mac, VPS, or a GitHub runner | stateless against the bucket |
| media pipelines | GitHub Actions runners | disk + bandwidth the 1 GB VPS does not have |
| Acquire resolver (`tenbit-acquire.service`) | Oracle VPS, `127.0.0.1:8377` | tiny HTTP+scrape work; the admin server proxies it at `/api/acquire/*` |

## Versioning & state files

| File | Owner | Purpose |
|---|---|---|
| `manifest.json` | CLI (in CWD) | generated catalog; published to D1 + KV |
| `overrides.json` | CLI / admin panel | manual corrections, always win |
| `vidara.json` | `vidara.rs` | Vidara file code + status per stream |
| `contentst.json` | `contentst.rs` | content.st file code + status per stream |
| `webstreams.json` | `scripts/web_streams.py` | clean HF MP4 (`web/<stream>.mp4`) + size/duration |
| `vidmoly.json` | `vidmoly.rs` | legacy Vidmoly code + status |
| `subtitles.json` | `subtitles.rs` | WebVTT tracks per stream |
| **D1 `tenbit`** | `d1.rs` | **the Worker's source of truth** — movies/versions/tracks/shows/provider rows + `movies_fts` |
| KV `manifest` | CLI | cache (the Worker's fallback) |
| KV `vidara` / `contentst` / `vidmoly` | CLI publish | provider maps (KV fallback) |
| `~/.tenbit/logs/serve.log` | launchd | admin panel logs |
| `apps/tenbit-cli/.probe-cache.json` (if present) | scanner | ffprobe cache to skip re-probing |

## State redundancy (the copies)

The catalog *definition* — the seven state files — is kept in **three places**
(`state_backup.rs`):

1. **Local disk** (the working directory of whichever machine synced last:
   `/opt/tenbit` on the VPS, `apps/tenbit-cli/` on the Mac).
2. **The HF bucket** — `pull_state_from_bucket` runs before each sync and
   merges the bucket copies non-destructively (local edits win conflicts,
   remote-only entries are adopted), so neither machine clobbers the other;
   `push_state_to_bucket` runs after every sync and every admin publish.
3. **Git** (`<repo>/state/`) — `git_backup` commits + pushes the files after
   each sync/publish when `TENBIT_GIT_BACKUP_DIR` is set. Both machines back
   up: the Mac (repo + GitHub credentials) and the VPS
   (`/opt/tenbit-backup`, write deploy key). `git_backup` rebases onto the
   remote first, so the two machines never collide.

**D1 + KV are derived** from those files: any machine runs `tenbit sync` (or
`tenbit vidara publish` / `tenbit contentst publish`) and both are back.

## Version labels & merging

Version labels (`1080p HDR`, `4K SDR`, …) are recomputed **width-first** from
the probed resolution on every sync: a 1920×1038 1.85:1 rip is `1080p` (not
`720p`), a 3840×1608 ultrawide is `4K`. Manual label overrides still win.

Merging: movies merge into one entry when they share a TMDb id **or** the same
title + year; `noMerge` always wins; two same-titled movies matched to different
TMDb entries stay separate. `POST /api/publish` (or any admin save) runs the
same merge pipeline, so a re-match merges without a full sync.
