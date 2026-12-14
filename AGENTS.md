# Tenbit Agent Guidelines

## 1. Automatic GitHub & Codeberg Updates
- **Always update both GitHub (`origin/main`) and Codeberg (`codeberg/main`) every time changes are made.**
- Before ending a turn or after finishing a feature/fix, stage relevant files, commit with a concise, meaningful message, and push to both `origin main` and `codeberg main`.
- If Codeberg refuses the push (an environment that can only sign in to GitHub), say so in the answer and leave the commit on the branch — never silently skip it.
- Never commit credentials, session tokens, or temporary scratch files (ensure `.gitignore` rules are respected). `docs/credentials-and-env.md` and `.env` hold real keys — keep them out of public repos, screenshots and chat.

## 2. Compilation & VPS Deployment
- **NEVER** build cargo/rust on the VPS directly (the VPS has limited RAM and CPU and will OOM/hang).
- **Automated CI/CD (Recommended)**:
  - Pushing to `origin/main` automatically triggers `.github/workflows/deploy.yml` on a GitHub Actions runner.
  - It builds the admin UI and the site, cross-compiles the MUSL binary, transfers it to the VPS via SSH, restarts `tenbit.service`, then ships `server.js` + `dist/` to `/opt/tenbit/web/` and restarts `tenbit-web.service` (the public site).
- **Manual Fallback (from macOS)**:
  ```bash
  cargo zigbuild --target x86_64-unknown-linux-musl --release
  scp -i ~/.ssh/tenbit-vps apps/tenbit-cli/target/x86_64-unknown-linux-musl/release/tenbit ubuntu@140.245.223.105:/tmp/tenbit-new
  ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 "sudo mv /tmp/tenbit-new /opt/tenbit/tenbit && sudo chmod +x /opt/tenbit/tenbit && sudo systemctl restart tenbit.service"
  ```
- The admin UI is **embedded into the binary** (rust-embed): build `apps/tenbit-admin/dist` before cargo, or the build fails.
- Every sync or admin publish must run from the state directory (`/opt/tenbit` on the VPS, `apps/tenbit-cli` on the Mac) — the wrong CWD creates an empty `overrides.json` and pushes it over the real one.

## 3. Video Upload Limits & Providers
- **File Size Limit**: Files queued for Vidara or content.st encodes must not exceed **15 GB**.
- **Providers**:
  - **Vidara** (`vidara.to`): supports multi-audio tracks and subtitles; primary in-browser host. Downloads are enabled (2026-12-13): `/d/<file_code>` passes an arithmetic captcha, then hands out a tokenized HLS master — `scripts/web_streams.py --source vidara` (GitHub Actions only) converts renditions to clean bucket MP4s (`web/<stream>.mp4`, all audio tracks kept) that the site plays direct from HF. Conversion is unattended: `web-streams.yml` runs on a 5-hour cron (20 titles/batch, movies first, failures retry), publishes `webstreams.json` to the bucket after every file, and Pages reads that bucket copy first — no manual KV seeding. Runs self-chain (limit=20) and a VPS watchdog re-dispatches if GitHub cron drops, so conversion needs no watching — private-repo Actions quota is the only pace limit, and runs resume when it resets.
  - **content.st**: Streamtape-family host — transcodes, `/e/` embed, remote add via `upload/url`; **GET-only API**, no delete and no subtitle API.
  - **Legacy Vidmoly**: still in the code as a fallback (50 requests/day); **Byse was removed** on 2026-12-08 — never add it back, and clean up its leftovers instead (`byse.json`, `BYSE_API_KEY`, KV `byse*`).
- **Provider rules** (shared in `matcher.rs`):
  - Always upload/link the **smallest version**; a host re-encodes to 720p anyway.
  - Never link a file to a **higher-resolution slot** than its own (`tier_allows_link`).
  - Link by **stream path**, never by filename — providers rename imports themselves (`Import from …` / a hash), and renaming is not possible.
  - Never queue a filename containing `#` (it truncates the URL → "FS: Not video file"); rename it in the bucket first.
  - An import at **0 bytes for 3 hours** is stalled; `sync` marks it `failed`, `remove-failed` clears it.
  - Never call a provider's API per request — status comes from the state files; `status`/`summary` must stay API-free.

