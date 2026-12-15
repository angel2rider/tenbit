# Credentials & Environment Variables

All credentials are **hardcoded** in `run-mac.sh`, `sync.sh`, and
`apps/tenbit-web/wrangler.toml` (this is a private single-user project — the
owner explicitly chose hardcoding over secret management). The VPS `.env` at
`/opt/tenbit/.env` holds the same values for the systemd services. The site's
`server.js` and the CLI also load a `.env` from the repo root / `DATA_DIR` /
`apps/tenbit-web` if one exists; an existing environment variable always wins.

> ⚠️ These are real, live credentials. Keep this doc private — do not commit it
> to a public repo, and never screenshot it. The local `.env` files (gitignored)
> are authoritative on the Mac: `run-mac.sh`, `sync.sh` and `server.js` load them
> first and an existing environment variable always wins over the fallbacks here.
> HF tokens rotate — when one does, update the GitHub secret, `/opt/tenbit/.env`,
> the FreeMilk key and this table together.

## Credentials (as of last sync)

| Var | Value | Used by |
|---|---|---|
| `HF_TOKEN` | `hf_...(redacted)` (current in `.env`; the docs previously listed `hf_tejb…` — confirm the VPS `.env`, the GitHub secret and the FreeMilk key before trusting either) | CLI, Worker, `sync.sh`, site, VPS |
| `HF_BUCKET` | `sacreblue/tenbit-bkp` | CLI, Worker, site, `sync.sh`, VPS |
| `TMDB_API_KEY` | `d67b9d3c45a34b9aee9a231b6b87a8db` | CLI (enrichment), Worker, site |
| `TMDB_READ_ACCESS_TOKEN` | (see `.env`/history) | CLI TMDb API auth |
| `CF_API_TOKEN` | `cfut_rpuQf9FgFsyeYeehyIbRJ3WxqCyj4euYVrZcEeun29c4aed5` | CLI D1/KV publish |
| `CF_ACCOUNT_ID` | `b4c5b724c4d4f9a46f7ad6a0eab0604a` | CLI D1/KV publish |
| `CF_KV_NAMESPACE_ID` | `d51c7f09ee2a44c790c525907b62a7b4` | CLI KV publish, `wrangler.toml` |
| `CF_D1_DATABASE_ID` | `c6890343-5542-43a2-a0ff-8f92619b694f` | CLI D1 publish (`d1.rs`) — the Worker's source of truth |
| `TENBIT_ADMIN_TOKEN` | `8ebd38d5fde8f85505f74a1fcf444807e8d7d61ff8f33613` | admin panel bearer auth (Mac). The VPS has its own value in `/opt/tenbit/.env` |
| `VIDMOLY_API_KEY` | `632250er01l5l82q7159z5` | legacy Vidmoly (50 requests/day) |
| `VIDARA_API_KEY` | `a953ba61406bb248da1c2e9e26f65661a14158d53671c4626260bf69cbba76b9` | Vidara remote uploads, status, subtitles |
| `CONTENTST_API_KEY` | `7c089c8ac59f967ac3f7fda598307860a3b7c213783e569b` | content.st remote uploads + `/e/` embeds (`?key=`) |
| `STREAM_SIGNING_SECRET` | `639a31569a694d977bc2e785e2a25b012e32924f19f1b636ba8738619c72af8e` | HMAC for `/api/dl` + provider upload URLs; must match `wrangler.toml`, the VPS `.env` and `run-mac.sh` |
| `TENBIT_WORKER_URL` | `https://tenbit-web.pages.dev` (must be a publicly reachable origin of the site; `tenbit.thegt.dpdns.org` stopped resolving) | provider upload source URLs (`/api/dl/...`) |
| `GEMINI_API_KEY` | `AQ.Ab8RN6II8ZQoj0tHNV1hvdcXQyc8z2ZB7FpzqAHmOb4Zmjelqw` | filename analyzer AI pass (optional) |
| `GEMINI_MODEL` | unset → `gemini-3.6-flash` | override when Google retires a model |
| Google OAuth client | `client_secret_563051437889-q5qcvn8a4e64i5fh49got6g70iundv0m9.apps.googleusercontent.com.json` (in repo root) | admin panel Google login (public domain only) |

> `run-mac.sh` prints the token at start; the panel also accepts a Google
> session on `panel.thegt.dpdns.org` (the OAuth redirect is registered for the
> public hostname only, so locally the bearer token is the way in).

