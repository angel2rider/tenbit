# Tenbit Docs

Tenbit is a **personal, single-user movie and TV library** built on a Hugging
Face bucket. It is deliberately NOT a streaming service: the website is a
beautiful catalog, media is served straight from HF by a redirect (or by an
in-browser encode on Vidara / content.st), and the best experience is VLC/IINA
on the owner's devices. The only user is the owner (no profiles, no
recommendations, no ads).

This docs folder is the single source of truth for how the system works. Read
`architecture.md` first, then the topic docs as needed; `history.md` explains
why things are the way they are.

## Quick reference

| What | Where |
|---|---|
| Architecture, data flow, every file | [architecture.md](architecture.md) |
| History: what changed, what was removed, hard-won bugs | [history.md](history.md) |
| All credentials, env vars, ports, VPS layout | [credentials-and-env.md](credentials-and-env.md) |
| Every command (Mac stack, sync, CLI, site, deploy) | [operations.md](operations.md) |
| Hosting the site (VPS Node server, FreeMilk) | [operations.md](operations.md) → Public site (tenbit-web) |
| Admin panel (views, API, tunnel) | [admin-panel.md](admin-panel.md) |
| Filename analyzer (rules + Gemini AI) | [architecture.md](architecture.md) → Filename analyzer |

## The moving parts

| # | Piece | Tech | Runs where | Port |
|---|---|---|---|---|
| 1 | **tenbit-cli** | Rust | Mac (launchd) + Oracle VPS (systemd) + GitHub Actions | — |
| 2 | **tenbit serve** (admin panel) | Rust (axum) + embedded React UI | Mac / VPS | `8788` |
| 3 | **tenbit-web** (public site) | Node `server.js` + React SPA | Oracle VPS (tunnel) + FreeMilk | `8787` |
| 4 | **tenbit-web Worker** (legacy) | Cloudflare Worker + React | Cloudflare edge (manual deploy) | `tenbit.dpdns.org` |
| 5 | **Hugging Face bucket** | HF storage | HF | `sacreblue/tenbit-bkp` |

```
                 ┌────────────────────────────────────────────────┐
                 │   Hugging Face bucket  sacreblue/tenbit-bkp     │
                 │   movies/ posters/ nfo/ trailers/ subtitles/    │
                 └───▲───────────────────────────────────┬────────┘
                     │ scan · probe · TMDb · write        │ presigned 302
                     │                                    │ (media never
      ┌──────────────┴───────────────┐                    │  flows through
      │  tenbit-cli (Rust)           │                    ▼  the VPS)
      │  sync · doctor · analyze     │             browser · VLC · IINA
      │  serve :8788 (admin panel)   │             (Vidara / content.st
      └───┬──────────────┬───────────┘              embed plays in-browser)
          │              │ seven state files
          │              ▼
          │      manifest.json · overrides.json
          │      vidara.json · contentst.json
          │      vidmoly.json · subtitles.json
          │              │
          │              ├──► D1 `tenbit` (Worker's source of truth)
          │              ├──► Cloudflare KV (cache)
          │              ├──► HF bucket (shared home)
          │              └──► git `state/` (versioned backup)
          │
          │ writes /opt/tenbit/*.json on the VPS
          ▼
  ┌────────────────────────────────┐        ┌───────────────────────────────┐
  │ site server.js :8787 (VPS)     │───────►│ tenbit.thegt.dpdns.org        │
  │ Node, zero deps, serves SPA+API│tunnel  │ (and the FreeMilk front door) │
  └────────────────────────────────┘        └───────────────────────────────┘
```

**Key insight:** the CLI is the "ingest" side (scans the bucket, probes media
with ffprobe over HTTP range requests, enriches with TMDb, writes the six state
files, publishes to D1 + KV). The **site `server.js`** is the "serve" side on the
VPS: it reads those seven files and answers the catalog API, and it answers
`/api/dl/...` with a 302 to a presigned HF CDN URL, so only a tiny redirect
touches the VPS. The **Worker** is the same API as an older edge deployment
(it reads D1 and proxies media itself); it no longer serves the live site. The
**admin panel** ties ingest together: it runs the CLI from a browser, stores
manual corrections in `overrides.json`, dispatches the GitHub Actions media
pipelines, and offers the filename analyzer (rules + optional Gemini AI).

