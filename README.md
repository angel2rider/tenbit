# 🎬 Tenbit

**A personal, single-user movie & TV library companion.**

Tenbit is NOT a Plex / Jellyfin / Netflix clone and has no first-party
streaming player. It is a beautifully curated catalog of high-quality films and
shows stored in a Hugging Face bucket, browsed on the web, and **played in
VLC / IINA** on the owner's devices (the site gives you a copyable stream URL),
with optional in-browser encodes on Vidara / content.st. The only user is the
owner — no profiles, no recommendations, no ads.

## Repo layout

```
tenbit/
├── apps/
│   ├── tenbit-cli/          # Rust CLI — sync, probe, TMDb, admin server, filename analyzer, providers
│   ├── tenbit-web/          # the public site: Node server.js + React SPA (+ legacy Cloudflare Worker)
│   ├── tenbit-admin/        # React admin panel (embedded into the CLI)
│   └── shared/types/        # shared TypeScript types
├── scripts/                 # serve-web.mjs (FreeMilk), remote ingest, subtitles, remux, benchmarks
├── shared/types/            # shared TypeScript types
├── docs/                    # 📚 full documentation (start here)
├── run-mac.sh               # start/stop the admin panel on the Mac (launchd)
├── sync.sh                  # one-shot CLI sync (hardcoded creds)
├── download-trailers.sh     # yt-dlp + ffmpeg trailer pipeline
└── Dockerfile               # the site as a FreeMilk server app
```

## Quick start (Mac)

```bash
# 1. Build + run the admin panel (:8788) — builds the UI, then the CLI
./run-mac.sh

# 2. Sync the library (scan bucket → probe → TMDb → D1 + KV + state files)
./sync.sh

# 3. The public site locally (DATA_DIR points at a state copy)
cd apps/tenbit-web && npm run build && DATA_DIR=../../.tenbit-web-data npm run start   # :8787
# (or: npm run dev — Vite + the legacy Worker; or npm run start:web from the root)
```

A push to `main` builds the binary and the site and deploys both to the VPS
(`.github/workflows/deploy.yml`); the site is live at
`https://tenbit.thegt.dpdns.org` (and can also be published on FreeMilk).

## Documentation

**Read the docs before changing anything** — they contain all credentials,
ports, commands, and hard-won gotchas:

| Doc | Contents |
|---|---|
| [docs/README.md](docs/README.md) | index + architecture diagram + golden rules |
| [docs/architecture.md](docs/architecture.md) | the apps, every file, data flow, providers, state |
| [docs/history.md](docs/history.md) | what changed, what was removed, and why |
| [docs/credentials-and-env.md](docs/credentials-and-env.md) | all credentials, env vars, ports, VPS layout |
| [docs/operations.md](docs/operations.md) | every command + troubleshooting |
| [docs/admin-panel.md](docs/admin-panel.md) | admin panel views + API + tunnel guide |

## The moving parts

| Piece | Tech | Runs | Port |
|---|---|---|---|
| tenbit-cli | Rust | Mac (launchd) + Oracle VPS (systemd) + GitHub Actions | — |
| tenbit serve (admin panel) | Rust + embedded React | Mac / VPS | 8788 |
| tenbit-web (public site) | Node `server.js` + React | Oracle VPS (tunnel) / FreeMilk | 8787 |
| tenbit-web Worker (legacy) | Cloudflare Worker | Cloudflare edge (manual deploy) | `tenbit.dpdns.org` |
| Hugging Face bucket | HF storage | HF | `sacreblue/tenbit-bkp` |

## Feature highlights

- **Beautiful catalog UI** — cinematic gold/black theme, dark + light (vintage
  paper) modes, hero section, per-movie and per-show detail pages with trailers
  that play behind the content.
- **Movies *and* TV shows** — shows with seasons and episodes, their own detail
  pages, next/previous episode in the player, and a show editor in the panel.
- **Technical badges everywhere** — 4K / 1080p / HDR / Dolby Vision / Atmos /
  HEVC / IMAX / FPS / age ratings, shown on posters and in the detail page.
- **Multiple versions** — different qualities of the same title are merged into
  one entry with a quality selector (4K / 1080p / 720p …).
- **Stream redirect** — `/api/dl/...` answers a 302 to a presigned Hugging Face
  CDN URL, so media never flows through the VPS; works in VLC / IINA via copied
  URLs or one click (the `vlc://` / `iina://` scheme handlers).
- **Direct HF web stream** — "Watch in Browser" plays a clean MP4 from the
  bucket (content.st's rendition, downloaded on a GitHub runner): no content.st
  ad gate, pop-unders or social bar; provider embeds stay as fallbacks.
- **In-browser encodes** — optional Vidara and content.st encodes per version
  (the player picks a server), plus subtitle tracks extracted from Vidara.
- **Speed test & suitability** — measure the line from the browser and see
  whether a given file's bitrate will stream smoothly.
- **Admin panel** — everything the CLI can do from a browser: sync, metadata
  corrections (`overrides.json` always wins), TMDb re-match (movies + TV),
  trailer assignment/fetch, version/show management, deletions, Vidara/content.st
  uploads, subtitle sync, YouTube cookies, and Remote Ingest on GitHub Actions.
- **Filename analyzer** — paste any release filename (+ optional size/duration)
  and get a quality guess: resolution, codec, HDR, audio, source, estimated
  bitrate and a quality grade. Rule-based, optionally refined by Gemini AI
  (`GEMINI_API_KEY`).
- **State you cannot lose** — seven JSON state files in three places (disk, the
  HF bucket, git) plus D1 (source of truth for the Worker site) and KV.

## License

MIT
