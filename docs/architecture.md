# Architecture

## The apps

```
tenbit/
├── apps/
│   ├── tenbit-cli/          # Rust CLI — the brain (sync, serve, analyze, trailers)
│   │   ├── src/
│   │   │   ├── main.rs      # command dispatch: sync/validate/doctor/trailers/serve/analyze
│   │   │   ├── scanner.rs   # bucket scan + media probing + TMDb enrich + manifest gen
│   │   │   ├── hf.rs        # Hugging Face bucket API client (tree listing, resolve URLs)
│   │   │   ├── tmdb.rs      # TMDb search/details client + smart matching
│   │   │   ├── manifest.rs  # manifest types (movies, versions, audio/subtitle tracks)
│   │   │   ├── overrides.rs # overrides.json read/apply (manual corrections win)
│   │   │   ├── server.rs    # the admin panel HTTP server (port 8788) + /api/analyze
│   │   │   ├── analyze.rs   # filename analyzer: rules + bitrate heuristics + Gemini AI
│   │   │   ├── vidmoly.rs   # Vidmoly remote-upload integration
│   │   │   ├── d1.rs        # Cloudflare D1 publishing (upserts manifest + vidmoly rows)
│   │   │   ├── state_backup.rs # state redundancy: pull/push overrides+vidmoly to the bucket, git backup of all three state files
│   │   │   └── probe.rs     # ffprobe-over-HTTP media probing
│   ├── tenbit-web/          # Cloudflare Worker + React (the public site)
│   │   ├── worker/index.ts  # the Worker: API routes, media proxy, D1/KV reads, vidmoly
│   │   ├── migrations/      # D1 SQL migrations (0001_init.sql = catalog schema)
│   │   └── src/             # React SPA (home, movie details, dark/light themes)
│   └── tenbit-admin/        # React admin panel, built to dist/ and served by tenbit serve
│
├── docs/                    # this documentation
├── run-mac.sh               # launchd-managed start/stop/restart of the admin panel (Mac)
├── sync.sh                  # one-shot CLI sync with hardcoded credentials
├── download-trailers.sh     # yt-dlp + ffmpeg trailer pipeline (run on a VPS)
└── shared/types/            # shared TS types used by web + admin
```

## Data flow: ingest

1. `tenbit sync` lists the HF bucket tree (`/api/buckets/.../tree?recursive=1`).
2. Movie **folders** are grouped by folder name; files inside are classified
   (video, poster, nfo, trailer, subtitle).
3. Each video file is **probed without downloading**: ffprobe reads remote media
   over HTTP range requests (only headers + index at the start of the file).
   Probes are cached so unchanged movies are never re-probed.
4. Movies are **enriched with TMDb**: the filename is parsed (title/year), TMDb is
   searched, and the best match's poster/backdrop/overview/rating/genres are stored.
   `overrides.json` corrections are applied afterwards and always win.
5. **Multiple versions** (different qualities of the same movie, e.g. 1080p + 4K)
   are merged into one movie entry with a `versions` array when they share a
   TMDb id **or** the same title + year (title fallback — covers duplicates that
   never matched TMDb). The merge pipeline is shared between sync and the admin
   publish path (`apply_merges_and_overrides`), so a TMDb re-match in the admin
   panel merges instantly, without a sync. Same-titled movies matched to
   different TMDb entries are never merged by title.
5b. **Gemini smart-match:** when TMDb's rules-based search finds nothing,
   Gemini (`GEMINI_API_KEY`) identifies the movie from the raw filename and
   the search is retried with the canonical title (`analyze::gemini_identify_movie`).
6. The manifest is written to `manifest.json` locally and **published to Cloudflare**
   via REST (CF_API_TOKEN): the full JSON goes to KV (key `manifest`, a cache) and
   the rows are upserted into **D1** (the source of truth) — movies, versions,
   audio/subtitle tracks, plus `meta` counters. Vidmoly state is mirrored the same
   way (KV key `vidmoly` + `vidmoly_links` rows).
7. Trailers: the CLI reads the bucket's `trailers/` folder, matches trailer files to
   movies by slug/name, and writes the `trailer` field into the manifest.

