# 🎬 Tenbit

**A personal, single-user movie library companion.**

Tenbit is NOT a Plex / Jellyfin / Netflix clone and has no streaming player in the
browser. It is a beautifully curated catalog of high-quality films stored in a
Hugging Face bucket, browsed on the web, and **played in VLC / IINA / MPV** on the
owner's devices (the site gives you a copyable stream URL). The only user is the
owner — no profiles, no recommendations, no ads.

## Repo layout

```
tenbit/
├── apps/
│   ├── tenbit-cli/          # Rust CLI — sync, probe, TMDb enrich, admin server, filename analyzer
│   ├── tenbit-web/          # Cloudflare Worker + React — the public site
│   └── tenbit-admin/        # React admin panel (served by `tenbit serve`)
├── shared/types/            # Shared TypeScript types
├── docs/                    # 📚 full documentation (start here)
├── run-mac.sh               # start/stop the admin panel on the Mac (launchd)
├── sync.sh                  # one-shot CLI sync (hardcoded creds)
└── download-trailers.sh     # yt-dlp + ffmpeg trailer pipeline
```

## Quick start (Mac)

```bash
# 1. Build + run the admin panel (:8788)
./run-mac.sh

# 2. Sync the library (scan bucket → probe → TMDb → manifest → KV)
./sync.sh

# 3. Public site (dev)
cd apps/tenbit-web && npm run dev
# or deploy:  npm run deploy
```

## Documentation

**Read the docs before changing anything** — they contain all credentials, ports,
commands, and hard-won gotchas:

| Doc | Contents |
|---|---|
| [docs/README.md](docs/README.md) | index + architecture diagram + golden rules |
| [docs/architecture.md](docs/architecture.md) | the apps, data flow, where each piece runs |
| [docs/credentials-and-env.md](docs/credentials-and-env.md) | all credentials, env vars, ports, VPS layout |
| [docs/operations.md](docs/operations.md) | every command + troubleshooting |
| [docs/admin-panel.md](docs/admin-panel.md) | admin panel + VPS/Cloudflare Tunnel guide |

## The moving parts

| Piece | Tech | Runs | Port |
|---|---|---|---|
| tenbit-cli | Rust | Mac (launchd) + Oracle VPS (systemd) | — |
| tenbit serve (admin panel) | Rust + React | Mac / VPS | 8788 |
| tenbit-web (public site) | Node server + React | Oracle VPS (tunnel) / FreeMilk | `8787` |
| Hugging Face bucket | HF storage | HF | `sacreblue/tenbit-bkp` |

## Feature highlights

- **Beautiful catalog UI** — cinematic gold/black theme, dark + light (vintage
  paper) modes, hero section, per-movie detail pages with trailers that play
  behind the content.
- **Technical badges everywhere** — 4K / 1080p / HDR / Dolby Vision / Atmos /
  HEVC / IMAX / FPS, shown on posters and in the detail page.
- **Multiple versions** — different qualities of the same movie are merged into one
  entry with a quality selector (4K / 1080p / 720p …).
- **Trailers** — stored in the bucket, matched by the CLI, proxied by the server.
- **Stream redirect** — `/api/dl/...` answers a 302 to a presigned Hugging Face CDN
  URL, so media never flows through Cloudflare (proxying was disabled after an
  abuse flag); works in VLC / IINA via copied URLs.
- **Admin panel** — everything the CLI can do from a browser: sync, metadata
  corrections (`overrides.json` always wins), TMDb re-match, trailer assignment,
  version management, Vidara uploads.
- **Filename analyzer** — paste any release filename (+ optional size/duration) and
  get a quality guess: resolution, codec, HDR, audio, source, estimated bitrate and
  a quality grade. Rule-based, optionally refined by Gemini AI (`GEMINI_API_KEY`).
- **Watch in the browser** — optional Vidara or content.st encodes per version
  (choose the server in the player), plus subtitle enrichment (WebVTT tracks
  extracted from Vidara).

## License

MIT
