# Credentials & Environment Variables

All credentials are **hardcoded** in `run-mac.sh`, `sync.sh`, and
`apps/tenbit-web/wrangler.toml` (this is a private single-user project — the owner
explicitly chose hardcoding over secret management). The VPS `.env` at
`/opt/tenbit/.env` holds the same values for the systemd service.

> ⚠️ These are real, live credentials. Keep this doc private — do not commit it to
> a public repo.

## Credentials (as of last sync)

| Var | Value | Used by |
|---|---|---|
| `HF_TOKEN` | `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` | CLI, Worker, sync.sh, VPS |
| `HF_BUCKET` | `sacreblue/tenbit-bkp` | CLI, Worker, sync.sh, VPS |
| `TMDB_API_KEY` | `d67b9d3c45a34b9aee9a231b6b87a8db` | CLI (enrichment), Worker |
| `TMDB_READ_ACCESS_TOKEN` | (see `.env`/history) | CLI TMDb API auth |
| `CF_API_TOKEN` | `cfut_rpuQf9FgFsyeYeehyIbRJ3WxqCyj4euYVrZcEeun29c4aed5` | CLI KV push |
| `CF_ACCOUNT_ID` | `cc4668baab24a44ebe315a3807279d15` | CLI KV push |
| `CF_KV_NAMESPACE_ID` | `5014c9be679146ce8e0d333eb2feb61a` | CLI KV push, wrangler.toml |
| `CF_D1_DATABASE_ID` | `a1b495ba-380f-42d7-8ddf-4808d76cdb34` | CLI D1 push (d1.rs) — source of truth |
| `TENBIT_ADMIN_TOKEN` | `8ebd38d5fde8f85505f74a1fcf444807e8d7d61ff8f33613` | admin panel auth (Mac). VPS has its own value in `/opt/tenbit/.env` |
| `VIDMOLY_API_KEY` | `632250er01l5l82q7159z5` | legacy vidmoly key |
| `VIDARA_API_KEY` | `a953ba61406bb248da1c2e9e26f65661a14158d53671c4626260bf69cbba76b9` | Vidara (vidara.to) remote uploads + embeds |
| `CONTENTST_API_KEY` | `7c089c8ac59f967ac3f7fda598307860a3b7c213783e569b` | content.st (`/api?key=`) remote uploads + `/e/` embeds |
| `TENBIT_WORKER_URL` | `https://tenbit.thegt.dpdns.org` | serve (dl links) |
| `GEMINI_API_KEY` | `AQ.Ab8RN6II8ZQoj0tHNV1hvdcXQyc8z2ZB7FpzqAHmOb4Zmjelqw` | filename analyzer AI pass (optional) |
| Google OAuth client | `client_secret_563051437889-5qcvn8a4e64i5fh49got6g70iundv0m9.apps.googleusercontent.com.json` (in repo root) | admin panel Google login (public domain only) |

## Ports

| Port | Service | Notes |
|---|---|---|
| `8788` | `tenbit serve` (admin panel) | VPS systemd + Mac launchd; behind Cloudflare Tunnel on VPS |
| `8787` | `wrangler dev --local` (tenbit-web dev) | local worker |
| `5173` | tenbit-web Vite dev | local frontend |
| `5188` | tenbit-admin Vite dev | local admin dev (proxies /api → 8788) |

## External services

| Service | Account/URL | Limits / notes |
|---|---|---|
| Hugging Face bucket | `sacreblue/tenbit-bkp` | free-tier storage; media proxied via Worker |
| TMDb | api.themoviedb.org | free key; used for posters/backdrops/metadata |
| Vidmoly | vidmoly.me (API key above) | **50 API requests/day** — cache everything; encodes take days; files > ~10GB often fail remote upload |
| Gemini | generativelanguage.googleapis.com | optional AI pass for the filename analyzer; rate limits apply |
| Cloudflare | Workers + KV + D1 + Tunnel | worker: `tenbit.dpdns.org`; KV namespace above; **D1 db `tenbit`** (`a1b495ba-…`, APAC) — catalog source of truth; tunnel: `tenbit-admin` → `thegt.dpdns.org` |
| Google OAuth | the client json in repo root | registered redirect for the public admin hostname only (disabled locally) |
| Oracle Cloud VPS | `140.245.223.105` (ubuntu, 1GB micro) | runs `tenbit serve` + cloudflared; SSH key in `~/.ssh/tenbit-vps` |

## Environment variables consumed by the CLI

Set these when running `cargo run` / the release binary directly:

```
HF_TOKEN=...                 # required — HF bucket access
HF_BUCKET=sacreblue/tenbit-bkp    # required — bucket name
TMDB_API_KEY=...             # enrichment (recommended)
TENBIT_ADMIN_TOKEN=...       # serve only — bearer token for the panel
TENBIT_WORKER_URL=...        # serve — worker base for dl links
VIDMOLY_API_KEY=...          # serve — vidmoly integration
CF_API_TOKEN / CF_ACCOUNT_ID / CF_KV_NAMESPACE_ID / CF_D1_DATABASE_ID  # publish (KV cache + D1 source of truth)
TENBIT_UI_DIR=...            # serve — override admin UI dist dir
GEMINI_API_KEY=...           # analyze — enables the AI pass (optional)
GEMINI_MODEL=...             # analyze — default gemini-3.6-flash (override when Google retires models)
```

## VPS layout (Oracle Cloud micro, `140.245.223.105`)

```
/opt/tenbit/
├── tenbit            # release binary (x86_64-unknown-linux-musl)
├── .env              # env vars for the systemd service
├── manifest.json     # latest manifest (also pushed to KV)
├── overrides.json    # manual corrections
└── tenbit-admin/dist # built admin UI (served by tenbit serve)
/etc/systemd/system/tenbit.service   # systemd unit (Restart=always)
/etc/systemd/system/cloudflared-tenbit.service # cloudflared tunnel service
/etc/cloudflared/                    # tunnel config + credentials
    ├── config.yml                   # ingress: tenbit.thegt.dpdns.org → 127.0.0.1:8787, panel.thegt.dpdns.org → 127.0.0.1:8788
    └── <tunnel-id>.json             # tunnel creds (tunnel: tenbit-admin)
```

Deploy new binary to the VPS:
```bash
cd apps/tenbit-cli
cargo build --release --target x86_64-unknown-linux-musl
scp -i ~/.ssh/tenbit-vps target/x86_64-unknown-linux-musl/release/tenbit ubuntu@140.245.223.105:/tmp/tenbit-new
ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 \
  'sudo systemctl stop tenbit && sudo cp /tmp/tenbit-new /opt/tenbit/tenbit && \
   sudo chmod 755 /opt/tenbit/tenbit && sudo systemctl start tenbit'
```

> Note: after deploying the binary to the VPS, also add `GEMINI_API_KEY` to
> `/opt/tenbit/.env` if you want the analyzer's AI pass there.