## Data flow: serve (the site)

The live site is `server.js` on the VPS (port 8787, behind the cloudflared
tunnel at `tenbit.thegt.dpdns.org`): the same built SPA and API, served from
the five state files in `/opt/tenbit`. It is published a second time through
FreeMilk as a server app (root `Dockerfile` + `scripts/serve-web.mjs`). The
Cloudflare Worker (`worker/index.ts`) carries the same API as the older edge
deployment; **media no longer flows through it** (see the stream row below).

**Manifest/vidmoly reads are D1-first** (`fetchManifestFromD1` reassembles the exact
manifest JSON shape from the relational rows — verified byte-identical to the KV
copy). D1 is strongly consistent, so an admin edit appears on the live site
instantly, with no KV propagation lag. KV remains as a cache fallback, then the HF
bucket as a last resort.

**Publish is incremental:** every movie row stores a `fingerprint` (hash of its
serialized JSON). `push_manifest_to_d1` fetches the existing fingerprints, skips
unchanged movies, rewrites only changed/new ones (in the same per-movie
transaction as their search-index rows), and deletes movies that left the catalog
— an admin edit rewrites one movie, not the whole catalog (verified: republish
logs `0 changed, 54 skipped`).

| Route | Purpose |
|---|---|
| `/api/manifest` | raw manifest (D1 → KV → bucket) |
| `/api/library` | **compact catalog** for the public UI (~45 KB vs ~5 MB full manifest): cards/hero fields only. The Worker also embeds this JSON in the HTML shell (`#__TENBIT_LIBRARY__`) so React's first render needs no API round trip. Detail pages use the full per-title routes. |
| `/api/movies` | movies list (with versions merged, badges, trailer info) |
| `/api/movies/:path` | single movie detail |
| `/api/search?q=` | **FTS5 full-text search** over titles/genres (D1 `movies_fts`), falls back to in-memory filter |
| `/api/trailer/:slug` | proxy the movie's trailer video (Range-aware) |
| `/api/vidmoly` | cached Vidmoly status/embed map for movies |
| `/api/stream/:path`, `/api/dl/:path` | **media redirect** — answers `302` to a presigned HF CDN URL (`us.aws.cdn.hf.co`, resolved with one `HEAD`, cached 15 min), so the player streams straight from HF and nothing is proxied. When `STREAM_SIGNING_SECRET` is set, every request must carry `expires` + `sig` (HMAC-SHA256 over `<path>:<expires>`) — 403 otherwise; per-IP in-memory rate limit (60/min) as a soft second layer. |
| `/api/stream-url?movie=&version=` | mints a **signed, per-file** `/api/dl` URL (24h expiry) for copy/open/playlist/WebPlayer. Rate-limited (30/min/IP) because it can mint valid URLs. |
| `/api/poster/:path`, `/api/backdrop/:path`, `/api/tmdb-image/:path` | image proxies (posters/backdrops, incl. TMDb image CDN), cached in Cloudflare's edge cache via `caches.default` with long-lived `Cache-Control` |

The browser sees `tenbit.thegt.dpdns.org` (the VPS `server.js` through the
tunnel) or a published FreeMilk host. It *does* reach `us.aws.cdn.hf.co` for
media — `/api/dl/...` redirects there with a presigned URL — but the bucket
name, the file list and TMDb's host never appear in API JSON. The Worker's own
route lives on the `tenbit.dpdns.org` zone; `workers_dev` is disabled so the
name-bearing `*.workers.dev` URL no longer serves.

`server.js` mirrors the Worker's routes except `/api/library` (so the UI falls
back to `/api/movies` + `/api/shows`), the catalog embed in the HTML shell and
the D1 reads — it answers everything from the six state files, and its images
are redirected or relayed from the bucket.

## Data flow: admin panel

`tenbit serve` (port 8788) is a single Rust binary serving both the API and the
built `tenbit-admin` UI. It:

- runs `sync`/`validate`/`doctor`/`trailers`/`inspect` as child processes and streams
  their output to a live console (`/api/logs` polling),
