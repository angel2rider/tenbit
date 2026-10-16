# Tenbit Admin Panel

The admin panel is a web UI for managing the library **from any device** — designed
for running on your VPS next to the CLI. It gives you:

- **Sync controls** — run `sync` / `validate` / `doctor` / `trailers` from the browser with a live console
- **Metadata corrections** — fix titles, years, overviews, genres, ratings, badges from the UI
- **TMDb re-match** — search TMDb and assign the correct movie (fixes wrong matches like Ghajini 2008/2005)
- **Trailer management** — see which trailers are matched, assign one from the bucket
- **Version management** — rename versions, hide/show them, and split wrongly-merged movies apart

It is **embedded in the CLI**: one binary serves both the API and the built UI.

---

## How it works

```
Browser  ──(Cloudflare Tunnel)──►  tenbit serve (port 8788)
                                       │
                                       ├── runs `tenbit sync/validate/doctor` as child processes
                                       │      └── streams output to the live console
                                       ├── reads/writes manifest.json
                                       └── reads/writes overrides.json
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
  }
}
```

Per-movie fields: `title`, `year`, `tmdbId`, `overview`, `genres`, `rating`,
`poster`, `backdrop`, `badges`, `trailer`, `hidden`, `noMerge`, `versions`
(keyed by stream path: `{ "label": ..., "hidden": ... }`).

- `hidden: true` — the movie is excluded from the library.
- `noMerge: true` — the movie is never merged with another entry sharing a TMDb id (splits wrongly-merged duplicates).

---

## Running it on your VPS

### 1. Build the admin UI (once)

```bash
cd apps/tenbit-admin
npm install
npm run build
```

This produces `apps/tenbit-admin/dist`, which the CLI serves by default
(`../tenbit-admin/dist` relative to the CLI's working directory). Override with
`--ui-dir <path>` or `TENBIT_UI_DIR`.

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
  `apps/tenbit-cli`).
- `--host 127.0.0.1` + a tunnel keeps the server off the public internet.
- Omit `TENBIT_ADMIN_TOKEN` to disable token auth (not recommended if the panel
  is reachable beyond your tunnel).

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
create an application for your tunnel hostname (e.g. `admin.example.com`) with
your email/SSO as the policy. Cloudflare Access sits **in front of** the tunnel,
so every request is authenticated before it ever reaches your VPS — no code
changes needed. Keep `TENBIT_ADMIN_TOKEN` set as a second layer.

---

## The API

All endpoints are under `/api` and require `Authorization: Bearer <token>` when
a token is configured.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/status` | env health, manifest stats, sync state |
| GET | `/api/logs?after=N` | poll live console output (seq numbers) |
| POST | `/api/run` | run `sync`/`validate`/`doctor`/`trailers` (`{ "command", "force" }`) |
| GET | `/api/movies` | manifest movies with overrides applied |
| GET | `/api/movies/{id}` | single movie (id = file path) |
| PUT | `/api/movies/{id}` | upsert a metadata override |
| DELETE | `/api/movies/{id}` | remove the override |
| POST | `/api/movies/{id}/split` | mark `noMerge: true` |
| POST | `/api/movies/{id}/versions` | edit a version (`{ stream, label?, hidden? }`) |
| GET | `/api/tmdb/search?q=` | search TMDb |
| POST | `/api/tmdb/rematch` | re-match a movie to a TMDb id (`{ movie_id, tmdb_id }`) |
| GET | `/api/trailers` | per-movie trailer status + bucket trailer files |
| POST | `/api/trailers/assign` | assign a trailer (`{ movie_id, trailer }`) |
| POST | `/api/analyze` | filename analyzer (`{ filename, size?, duration?, no_ai? }`) → quality guess |

### Movie ids in URLs

A movie id is the bucket file path and can contain slashes (e.g.
`movies/dune/movie.mkv`). The `/api/movies/{id}` route is a wildcard that
accepts them as-is.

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
