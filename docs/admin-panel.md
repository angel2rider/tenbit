# Tenbit Admin Panel

The admin panel is a web UI for managing the library **from any device** — run
it on the VPS next to the CLI, or on the Mac with `./run-mac.sh`. It gives you:

- **Sync controls** — run `sync` / `validate` / `doctor` / `trailers` /
  `trailer-fetch` from the browser with a live console
- **Library** — every movie **and TV show**; edit metadata, years, overviews,
  genres, ratings, content ratings and badges
- **TMDb re-match** — search TMDb (movie or TV) and assign the right entry
  (fixes wrong matches like Ghajini 2008/2005)
- **Versions & merging** — rename/hide versions, split wrongly-merged movies,
  edit show seasons/episodes
- **Trailers** — see match status, assign one from the bucket, or fetch one
  from YouTube
- **Encode providers** — Vidara and content.st (and legacy Vidmoly at
  `#/vidmoly`): account, storage, budget, per-movie upload/queue/link/unlink
- **Subtitles** — coverage, sync from Vidara, progress
- **Analyze** — the filename quality guesser (rules + optional Gemini AI)
- **Remote Ingest** — dispatch a GitHub Actions media ingest and watch it
- **Cookies** — replace `youtube-cookies.txt` for trailer downloads
- **Deletion** — delete a movie/show: bucket files, state, D1 (with a confirm)

It is **embedded in the CLI**: one binary serves both the API and the built UI.

---

## How it works

```
Browser  ──(Cloudflare Tunnel / Google OAuth / bearer token)──►  tenbit serve (:8788)
                                                                    │
                                                                    ├── runs `tenbit sync/validate/doctor/...` as child processes
                                                                    │      └── streams output to the live console
                                                                    ├── reads/writes manifest.json + overrides.json
                                                                    ├── reads/writes vidara.json / contentst.json / vidmoly.json / subtitles.json
                                                                    ├── publishes D1 + KV (background) after every edit
                                                                    ├── dispatches GitHub Actions (ingest, subtitles)
                                                                    └── serves the UI embedded at compile time
```

### The overrides file