- applies metadata corrections → `overrides.json`,
- re-matches movies to the correct TMDb id,
- assigns trailers from the bucket,
- manages Vidmoly remote uploads + auto-linking (`/api/vidmoly/*`),
- exposes `/api/analyze` (POST filename + optional size/duration) for the
  **filename analyzer** tab.

Auth is `Authorization: Bearer TENBIT_ADMIN_TOKEN`. On the VPS it's additionally
behind a Cloudflare Tunnel; Google OAuth is wired for the public hostname.

## Filename analyzer (`analyze.rs`)

A quality guesser for any video filename — used in the admin panel's **Analyze**
tab and via `tenbit analyze <filename>` in the CLI. Two passes:

1. **Rules (always, deterministic):**
   - Resolution tier + exact dimensions from `2160P`/`1080P`/… and `WxH` tokens.
   - Codec (HEVC / H.264 / AV1 / VP9), HDR flavor (SDR / HDR10 / HDR10+ / Dolby
     Vision / HLG), bit depth, audio codec + channels (Atmos, TrueHD, DTS-HD MA,
     EAC3, AC3, AAC…), source (REMUX / BluRay / WEB-DL / WEBRip / HDTV / CAM),
     container, clean title + year.
   - **Bitrate estimate** from size ÷ duration (or ~2h assumed runtime) plus a
     **size-tier sanity check**: it flags when a file's implied bitrate is far
     above the typical range for its resolution (likely a remux) or far below
     (likely a soft re-encode).
   - Composite **quality score (0–100)** → Reference / Premium / High / Good /
     Fair / Low, plus badges and a confidence figure.
2. **Gemini AI (optional):** when `GEMINI_API_KEY` is set, the filename + size +
   duration are sent to Gemini for a structured second opinion. The AI **only
   fills gaps** — it never overrides a rule-parsed value. Transient errors
   (429/500/503) fall back silently. Model default `gemini-3.6-flash`, overridable
   with `GEMINI_MODEL` (Google retires models periodically — see
   `docs/credentials-and-env.md`).

## Where each piece runs

| Piece | Production home | Why |
|---|---|---|
| tenbit serve (admin) | Oracle VPS `140.245.223.105` (systemd, `tenbit`), also the Mac | always-on, small footprint |
| tenbit-web worker | Cloudflare edge | global, cheap, proxied media |
| CLI sync | anywhere with the creds (Mac, VPS, CI) | stateless against the bucket |

## Versioning & state files

| File | Owner | Purpose |
|---|---|---|
| `manifest.json` | CLI (in CWD) | generated catalog; published to KV + D1 |
| `overrides.json` | CLI / admin panel | manual corrections, always win |
| **D1 database `tenbit`** | CLI `d1.rs` | **source of truth** — movies/versions/tracks/vidmoly rows + `movies_fts` (search); what the Worker serves |
| KV key `manifest` | CLI `kv` push | cache (D1 fallback) |
| KV key `vidmoly` | serve | cached Vidmoly status/embed map |
| `~/.tenbit/logs/serve.log` | launchd | admin panel logs |
| `apps/tenbit-cli/.probe-cache.json` (if present) | scanner | ffprobe cache to skip re-probing |

### State redundancy (the three copies)

The catalog *definition* — `manifest.json`, `overrides.json`, `vidmoly.json` —
kept in three places (`state_backup.rs`):

1. **Local disk** (CLI working dir on the machine that synced last)
2. **The HF bucket** — `pull_state_from_bucket` runs before each sync (so a
   stale machine picks up the freshest overrides/vidmoly state and can't
   clobber newer edits), `push_state_to_bucket` runs after every sync and
   every admin publish
3. **Git** (`<repo>/state/`) — `git_backup` commits + pushes the three files
   after each sync/publish when `TENBIT_GIT_BACKUP_DIR` is set. Both machines
   back up: the Mac (via `run-mac.sh`, repo + credentials) and the VPS
   (`/opt/tenbit-backup` clone, write deploy key). `git_backup` rebases onto
   the remote first so the two machines' commits never collide

Everything else (D1, KV, the live Worker) is *derived* and rebuildable from
these three files with one `tenbit sync`.