## Ports

| Port | Service | Notes |
|---|---|---|
| `8787` | **the public site** (`apps/tenbit-web/server.js`) | VPS `tenbit-web.service`, behind cloudflared; `npm run start` |
| `8788` | `tenbit serve` (admin panel) | VPS systemd + Mac launchd; behind cloudflared on the VPS |
| `8080` | the site on FreeMilk (`scripts/serve-web.mjs`) | `PORT` comes from the Dockerfile / the platform |
| `8787` (dev) | `wrangler dev --local` (legacy Worker dev) | `npm run dev` in `apps/tenbit-web` |
| `5173` | site Vite dev server | frontend only, proxies `/api` to 8787 |
| `5188` | admin Vite dev server | proxies `/api` to 8788 |

> `run-mac.sh` refuses to start when port `8788` belongs to another app
> (it prints `✗ port 8788 is held by another app: …`) and only treats the port
> as healthy when `/api/status` answers with `"hf_bucket"` — any other app on
> 8788 used to look "up" while the panel was never running.

## External services

| Service | Account/URL | Limits / notes |
|---|---|---|
| Hugging Face bucket | `sacreblue/tenbit-bkp` | private; 15 GB/file for provider uploads; media served by presigned redirect |
| TMDb | api.themoviedb.org | free key; posters/backdrops/metadata (movie + TV) |
| Vidara | vidara.to (key above) | multi-audio + subtitles, 15 GB/file, browser embeds |
| content.st | content.st (key above) | Streamtape family; 15 GB/file, no storage limit, **GET-only API**, no delete/subtitle API |
| Vidmoly (legacy) | vidmoly.me (key above) | **50 requests/day** — cache everything; encodes take days |
| Gemini | generativelanguage.googleapis.com | optional AI pass for the filename analyzer; rate limits apply |
| Cloudflare | Workers + KV + D1 + Tunnel | worker: `tenbit.dpdns.org` (legacy); KV namespace above; **D1 `tenbit`** (`a1b495ba-…`, APAC) — the Worker's source of truth; tunnel: `tenbit-admin` → `thegt.dpdns.org` |
| Google OAuth | the client json in the repo root | registered redirect for the public admin hostname only (disabled locally) |
| Oracle Cloud VPS | `140.245.223.105` (ubuntu, 1 GB micro) | runs `tenbit serve` + `server.js` + cloudflared; SSH key `~/.ssh/tenbit-vps` |
| GitHub Actions | this repo's workflows | ingest/subtitles/remux/trailers/benchmarks + deploy; secrets below |
| FreeMilk | the project's publish | server app (root `Dockerfile`); API keys `HF_TOKEN`, `STREAM_SIGNING_SECRET` |

## GitHub Actions secrets

Set in the repo's Settings → Secrets and variables → Actions:

| Secret | Used by |
|---|---|
| `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY` | `deploy.yml` (binary + site), `nightly-sync.yml`, `subtitles-sync.yml`, `remux-media.yml` |
| `HF_TOKEN`, `HF_BUCKET` | every workflow that touches the bucket |
| `VIDARA_API_KEY` | `subtitles-sync.yml` |
| `CF_API_TOKEN`, `CF_ACCOUNT_ID`, `CF_KV_NAMESPACE_ID` | workflows that publish state |
| `STREAM_SIGNING_SECRET` | deploy / ingest that sign upload URLs |
| `BYSE_API_KEY` | **obsolete** — Byse was removed on 2026-12-08; delete it |

Never build cargo/rust on the VPS (the 1 GB micro OOMs) — `deploy.yml` builds
on a runner and ships the binary.

## Environment variables consumed by the CLI

Set these when running `cargo run` / the release binary directly:

