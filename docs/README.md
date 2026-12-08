# Tenbit Docs

Tenbit is a **personal, single-user movie library** built on a Hugging Face bucket.
It is deliberately NOT a streaming service: the website is a beautiful catalog, and
playback happens in VLC/IINA on the user's own devices. The only user is the owner
(no profiles, no recommendations, no ads).

This docs folder is the single source of truth for how the system works. Read
`architecture.md` first, then the topic docs as needed.

## Quick reference

| What | Where |
|---|---|
| Architecture & data flow | [architecture.md](architecture.md) |
| All credentials, env vars, ports | [credentials-and-env.md](credentials-and-env.md) |
| Every command (Mac stack, sync, CLI, deploy) | [operations.md](operations.md) |
| Hosting the site (VPS Node server, FreeMilk) | [operations.md](operations.md) → Public site |
| Filename analyzer (rules + Gemini AI) | [architecture.md](architecture.md) → Filename analyzer |
| Admin panel / VPS guide | [admin-panel.md](admin-panel.md) |

## The moving parts

| # | Piece | Tech | Runs where | Port |
|---|---|---|---|---|
| 1 | **tenbit-cli** | Rust | Mac (launchd) + Oracle VPS (systemd) | — |
| 2 | **tenbit serve** (admin panel) | Rust server + React UI | Mac / VPS | `8788` |
| 3 | **tenbit-web** (public site) | Node server + React UI | Oracle VPS (tunnel) + FreeMilk | `https://tenbit.thegt.dpdns.org` |
| 4 | **Hugging Face bucket** | HF storage | HF | `sacreblue/tenbit-bkp` |

```
                 ┌──────────────────────────────────────────────┐
                 │           Hugging Face Bucket                │
                 │   sacreblue/tenbit-bkp (movies/posters/nfo   │
                 │   / trailers / subtitles)                    │
                 └──────▲───────────────────────────▲──────────┘
                        │                           │
        tenbit-cli sync │                           │ media proxied through
        (scan, probe,   │                           │ the Worker (only the
        TMDb enrich)    │                           │ worker domain is exposed)
                        │                           │
              ┌─────────┴──────────┐      ┌─────────┴─────────────┐
              │ Cloudflare KV      │      │ tenbit-web Worker     │
              │ (manifest.json)    │      │ /api/movies /api/dl   │
              │                    │      │ /api/trailer /api/vidmoly
              └─────────▲──────────┘      └─────────▲─────────────┘
                        │                          │
              ┌─────────┴──────────┐               │
              │  tenbit serve      │               │
              │  (admin panel)     │               │
              │  overrides.json    │               │
              │  /api/analyze      │               │
              └────────────────────┘               │
                                                   ▼
                                          Browser / VLC / IINA
```

**Key insight:** the CLI is the "ingest" side (scans the bucket, probes media with
ffprobe over HTTP range requests, enriches with TMDb, writes the manifest). The
Worker is the "serve" side (reads the manifest from KV, proxies media with Range
support so only the worker domain is ever visible to clients, serves trailers and
Vidmoly embeds). The admin panel ties them together: it runs the CLI from a browser,
stores manual corrections in `overrides.json`, and offers a filename analyzer
(rule-based + Gemini AI) for judging downloads before adding them to the library.

## Golden rules (read before touching anything)

1. **The CLI is the source of truth.** Every sync regenerates the manifest from the
   bucket + `overrides.json`. Never edit the manifest in KV by hand.
2. **`overrides.json` always wins.** Manual corrections are applied after
   auto-detection on every sync and survive re-probes/re-enrichment.
3. **The worker is a proxy, not a store.** Media is streamed from HF through the
   worker so the HF domain never leaks. Worker CPU/egress limits are fine for this
   (one user, small catalog).
4. **Vidmoly has a 50-request/day cap** — cache aggressively, never poll encodes.
5. **The Gemini AI pass is optional and non-fatal.** The filename analyzer always
   works from rules; AI only fills gaps and can be disabled with `--no-ai`.