## The seven state files

| File | Owner | Contents |
|---|---|---|
| `manifest.json` | CLI (`scanner.rs`) | generated catalog: movies/shows + versions + tracks |
| `overrides.json` | CLI / admin panel | **every manual correction** — always wins |
| `vidara.json` | `vidara.rs` | stream path → Vidara file code + status |
| `contentst.json` | `contentst.rs` | stream path → content.st file code + status |
| `webstreams.json` | `scripts/web_streams.py` | stream path → clean HF MP4 (`web/<stream>.mp4`) |
| `vidmoly.json` | `vidmoly.rs` | legacy Vidmoly file code + status |
| `subtitles.json` | `subtitles.rs` | stream path → WebVTT tracks in the bucket |

They live in three places (local disk, the HF bucket, git `state/`) *plus* D1 +
KV as derived copies — see [architecture.md](architecture.md) → "State
redundancy".

## Golden rules (read before touching anything)

1. **The CLI is the source of truth for the catalog.** Every sync regenerates
   the manifest from the bucket + `overrides.json`. Never edit the manifest in
   D1, KV or by hand.
2. **`overrides.json` always wins.** Manual corrections are applied after
   auto-detection on every sync and survive re-probes/re-enrichment.
3. **D1 is the Worker's source of truth; the six JSON files are the VPS
   site's.** The Worker reassembles the manifest from D1 rows (KV is a cache);
   `server.js` reads the files in `/opt/tenbit`. Both serve the same catalog
   because the CLI publishes to both on every sync and every admin publish.
4. **Media never flows through the site.** `/api/dl/...` on the VPS answers a
   `302` to a presigned HF CDN URL. Don't turn it into a proxy — the bucket
   stays private and the VPS stays out of the byte path.
5. **Uploads use the smallest version, and only ≤ 15 GB.** Vidara and
   content.st both re-encode, so a 4K remux is pure waste; link only a file
   whose resolution tier ≤ the slot's (see "Encode providers").
6. **State is edited in one place only.** Every edit goes through the CLI or
   the admin panel; they write the JSON files, push them to the bucket, publish
   D1 + KV and commit `state/`. Never hand-edit the bucket's state.
7. **Credentials are hardcoded and real.** This is a private single-user
   project; keep `docs/credentials-and-env.md` and `.env` out of public
   repositories and screenshots.
8. **Docs change in the same commit as the code.** A route, env var, state
   file or provider that the docs do not know is a bug waiting to happen.
9. **The site is gold-on-obsidian with a light mode that actually works.**
   The palette lives in `index.css` (`:root` dark, `[data-theme="light"]`
   ivory, `.stage-dark` for the dark detail/lab pages). Text on a
   theme-coloured surface uses the `ink` token (`text-ink/70`), text on a
   dark plate or photo uses `text-white/*` — never a bare `text-white` on
   the page background, or light mode loses it. Every weight is the real
   variable Inter; don't re-add per-weight `@font-face` stubs.

## Where to change what

| Task | Files |
|---|---|
| Bucket scan, probing, TMDb, shows, manifest | `apps/tenbit-cli/src/{scanner,hf,probe,tmdb,manifest}.rs` |
| Manual corrections | `overrides.rs`, admin `MovieEditor.tsx` / `ShowEditor.tsx` |
| Ingest side, D1 + KV publish | `d1.rs`, `state_backup.rs`, `server.rs` (`/api/publish`) |
| Vidara / content.st / Vidmoly | `vidara.rs`, `contentst.rs`, `vidmoly.rs`, `matcher.rs` |
| Subtitles | `subtitles.rs` (+ `scripts/subtitles_extract.py` for ingest) |
| Admin API | `apps/tenbit-cli/src/server.rs`, `apps/tenbit-admin/src/api.ts` |
| Admin UI | `apps/tenbit-admin/src/**` |
| Public site | `apps/tenbit-web/src/**`, `server.js`, `worker/index.ts` |
| Media pipelines | `scripts/**`, `.github/workflows/**` |
| Deploy | `.github/workflows/deploy.yml` |
| Docs | this folder, root `README.md`, `AGENTS.md` |