## 4. Automated Media Ingest (aria2c + Stream-Unzip)
- Use `.github/workflows/remote-ingest.yml` (`workflow_dispatch`) to download direct links via `aria2c` and upload to the Hugging Face bucket.
- **Multi-Season Show Batch Ingestion**: Supports pasting multiple season URLs (one per line) to download, stream-unzip, and upload an entire show season-by-season in a **single runner run**, saving GitHub Actions startup overhead and compute minutes.
- **Live Unpacking Progress**: Streams real-time percentage, MB/s decompression speed, ETA, and overall archive progress in the GitHub Actions runner log.
- **Disk Preservation**: Cleans up extracted files and temporary directories after each season, keeping peak disk usage under ~5 GB even across multi-season runs.
- Automatically triggers `tenbit sync` on the VPS once after all seasons finish uploading so new titles appear in the library immediately.
- The admin panel drives the same workflow through **Remote Ingest** (`/api/actions/dispatch-ingest`) with live progress; use it instead of the GitHub UI when in the panel.
- YouTube downloads from datacenter IPs need cookies (`/api/cookies/youtube`, `/opt/tenbit/youtube-cookies.txt`) and `deno` installed — do not hardcode cookies in the repo.

## 5. Distributed Subtitle Sync (Vidara to Hugging Face)
- Use `.github/workflows/subtitles-sync.yml` (`workflow_dispatch` or recurring cron every 6 hours) to offload subtitle extraction from the Oracle VPS to GitHub runners.
- Queries Vidara for WebVTT tracks and stores them in the Hugging Face bucket (`subtitles/…`), tracked in `subtitles.json`.
- The updated `subtitles.json` is automatically synced back to `/opt/tenbit/` on the VPS and backed up to the `state-backups` branch.
- The site serves the tracks at `/api/subtitles/...`; a new subtitle pipeline must keep that route and the state file in sync.

## 6. Four Programs, Seven State Files
- The catalog's definition is **seven JSON files**: `manifest.json`, `overrides.json`, `vidara.json`, `contentst.json`, `webstreams.json`, `vidmoly.json`, `subtitles.json`.
- `manifest.json` + `overrides.json` always win; manual corrections survive every sync. Never edit D1, KV or `manifest.json` by hand — change `overrides.json` (or the admin panel) and sync/publish.
- The files live in three places (local disk, the HF bucket, git `state/`); D1 + KV are derived and rebuilt by `tenbit sync` or `tenbit publish`.
- The **VPS site** (`server.js`) reads the files; the **Worker** reads D1. Both must keep serving the same catalog — publish to both on every change.

## 7. Documentation Discipline
- **Docs change in the same commit as the code.** A new route, env var, provider, workflow or state file is not done until the matching doc says so.
- Where: `docs/architecture.md` (files, routes, data flow), `docs/operations.md` (commands, troubleshooting), `docs/credentials-and-env.md` (keys, ports, VPS), `docs/admin-panel.md` (panel API), `docs/history.md` (what changed and why), `docs/README.md` (index + golden rules), root `README.md` (the overview).
- Never let the docs describe a retired shape (the Worker as the live site, three state files, Vidmoly as the only provider, `/api/library` missing): the docs were rewritten on 2026-12-09 to match the code — keep them that way.

## 8. The Public Site & FreeMilk
- The live site is `apps/tenbit-web/server.js` on the VPS (`tenbit-web.service`, port 8787 behind the tunnel). The same site also runs on a **burner Cloudflare account as Pages** (project `tenbit-web` at `tenbit-web.pages.dev`, `npm run deploy` = pages deploy, Wrangler OAuth — no API token; KV seeded via `wrangler kv key put --remote`); there is no Worker deployment, and the custom-domain zone still lives on the old account.
- The site API is read-only (`GET`/`HEAD`; `POST` → `405`), `no-store` on the admin side, strict CSP/no-referrer, and `/api/dl` + `/api/stream` must stay a **302** to a presigned HF CDN URL on **every** deployment (VPS and Cloudflare Pages) — never proxy media through the VPS or Cloudflare (CF suspended the domain for video proxying once).
- FreeMilk publishes the same site as a server app (root `Dockerfile` + `scripts/serve-web.mjs`); the image carries no state, so the seven files are pulled from the bucket at boot. `HF_TOKEN` and `STREAM_SIGNING_SECRET` are registered API keys — never bake them into the image.
- If `STREAM_SIGNING_SECRET` rotates, update `wrangler.toml`, the VPS `.env`, `run-mac.sh` and the FreeMilk key in the same change.

## 9. Tests & Verification
- `cargo test` in `apps/tenbit-cli` (pure logic: resolution tiers, matching, merging, analyzer) and `npm run typecheck` in both `apps/tenbit-web` and `apps/tenbit-admin`.
- Run the site locally before claiming a UI/API fix (`npm run start` → `http://localhost:8787/`); run `./run-mac.sh status` before claiming the panel works.
- Never claim a deploy, a push or a provider upload you did not verify — say what was checked and what was not.