Every correction you make in the UI is stored in **`overrides.json`** (next to
`manifest.json`, in the CLI's working directory). Corrections are applied
**after** auto-detection on every sync, so they always win — and they survive
rebuilds, re-probes and TMDb re-enrichment. The file is plain JSON you can also
edit by hand:

```json
{
  "version": 1,
  "movies": {
    "Ghajini_2005_Remastered.mkv": {
      "title": "Ghajini (2005)",
      "tmdbId": 141052,
      "year": 2005,
      "hidden": false,
      "noMerge": false
    }
  },
  "shows": {
    "Breaking Bad": {
      "title": "Breaking Bad",
      "tmdbId": 1396
    }
  }
}
```

Per-movie fields: `title`, `year`, `tmdbId`, `overview`, `genres`, `rating`,
`contentRating`, `poster`, `backdrop`, `badges`, `trailer`, `hidden`,
`noMerge`, `versions` (keyed by stream path: `{ "label": ..., "hidden": ... }`).
Per-show fields mirror these (plus season/episode overrides).

- `hidden: true` — the movie is excluded from the library.
- `noMerge: true` — the movie is never merged with another entry sharing a
  TMDb id (splits wrongly-merged duplicates).

### Views

The hash router (`#/…`) remembers the last view in `localStorage`:

| Hash | View |
|---|---|
| `#/dashboard` | Dashboard: sync tasks, catalog stats, provider strips, Republish site |
| `#/movies` | Library: movies and shows, search, filters, bulk delete |
| `#/movies?tab=shows` | Library, shows tab |
| `#/vidara` / `#/contentst` | Encode provider views (`EncodeProviderView`) |
| `#/vidmoly` | legacy Vidmoly view (not in the top nav) |
| `#/subtitles` | Subtitle coverage + sync |
| `#/analyze` | Filename analyzer |
| `#/editor/<id>` | Movie editor (metadata, TMDb, poster, versions, trailer) |
| `#/show-editor/<id>` | Show editor (seasons, episodes, TMDb, trailers) |

The top bar adds **Remote Ingest** (dispatch + live progress), **Cookies**
(YouTube cookies), the active run, and Exit.

---

## Running it on the VPS

### 1. Build the admin UI (once)

```bash
cd apps/tenbit-admin
npm install
npm run build
```

This produces `apps/tenbit-admin/dist`, which is **embedded into the CLI
binary at compile time** (`rust-embed`). `run-mac.sh` builds it before cargo,
and so does `deploy.yml`; build it yourself before `cargo build` or the build
fails with `folder '../tenbit-admin/dist/' does not exist`.

`TENBIT_DIST_DIR` points the server at an on-disk dist instead (dev builds).
`serve --ui-dir` is accepted for compatibility but unused.

### 2. Build the CLI

```bash
cd apps/tenbit-cli
cargo build --release
```

### 3. Run the server

```bash
cd apps/tenbit-cli
HF_TOKEN=... \
HF_BUCKET=sacreblue/tenbit-bkp \
TMDB_API_KEY=... \
TENBIT_ADMIN_TOKEN=your-secret-token \
./target/release/tenbit serve --host 127.0.0.1 --port 8788
```

- Run from the same directory where `manifest.json` should live (usually
  `/opt/tenbit` on the VPS, `apps/tenbit-cli` on the Mac).
- `--host 127.0.0.1` + a tunnel keeps the server off the public internet.
- Omit `TENBIT_ADMIN_TOKEN` to disable token auth (not recommended if the panel
  is reachable beyond your tunnel).
- Auth is `Authorization: Bearer <token>`; with `GOOGLE_CLIENT_ID` configured
  (the public hostname), Google OAuth is used instead, with `/api/status`,
  `/api/auth/*` public so the UI can show the login screen.

### 4. Expose it with Cloudflare Tunnel + Access (recommended)

The panel should **only** be reachable through your tunnel, protected by
Cloudflare Access — that's the auth layer users actually log in through.

```bash
# Install cloudflared once
brew install cloudflared        # macOS
# or: sudo apt install cloudflared

# Point a hostname at the local server
cloudflared tunnel --url http://127.0.0.1:8788
```

Then in the **Cloudflare dashboard → Zero Trust → Access → Applications**,
create an application for your tunnel hostname (e.g. `panel.example.com`) with
your email/SSO as the policy. Cloudflare Access sits **in front of** the tunnel,
so every request is authenticated before it ever reaches your VPS — no code
changes needed. Keep `TENBIT_ADMIN_TOKEN` set as a second layer.

The live tunnel (`tenbit-admin`) routes `panel.thegt.dpdns.org` →
`127.0.0.1:8788` and `tenbit.thegt.dpdns.org` → `127.0.0.1:8787` (the site);
see [credentials-and-env.md](credentials-and-env.md) → "VPS layout".

---

## The API

All endpoints are under `/api`. Everything except `/status` and `/auth/*`
requires `Authorization: Bearer <token>` when a token (or Google OAuth) is
configured. Every response is `Cache-Control: no-store` (Cloudflare's zone cache
on the tunnel once served 4-hour-old JSON; never re-add cache headers here).

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/status` | env health, manifest stats, sync state, UI built flag |
| GET | `/api/logs?after=N` | poll live console output (seq numbers) |
| GET | `/api/commands` | the command catalog (id, label, fields) |
| POST | `/api/run` | run `sync`/`validate`/`doctor`/`trailers`/`trailer-fetch` (`{ command, force?, … }`) |
| GET | `/api/movies` | manifest movies with overrides applied |
| GET | `/api/movies/{id}` | single movie (id = file path or slug) |
| PUT | `/api/movies/{id}` | upsert a metadata override |
| DELETE | `/api/movies/{id}` | remove the override, or delete with `{ deleteStorage: true }` in the body (default true) |
| POST | `/api/movies/{id}/split` | mark `noMerge: true` |
| POST | `/api/movies/{id}/versions` | edit a version (`{ stream, label?, hidden? }`) |
| GET | `/api/shows` | all shows (seasons/episodes summarized) |
| GET | `/api/shows/{id}` | single show |
| PUT | `/api/shows/{id}` | upsert a show override |
| DELETE | `/api/shows/{id}` | remove the override, or delete with `{ deleteStorage: true }` in the body |
| GET | `/api/tmdb/search?q=&year=` | search TMDb movies |
| GET | `/api/tmdb/search-tv?q=&year=` | search TMDb TV |
| POST | `/api/tmdb/rematch` | re-match a movie (`{ movie_id, tmdb_id }`) |
| POST | `/api/tmdb/rematch-tv` | re-match a show (`{ show_id, tmdb_id }`) |
| POST | `/api/analyze` | filename analyzer (`{ filename, size?, duration?, no_ai? }`) |
| GET | `/api/trailers` | per-movie trailer status + bucket trailer files |
| POST | `/api/trailers/assign` | assign a movie/show trailer (`{ movie_id, trailer }`) |
| POST | `/api/publish` | rebuild + publish D1/KV synchronously |
| GET | `/api/vidara`, `/api/vidara/summary` | Vidara overview / cheap stats |
| POST | `/api/vidara/upload`, `/bulk-upload`, `/refresh`, `/mark-ready`, `/link`, `/unlink`, `/remove-failed` | Vidara actions |
| — | `/api/contentst`, `/api/contentst/*` | the same set for content.st |
| — | `/api/vidmoly`, `/api/vidmoly/*` | the same set for legacy Vidmoly (`prune-failed`) |
| GET | `/api/subtitles/overview` | subtitle coverage per stream |
| GET | `/api/subtitles/progress` | live subtitle sync progress |
| POST | `/api/subtitles/sync` | start a subtitle sync (`{ limit?, stream?, force? }`) |
| POST | `/api/actions/dispatch-ingest` | dispatch `remote-ingest.yml` (URLs, target folder, options) |
| GET | `/api/actions/ingest-progress` | live ingest progress (summary + log lines) |
| POST | `/api/actions/dispatch-subtitles` | dispatch `subtitles-sync.yml` |
| GET | `/api/actions/runs?workflow=` | recent runs (default `remote-ingest.yml`) |
| GET | `/api/actions/runs/{id}/jobs` | jobs of a run |
| POST | `/api/actions/runs/{id}/cancel` | cancel a run |
| GET | `/api/actions/runs/{id}/logs` | job logs |
| POST | `/api/actions/probe-url` (alias `/ingest/probe-url`) | probe a direct link before ingesting |
| GET | `/api/acquire/health` | Acquire resolver liveness + live HDHub4u domain |
| GET | `/api/acquire/search?q=` | search the external source (name, IMDb id or URL) |
| GET | `/api/acquire/resolve?q=&quality=&index=` | resolve a title to verified direct links |
| GET/POST | `/api/cookies/youtube` | read/save the YouTube cookies file |

The GitHub Actions and cookies routes need a GitHub token that can run Actions
on this repo (`actions:write` on a fine-grained token, or a classic token with
`repo` scope): the panel sends `x-github-token` (the Remote Ingest and
Subtitles views ask for it once, and keep it in `localStorage`), and the server
falls back to `GITHUB_TOKEN` in its environment. Without one they answer
`GITHUB_TOKEN not configured`.

### Movie ids in URLs

A movie id is the bucket file path and can contain slashes (e.g.
`movies/dune/movie.mkv`). The `/api/movies/{*id}` route is a wildcard that
accepts them as-is; the UI URL-encodes the id.

The provider and action endpoints all answer JSON
(`{ success: true, data: … }` or `{ success: false, error: … }`) and never
throw HTML at the UI.

---

## Remote Ingest & Cookies in the panel

- **Remote Ingest** (`RemoteIngestModal`) posts to
  `/api/actions/dispatch-ingest` with one or more direct URLs, a target folder
  in the bucket, optional filename/extract/resync/runner options (the same
  inputs as `remote-ingest.yml`). While a run is alive, the top bar shows
  **Ingest Active** and `IngestProgressView` polls `/api/actions/ingest-progress`
  for percentage, speed, ETA and log lines; jobs can be opened
  (`/api/actions/runs/{id}/logs`) or cancelled.
- **Acquire batching**: the Acquire view queues resolved mirrors from any
  number of titles and dispatches them as ONE `remote-ingest.yml` run. The
  payload is a multi-line `url` where every line is
  `URL -> target_folder`; `parse_ingest_items()` in the runner script honours
  the per-line mapping, so each movie lands in its own bucket folder while
  sharing a single runner. Every queued row's folder stays editable before
  dispatch. Search results are checked against the catalog (fetched once from
  `/api/movies` + `/api/shows`) and carry an **In library** (or **Hidden**)
  badge per movie/series, matched on normalized title + year so a remake or a
  same-named different film is not flagged.
- **Cookies** (`CookiesModal`) reads `/api/cookies/youtube` (whether a file is
  set, size, timestamp) and saves a pasted Netscape cookies file to
  `/opt/tenbit/youtube-cookies.txt`. It is the fix for YouTube's
  "Sign in to confirm you're not a bot" on datacenter IPs.

---

## Local development

```bash
# Terminal 1: run the backend server
cd apps/tenbit-cli
cargo run -- serve --port 8788

# Terminal 2: run the UI with HMR (proxies /api to :8788)
cd apps/tenbit-admin
npm run dev   # http://localhost:5188
```

The dev server proxies `/api` to `8788`, so a UI change does not need a cargo
rebuild. A production build is embedded into the binary — remember to rebuild
it before deploying the CLI.

> `./run-mac.sh` does all of this on the Mac (launchd + build order + port
> check) — see [operations.md](operations.md) → "The Mac stack".