```
HF_TOKEN=...                  # required — HF bucket access
HF_BUCKET=sacreblue/tenbit-bkp     # required — bucket name
TMDB_API_KEY=...              # enrichment (recommended)
TMDB_READ_ACCESS_TOKEN=...    # TMDb auth alternative
TENBIT_ADMIN_TOKEN=...        # serve — bearer token for the panel
GOOGLE_CLIENT_ID=...          # serve — Google OAuth (public host only)
GOOGLE_CLIENT_SECRET=...      # serve — Google OAuth secret
GOOGLE_REDIRECT_URI=...       # serve — e.g. https://panel.thegt.dpdns.org/api/auth/callback
GOOGLE_ALLOWED_EMAIL=...      # serve — restrict the login to one address
GITHUB_TOKEN=...              # serve — dispatch/inspect GitHub Actions (Remote Ingest, Subtitles)
TENBIT_WORKER_URL=...         # serve/providers — base URL for signed /api/dl upload links
STREAM_SIGNING_SECRET=...     # serve/providers — HMAC secret (same as wrangler.toml)
VIDARA_API_KEY=...            # Vidara provider
CONTENTST_API_KEY=...         # content.st provider
VIDMOLY_API_KEY=...          # legacy Vidmoly provider
CF_API_TOKEN / CF_ACCOUNT_ID / CF_KV_NAMESPACE_ID / CF_D1_DATABASE_ID  # publish (KV cache + D1)
TENBIT_GIT_BACKUP_DIR=...     # git backup of the seven state files (a clone of this repo)
TENBIT_ACQUIRE_URL=...       # serve/acquire — resolver base URL (default http://127.0.0.1:8377)
TENBIT_DIST_DIR=...           # serve — read the admin UI from a dev build instead of the embedded copy
GEMINI_API_KEY=...            # analyze — enables the AI pass (optional)
GEMINI_MODEL=...              # analyze — default gemini-3.6-flash
STATE_REFRESH_SECONDS=...     # scripts/serve-web.mjs — how often the published catalog refreshes (300)
DATA_DIR=...                  # site + CLI state directory (/opt/tenbit, else the repo's data/)
```

`serve --ui-dir` is accepted but **unused** (the UI is embedded at compile
time); use `TENBIT_DIST_DIR` for a dev build.

## VPS layout (Oracle Cloud micro, `140.245.223.105`)

```
/opt/tenbit/                                  # WorkingDirectory of both services
├── tenbit                # release binary (x86_64-unknown-linux-musl) — embeds the admin UI
├── .env                  # env vars for both services
├── manifest.json         # latest manifest
├── overrides.json        # manual corrections
├── vidara.json           # Vidara encode state
├── contentst.json        # content.st encode state
├── webstreams.json       # clean HF web stream map
├── vidmoly.json          # legacy Vidmoly encode state
├── subtitles.json        # subtitle tracks
├── subtitles/            # WebVTT files served by the site
├── acquire/              # HDHub4u resolver (hdhub_agent.py + venv, :8377)
├── youtube-cookies.txt   # yt-dlp cookies (root-only)
└── web/
    ├── server.js         # the public site (deployed by CI)
    └── dist/             # the built SPA (deployed by CI)

/opt/tenbit-backup/       # git clone for state backups (TENBIT_GIT_BACKUP_DIR)
/etc/systemd/system/tenbit.service          # admin panel (:8788, Restart=always)
/etc/systemd/system/tenbit-web.service      # the site (:8787)
/etc/systemd/system/tenbit-acquire.service  # the Acquire resolver (:8377, localhost)
/etc/systemd/system/cloudflared-tenbit.service
/etc/cloudflared/
    ├── config.yml                            # ingress: tenbit.thegt.dpdns.org → 127.0.0.1:8787,
    │                                         #          panel.thegt.dpdns.org → 127.0.0.1:8788
    └── <tunnel-id>.json                      # tunnel creds (tunnel: tenbit-admin)
```

Deploy a new binary by hand (the normal path is a push to `main`):
```bash
cd apps/tenbit-cli
cargo zigbuild --target x86_64-unknown-linux-musl --release
scp -i ~/.ssh/tenbit-vps target/x86_64-unknown-linux-musl/release/tenbit ubuntu@140.245.223.105:/tmp/tenbit-new
ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 \
  'sudo mv /tmp/tenbit-new /opt/tenbit/tenbit && sudo chmod +x /opt/tenbit/tenbit && \
   sudo systemctl restart tenbit'
```

Deploy the site by hand (the normal path is `deploy.yml`):
```bash
cd apps/tenbit-web && npm run build
scp -i ~/.ssh/tenbit-vps server.js ubuntu@140.245.223.105:/opt/tenbit/web/server.js
rsync -az -e "ssh -i ~/.ssh/tenbit-vps" dist/ ubuntu@140.245.223.105:/opt/tenbit/web/dist/
ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 'sudo systemctl restart tenbit-web.service'
```

> Note: after deploying the binary, also add `GEMINI_API_KEY` (and
> `CONTENTST_API_KEY` if missing) to `/opt/tenbit/.env` — the analyzer's AI
> pass and the content.st provider only work there when the key is present.
