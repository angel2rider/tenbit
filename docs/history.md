# History — how Tenbit got here

Tenbit started (2026-08-15) as one Rust CLI that turned a Hugging Face bucket
into a movie manifest with a Cloudflare Worker in front of it. Three and a half
months later it is four programs (CLI, admin panel, public site, legacy Worker)
around seven JSON state files, a D1 database, seven GitHub Actions workflows and
three video hosts (Vidara, content.st, legacy Vidmoly). This page is the record
of **what changed, why, and what was removed** — so a bug fixed once is not
re-learned, and so "why is this like that?" has an answer.

For how the system works today read [architecture.md](architecture.md); for how
to run it read [operations.md](operations.md); for the credentials and the VPS
layout read [credentials-and-env.md](credentials-and-env.md).

## At a glance

| Date | Era | Main change |
|---|---|---|
| 2026-08-15 | the start | CLI + Worker + admin panel; D1 becomes the catalog |
| 2026-08-16 | privacy & redundancy | signed URLs, CSP, fonts, no-referrer; state files in three places; media stops going through the Worker |
| 2026-08-17 | streaming | HF's CDN throughput measured; players stop being throttled |
| 2026-08-24 | shows & polish | TV shows everywhere, speed test, gold/obsidian UI, Lenis |
| 2026-09-19 | multi-host | Vidara + Byse encode providers |
| 2026-09-20 | subtitles | Vidara WebVTT → HF bucket, `subtitles.json` |
| 2026-09-21 | GitHub Actions compute | remote ingest (aria2c + stream-unzip), remote subtitle sync, Remote Ingest in the panel |
| 2026-09-30 → 10-04 | limits | D1 read/write limits, cookies modal, remux, nightly backup, ratings, ingest progress |
| 2026-10-16 | the site moves | Node `server.js` on the VPS (the Worker stops serving the site); bucket renamed |
| 2026-11-06 → 11-07 | ingest robustness | 65 GB runner disk, skip duplicates, permission + provider-URL fixes |
| 2026-11-22 | performance | Lighthouse pass: compact catalog, edge assets, CSS motion |
| 2026-12-08 | simplification | Byse removed, content.st added, site published on FreeMilk, player/API/deploy repair |
| 2026-12-09 | docs | the docs rewritten against the code, with a history |
| 2026-12-10 | content.st statuses | 12 stale statuses refreshed; the other 18 movies queued and finished (68/68) |
| 2026-12-10 | content.st ads | the embed's 4-click pop-under gate; the player sandboxes content.st only |
| 2026-12-12 | web streams | content.st renditions -> clean HF MP4s; the player defaults to Direct HF |
| 2026-12-10 | design sweep | real variable Inter, light mode made legible, badge plates, dead CSS classes |
| 2026-12-13 | Cloudflare again | site re-hosted on burner-account Worker (workers.dev, OAuth login); media redirect-only (302 to HF CDN — never proxy video through CF); KV re-seeded via wrangler --remote |
| 2026-12-13 | Pages, not Worker | burner deployment converted from Worker to Pages (functions/_lib/handler + catch-all + middleware); Worker deleted; media stays redirect-only |
| 2026-12-13 | Vidara downloads on | owner enabled downloads on Vidara (/d/ page instead of refusal); web_streams.py gained --source vidara (arithmetic-captcha template solver in scripts/captcha_exemplars.json + verify -> HLS master -> ffmpeg multi-input with .js segments allowed -> bucket web/<stream>.mp4); web-streams.yml dispatch gained source input (default vidara) |
| 2026-12-14 | Fully unattended conversion | web-streams.yml schedule cron every 5h (20 titles/batch, movies first, failed entries retry); script publishes webstreams.json to the bucket after every file and merges the bucket copy at startup (6h-kill safe); Pages fetchWebstreamsData reads bucket first, KV fallback — manual KV seeding retired |
| 2026-12-14 | Bulletproof unattended pipeline | script --max-minutes 300 clean-stop (publish steps always run); catalog_complete chain-stop marker; 5-attempt cap on dead titles; bucket state fallbacks in the workflow fetch step; workflow self-chain (actions:write, limit=20); VPS hourly watchdog dispatching when no run in 7h; Pages stale-cache fallback |
| 2026-12-14 | Transient failures no longer burn attempts | chained runs hit a Vidara-edge 502 storm and burned the 5-attempt cap on infrastructure errors; attempts now increment only on definitive failures (404 / ffmpeg), 502/503 joined the fetch retries (_fetch_text for playlist+master fetches), burned counters reset on the VPS |
| 2026-12-15 | Cloudflare publishing migrated to burner account | VPS + Mac env and sync.sh retargeted (account b4c5…, KV d51c…, D1 c689…), sync.sh CF literals converted to env refs, docs ids updated; manual KV seeding retired — panel/sync publish direct to burner KV+D1 (GitHub CF_* secrets set by repo owner in UI) |
| 2026-12-15 | D1 schema sync migration 0007 | CLI upserts expected movies.fingerprint + shows.trailer that no migration defined (old DB had manual ALTERs); 0007 adds both, applied to burner D1 and verified via VPS sync D1 publish |
| 2026-12-15 | Ingest title & web overlay fix | folder ingests titled as `Movies/Kaithi` with TMDb errors: scanner parsed the full bucket path as the movie name; `extract_movie_name` now strips `movies/`/`web/` roots and prefers the folder name, URL probe parsing uses only the basename (content-disposition paths can't leak a directory), `discover_movies`/`discover_tv_shows` skip `web/` conversion mirrors (webstreams overlay only via `webstreams.json`); cached movies whose primary stream was a `web/` mirror are rebuilt from their original files; Pages search ignores legacy `web/` mirror rows until D1 catches up; bucket state pull now merges instead of overwriting local overrides; web_streams.py fails fast on an expired HF token |
| 2026-12-16 | Acquire batches | the Acquire view queues mirrors from several titles and sends them as ONE Remote Ingest run: the dispatch payload is a multi-line `url` of `URL -> folder` mappings, which `parse_ingest_items()` already understands, so N movies ingest on one runner into their own folders. Mirror rows also carry a host hint (R2/workers.dev = direct, Google = single-stream quota-limited, transfer.it/snvhost = landing page); search results are checked against the catalog and badged **In library** / **Hidden** (normalized title + year, so remakes don't false-positive) |
| 2026-12-15 | Provider uploads fixed | Vidara/content.st uploads answered 502: they remote-add `TENBIT_WORKER_URL/api/dl/<stream>`, and `tenbit.thegt.dpdns.org` no longer resolved (DNS record gone), so the providers rejected the source URL ("invalid url" / "Could not find that website"). The VPS `.env` now points at `https://tenbit-web.pages.dev` (same signing secret, verified 302 to the HF CDN); both providers accepted the upload again. The console CSP beacon warning (cloudflareinsights) is unrelated and cosmetic |
| 2026-12-15 | Ingest filenames & Range-less hosts | a Google-hosted mirror URL ended in a 200+ char opaque token, so aria2 tried to create a file with that name and died with errno 36 "File name too long" (and 16 parallel connections earned 429s): the pre-flight now records Range support, Content-Disposition filename, content type and size (HEAD headers as fallback when the ranged GET is throttled), downloads single-stream when the host ignores Range, and every download name is sanitized and byte-capped (real name from the server, extension from the content type) |
| 2026-12-15 | Acquire (external source → ingest) | the admin panel gained an **Acquire** view: search HDHub4u (or IMDb id / page URL), resolve a title to verified direct links (hubdrive → hubcloud → gamerxyt → signed R2, with the hblinks archive fallback), then send the chosen link into the existing Remote Ingest pipeline. The resolver is `hdhub_agent.py` from the archive repo, deployed as `tenbit-acquire.service` on `127.0.0.1:8377` (venv with curl_cffi for the Chrome TLS fingerprint); the admin server proxies it at `/api/acquire/{health,search,resolve}` (`TENBIT_ACQUIRE_URL` overrides the target) |
| 2026-12-15 | Ingest failure isolation | a batch died on one dead MEGA link (userstorage 403 after expiring; HEAD still lies 200): remote ingest now pre-flights every URL with a Range GET and fails that item fast with its HTTP status, hints that MEGA direct links expire, and retries a rejected multi-connection download once with a single connection; the workflow syncs subtitles state and the catalog with `!cancelled()` so a partial batch keeps its successful items (Fighter's 3 tracks had been lost); /opt/tenbit-backup re-owned so the git backup stops failing |
| 2026-12-15 | Bug-audit sweep (Rust + site parity + ingest) | pure season folders (`Season 01/EP01.mkv`) no longer become the show name (shows merged under "Season 01"); filename-metadata tags match whole words only (`Inferno` is not NF, `Adventure` is not DV); UTF-8-safe slicing fixed in prefix stripping, `title_from_name`, env-quote parsing, Content-Disposition offsets and clean-name index math; transient TMDb outages no longer wipe cached movie/show metadata; cached episode versions match by stream path, not position; hidden show overrides are now filtered from the published catalog and stale show overrides pruned; `validate --repair` fills empty movie streams and recomputes totals; doctor/env edge cases (short HF token, lone quote char, second .env) fixed. Pages handler reaches parity with `server.js`: POST/PUT/DELETE get 405, `/api/webstreams` exists, movie detail accepts slugs, `/api/poster` delegates `t/p/` paths to TMDb, Vidara/content.st merges attach only `canplay` entries; `server.js` gains the separate 30/min stream-url mint limit, subtitle traversal rejection + SRT-from-VTT conversion, and explicit `Content-Length: 0` on 302s. Ingest hardened: basename zip routing, newline-only URL splitting (commas in signed URLs survive), duplicate-basename de-collision in zip extraction, all-skipped archives report success instead of triggering a full re-download, web-stream attempt cap also counts persistent 403s; workflows: no more `eval` in subtitles-sync, trailer slugify matches the CLI convention (underscores), subtitles state syncs to the VPS independent of the resync toggle |

## 1. The start (2026-08-15)

Commit `048d602 Initial commit: TenBit personal movie library stack` set the
shape that still holds: a **Rust CLI** that scans the Hugging Face bucket, probes
each file with ffprobe over HTTP ranges, enriches with TMDb and writes
`manifest.json`; a **Cloudflare Worker + React** site that reads it; a **React
admin panel** that runs the CLI from a browser; hardcoded credentials because
there is exactly one user.

The same day already brought the decisions the rest of the project leans on:

- **The catalog moved to Cloudflare D1** (`e3890e8`), with KV left as a cache.
  KV's eventual consistency had been showing stale edits on the site; D1 reads
  are strongly consistent.
- **Incremental publish** (`4bebe7c`): each movie row stores a fingerprint, so a
  republish rewrites one movie — not the whole catalog — and `movies_fts` gets
  its search rows in the same transaction.
- **FTS5 search** (`/api/search?q=`), and the first admin Dashboard for Vidmoly
  monitoring (`89d47de`).

Vidmoly was the only video host, and its quirks shaped the pipeline: a
50-requests/day API budget, encodes that take days, a browser embed, and a
remote upload that must pull a **worker URL** (not a bucket URL). Getting that
URL right took three attempts on 2026-08-15 (`5f93b32`, `8abd0e7`, `1d9ed78`):
a chunked streaming relay blew the Worker's CPU budget, raw HF URLs worked but
bypassed the Worker, so uploads settled on the Worker's
`/api/dl/<real filename>` — a real filename in the URL gives Vidmoly a real
`.mkv` name, and the fast path skips the manifest lookup entirely.

## 2. Privacy, redundancy, and media leaving the Worker (2026-08-16)

One day, five themes:

1. **Privacy hardening** (`1a822fe`, `c6d3406`, `e906dd0`): self-hosted Inter +
   Playfair Display fonts (Google Fonts no longer learns who visits), 
   `Referrer-Policy: no-referrer` on every response, a strict CSP, signed stream
   URLs (`/api/dl` + `expires` + `sig`), per-IP rate limits, and TMDb image hosts
   stripped out of API JSON. The name-bearing `*.workers.dev` URL was disabled so
   the site only answers on `tenbit.dpdns.org`.
2. **State redundancy** (`0245eb1`, `38a19dc`): `overrides.json` + `vidmoly.json`
   (and later every state file) started living in three places — local disk, the
   HF bucket, and git (`state/`, `TENBIT_GIT_BACKUP_DIR`). `git_backup` rebases
   before pushing, so the Mac and the VPS never collide. This ended
   "split-brain" edits: a machine that has not synced in a while pulls the
   freshest state first.
3. **Less UI** (`df33d37`, `efd3a51`): continue-watching/watch-progress and
   favorites were removed. Continue Watching later came back as a purely local
   row (localStorage, `lib/storage.ts`) — the server never stores watch state.
4. **Browser playback is a provider embed** (`c0bb4ef`): the "direct stream"
   engine (an HF `<video>` in the browser) was removed; in-browser playback is
   Vidara/Vidmoly embeds, and everything else is VLC/IINA via a copied URL.
5. **Ordering and actions** (`abe7c94`, `e980bf0`, `fc0b2cf`): Copy URL first,
   then local players, then browser playback; the library order stopped
   scrambling when a new movie was added.

## 3. Streaming (2026-08-17)

`5f92e24` measured the real limit: the HF bucket serves byte ranges from
`us.aws.cdn.hf.co`, and from India that leg caps at **~2.1 MB/s (~16 Mbps) per
connection** — from the Mac and the VPS, direct and proxied. The 302 is not the
bottleneck. The number became a feature: a movie's bitrate predicts whether it
streams smoothly, and the UI now shows it. `3b16b44` + `71cead6` stopped the
Worker from rate-limiting and throttling players (a player makes many range
requests per minute; the rate limit now excludes stream endpoints).

## 4. Shows, speed test, redesign (2026-08-24)

`744f1fc` added **TV shows**: the bucket's show folders become
`shows[]` with seasons and episodes, probed like movies, published to D1,
served at `/api/shows` and `/api/shows/:id/season/:n`, editable in a new admin
**show editor**. `97ca4a6` fixed the ingestion and parallel probing.
`c0c3569` added the **edge speed test** (a 64 KB ping + 2/5/10 MB downloads from
`/api/speedtest`) and the **playback suitability** card that compares a file's
bitrate with the measured line speed. The UI was rebuilt the same day in 24K gold
and obsidian (`e8c2e5c`, `4520462`, `f8199e2`) with Lenis smooth scrolling and
a motion overhaul (`1a8e924`, `2816468`).

## 5. Providers (2026-09-19 → 2026-12-08)

- **Vidara** (`vidara.to`) arrived with **Byse** on 2026-09-19 (`575f743`) as
  multi-host encode providers: remote upload, auto-linking by filename tokens,
  resolution-aware matching, per-version encode state, and admin views.
- **Subtitles** (`9c1a0ec`, 2026-09-20): Vidara's auto-generated WebVTT tracks
  are extracted, batched into the HF bucket under `subtitles/`, tracked in
  **`subtitles.json`**, served by `/api/subtitles/*` and shown in the site's
  player. The pipeline proved fragile (rate-limit wipes, duplicate language
  slugs) and needed retries + backoff (`eafd0a7`, `dfef676`).
- **Byse was removed entirely on 2026-12-08** (`3e9a253`) after the provider
  disabled the account (`403 {"msg":"Your account was disabled by
  administrator"}`). This was a deletion, not a hiding: the state file, API
  routes, admin view, worker code and workflow steps went with it. Vidara stayed
  as the primary host; **legacy Vidmoly** code stayed as a fallback.
- **content.st arrived the same day** (`e1f56d6`) as the second provider. It is
  the closest thing to Vidara that exists: a Streamtape-family host with 15 GB
  per file, no storage limit, transcoding and a real `/e/<code>` embed, but a
  **GET-only API** (`?key=`), no delete endpoint and no subtitle API. It reuses
  Vidara's state shape, matcher and admin view (`EncodeProviderView`), so adding
  it was a config + route + click, not a new architecture.

The provider rules that came out of that era are in
[operations.md](operations.md) → "Encode providers": upload the **smallest**
version (a host re-encodes to 720p anyway), never link a low-resolution file to
a higher-resolution slot, and never trust the host's filename (content.st titles
every import `Import from <host>` or a hash of the source URL).

## 6. GitHub Actions becomes the compute (2026-09-21 →)

The VPS is a 1 GB micro — it cannot download, unzip and upload 4K media. The
answer was **ephemeral GitHub runners**:

- `remote-ingest.yml` (`43c821a`, `b94232d`): `aria2c` downloads direct links,
  a streaming unzip extracts archives, ffmpeg pulls embedded subtitles, files go
  to the bucket; multi-season shows can be pasted as several links and run in one
  runner; peak disk stays under ~5 GB; the VPS syncs once at the end. The admin
  panel drives it through **Remote Ingest** (`/api/actions/dispatch-ingest`) and
  watches progress (`/api/actions/ingest-progress`, `IngestProgressView`).
- `subtitles-sync.yml` (every 6 hours + dispatch): moves subtitle extraction off
  the VPS.
- `deploy.yml`: builds the admin UI + site + musl binary and deploys them.
- `remux-media.yml`, `fetch-trailer.yml`, `nightly-sync.yml`,
  `runner-benchmark.yml`: one-off media repairs, cloud trailer fetching, a
  3 AM state backup/mirror, and a bandwidth leaderboard across runner OSes
  (`956fdf7` then made Ubuntu 22.04 the default and macOS the turbo option).

What the runners taught: datacenter IPs get YouTube's bot check (hence the
**Cookies** modal, `d0a1c84`), and runner disk is the real constraint
(`4f971c4` — 65 GB, skip duplicates; `6f5d206` — a `PermissionError` while
checking the root cache).

## 7. Limits (2026-09-30 → 10-04)

- **D1 has a write budget.** `2d6d200` (D1 row reads) and `d326b5e`, `6a1ece8`
  (writes) made the Worker cache reads, the CLI publish incrementally, and
  background provider syncs stop writing per tick. The rule since: only a real
  change writes.
- **Cloudflare's zone cache can serve stale JSON on the admin tunnel.** The
  panel's API now answers `Cache-Control: no-store`, the admin UI cache-busts
  every GET (`?_ts=`), and `index.html` is no-store too (`1a1fc7f`). The
  "edit saved, site still shows the old poster" bug was this, not D1.
- `f46f65d` added **MPA + TV age ratings** across site, panel and CLI.
- `520633b` added the **remux** workflow (strip corrupted audio tracks);
  `cb765a3` added the **nightly mirror** to a backup bucket.

## 8. The site moves to a Node server (2026-10-16)

The Worker had stopped being the right front door (media proxying was disabled
after an abuse flag, and the Worker's CPU budget fought the catalog). `2c6a387`
added `apps/tenbit-web/server.js`: a zero-dependency Node server that serves the
same SPA + API from the state files and answers `/api/dl/...` with a **302 to a
presigned HF CDN URL** — media never touches the VPS. The cloudflared tunnel
exposes it at `tenbit.thegt.dpdns.org`. The same day the bucket moved from
`Angelrider/test` to `sacreblue/tenbit-bkp` (`15d0b75`).

Two consequences that outlived the day:

- The **Worker is legacy**. It still carries the same API (and D1), but nothing
  deploys it per commit; the live site is `server.js`.
- **Deploying the binary does not deploy the site.** The site stayed six weeks
  stale because `deploy.yml` never shipped it; the deploy now scp's `server.js`
  and rsyncs `dist/` to `/opt/tenbit/web/` and restarts
  `tenbit-web.service`.

## 9. Ingest robustness (2026-11-06 → 11-07)

- `4f971c4` reclaimed 65+ GB of runner disk and skipped files already in the
  bucket — a 4K season does not fit on a stock runner twice.
- `6f5d206` stopped a `PermissionError` while checking the root cache from
  failing a whole ingest.
- `093b6f4` fixed the provider upload diagnostics and the worker URL the
  providers pull from — a 404 there looked like a provider failure.

## 10. Performance (2026-11-22)

`ae73dea` was a Lighthouse pass: `/api/library` became a **compact catalog**
(cards/hero fields only, ~68 KB instead of ~5 MB), the Worker embeds it in the
HTML shell, edge-cached assets and CSS-only motion replace JS work. The number
that matters is the first paint, not the API shape.

## 11. Simplification and the second front door (2026-12-08)

The last day so far, in order:

1. `8ad70ab` — the site is publishable on **FreeMilk** as a server app (root
   `Dockerfile` + `scripts/serve-web.mjs`): the image carries no state, the
   entrypoint pulls the seven state files at boot and refreshes them on a timer.
2. `00a9308` — repaired the player (`sources` selection, `videojs` crash), made
   `/api/library` real on the VPS server, and fixed the site deploy step.
3. `3e9a253` — **Byse removed**.
4. `e1f56d6` — **content.st added** as the second in-browser host.
5. `1e6679e` — a provider upload that cannot run now says so (the missing
   `CONTENTST_API_KEY` produced a silent, dead button).
6. `00abf67` — a **stack overflow** in the admin bulk upload: the Byse refactor
   had left `vidara::pick_upload_stream` delegating to a bare function of its own
   name. The implementation moved to `matcher.rs`; `662c76c` then stopped
   marking a still-healthy import stalled before 3 hours, and `35abfad` capped a
   content.st batch at 10 imports.

## 12. content.st statuses catch up (2026-12-10)

The site listed 12 movies with a `processing` content.st entry — including RRR,
Premalu, KGF 2, Manjummel Boys and Marco — so the player hid **Server 2** for
them, while the host had every one of those files `ready` (some for a day). The
state's statuses only change on `tenbit contentst sync`; the panel's background
sync is **Vidara-only**, and nothing else refreshes them. One `contentst sync`
(2 API calls) flipped all 12 and the site went to **50/50 playable** — the files
had finished; only the state was stale.

`contentst sync` also prunes an entry whose file disappeared and any entry left
`failed`; a `403 Unable to download webpage` import (Premam, Pulp Fiction) is a
dead duplicate — the films have a working encode — and the host has **no delete
API**, so those (and a duplicate 1.25 GB Inception and two `sample-5s` test
files) stay until they are removed in the content.st dashboard. They were
removed by hand the same day.

**Doing the rest of the catalog:** 18 movies had no content.st encode at all
(Sarvam Maya, Terrifier 1–3, The Avengers, The Dark Knight, The Dictator, The
Godfather, The Matrix, The Prestige, The Shawshank Redemption, The Social
Network, The Terminator, The Truman Show, The Wolf of Wall Street, Thor:
Ragnarok, Top Gun: Maverick, Vikram). `tenbit contentst queue --limit 10` (run
twice) queued all 18 — smallest version, ≤15 GB, **0 failed** — the state went
to 50 ready + 18 uploading and content.st pulled the files. A detached
10-minute refresher (`/tmp/contentst-refresh.sh` on the VPS) ran
`contentst sync` until nothing was in flight, then republished the six state
files via `/api/publish` so the bucket/FreeMilk saw them too. By 21:32 UTC
**all 18 were ready — 68 of 68 movies playable on content.st, 0 encoding,
0 uploading, 0 failed** — and the live site, the bucket and the player (The
Matrix, one of the last ten) agreed.

## 13. The design sweep (2026-12-10)

A pass over the site's look found four systemic problems, none of them new —
each had been true since the privacy font move (2026-08-16) and the gold
theme's early days:

1. **Every heading was faux-bold.** The privacy hardening replaced Google
   Fonts with self-hosted files, but the web app got a single 25 KB
   `Inter-normal-400` file declared at four weights — one regular cut, so
   `font-black` and `font-bold` headings were synthesized (smeared, uneven)
   and a measured width test proved every weight identical. The fix is the
   official **variable Inter** (`Inter-latin-wght.woff2`, 47 KB, weights
   100–900, OFL): real cuts everywhere, one file, still self-hosted. The
   `index.html` preload follows the new name.
2. **Light mode was mostly invisible.** ~150 hard-coded `text-white/*`
   classes sat on theme-coloured surfaces, so on ivory the card titles,
   filter chips, section labels and footer vanished, and the detail pages
   mixed dark stage text with ivory theme text. The fix is a theme-aware
   foreground: the **`ink` token** (`--ink` RGB channels, white on obsidian,
   charcoal on ivory) for text on the page background, plus a **`.stage-dark`**
   scope that re-pins the dark tokens for the detail pages, the speed lab and
   the search overlay (which stay dark in both themes). Text on dark plates
   and photos stays `text-white/*` by design.
3. **Half the badges had no style at all.** `bg-blue-500/8`,
   `border-white/6`, `bg-white/3` and friends are not in Tailwind's opacity
   scale, so those badge classes never generated CSS — resolution, codec,
   audio and container badges rendered as bare text. They are now solid
   obsidian plates with a tinted hairline and label (one hue per family),
   which also makes them legible on posters in both themes.
4. **Dead classes and faint labels.** `scrollbar-none` was used three times
   and never defined (scrollbars showed); `duration-800` and `py-0.2` are not
   real steps; the spec/audio/subtitle labels sat at 7–20% opacity. All
   lifted to real steps and readable opacities, gold text got a bronze
   variant for ivory (`--gold-text`), and the footer's fragmentary 9–10px
   labels were rebuilt at a proper scale.

The palette is untouched: obsidian plates, 24K gold, the ivory light theme.

## 13. Web streams (2026-12-12)

The content.st embed has no stream address in its page and gates play behind four
pop-unders; its dashboard Download is owner-only. The way out: content.st's
processed HLS rendition can be fetched with ffmpeg (the `/x/k` clean m3u8 + a
`Referer: https://content.st/`), remuxed to a faststart MP4 and stored in the
bucket as `web/<stream>.mp4`. `scripts/web_streams.py` does that on a GitHub
runner (`.github/workflows/web-streams.yml`), records `webstreams.json` and
publishes it; the site's player then defaults to **Direct HF** — a native
`<video>` from the HF CDN, no content.st player, no ads. The renditions are
content.st's ~1080p transcodes (~2–3 GB, ~1.5–2.5 Mbps), which stream
smoothly on HF's ~2.1 MB/s CDN; the provider embeds stay as fallbacks.

## What was removed, and why

| Thing | When | Why |
|---|---|---|
| Byse provider | 2026-12-08 | Provider disabled the account; keeping a dead host was more code than value |
| Direct-stream browser engine | 2026-08-16 | Provider embeds replaced it; the next day's measurement (~2.1 MB/s) showed why direct play was not viable |
| Chunked media relay | 2026-08-15 | Blew the Worker's 10 ms CPU budget mid-stream ("Worker exceeded CPU time limit") |
| MPV button | 2026-12-08 | MPV has no URL scheme to launch it — the button could not work |
| Continue Watching (server-side) | 2026-08-16 | Needs no server; it is a localStorage row on the visitor's device |
| Favorites row | 2026-08-16 | Local UI state, not catalog metadata (the `lib/storage.ts` helpers linger, unused) |
| `*.workers.dev` site URL | 2026-08-16 | The subdomain carried the owner's real name |
| Worker as the live site | 2026-10-16 → | CPU budget, media proxying disabled; replaced by `server.js` on the VPS |
| Slugged `/api/dl` URLs for provider uploads | 2026-08-15 | No file extension → "FS: Not video file" |
| Byse queue flags, `byse.json`, `BYSE_API_KEY` | 2026-12-08 | Dead with the provider (one cleanup pass outstanding — see below) |

## Bugs that taught the design

| Symptom | Cause | What it changed |
|---|---|---|
| admin "Upload" button did nothing | another app (an "Agent Router") held port 8788; the panel never bound | `run-mac.sh` checks the port owner and greps `/api/status` for `hf_bucket` before claiming the panel is up |
| bulk upload aborted the whole panel (69% CPU, `HTTP 000`) | `pick_upload_stream` called itself after the Byse → Vidara rename (stack overflow) | the shared logic lives in `matcher.rs`; batches are capped (10) |
| content.st imports sat at 0 bytes and never failed | content.st's importer can wedge for every link | a 0-byte import older than 3 hours is marked `failed` (`CONTENTST_STALL_MINUTES`) |
| content.st files titled `Import from …` / a 64-hex hash | content.st names imports itself and has no rename API | link by **stream path** in `contentst.json`, never by title |
| `#Home.2021.mkv` upload failed (`FS: Not video file`) | `#` becomes a URL fragment; the host decodes `%23` back to `#` | rename such files in the bucket (Xet dedup makes it instant) |
| the live site served the October build for six weeks | `deploy.yml` deployed the binary but not `web/` | the deploy ships `server.js` + `dist/` and restarts `tenbit-web.service` |
| `720p` badge on a 1080p file | resolution tier compared height; a 1920×1038 1.85:1 rip is 1080p | `resolution_tier` is width-first (`1920` → `1080p`) |
| `/api/dl/...` 404s / posters 302 to HF | a lead-slash TMDb path or an unknown file fell through to the bucket | TMDb `t/p/` paths route to `image.tmdb.org`; unknown files 404 |
| admin API answered 4-hour-old JSON | Cloudflare's zone cache on the tunnel | `no-store` on `/api/*`, `?_ts=` on admin GETs |
| `D1_ERROR: too many writes/reads` | every publish + background sync wrote every row | fingerprints + incremental publish; provider syncs don't write per tick |
| WebPlayer crashed (`videojs` ReferenceError) | server selection ran before the script loaded | `WebPlayer` builds its source list itself; no external player script |
| "Open in VLC" opened a broken path | the browser re-parses `vlc://http://…` as `vlc://http//…` | percent-encode the URL; `setup-vlc-scheme.sh` decodes it (re-run after changes) |
| panel asked to log in repeatedly | Google OAuth cookie scoped to the public domain | bearer token locally, Google OAuth on the public host |
| content.st upload button dead with no message | `CONTENTST_API_KEY` missing on the VPS | the provider summary reports `configured: false`, and the button names the missing key |
| the content.st panel says `VIDARA_API_KEY unset` while Vidara is configured | `ContentstView` copied Vidara's `envKeyName` | it now says `CONTENTST_API_KEY` |
| content.st statuses stopped refreshing after the 18 new imports | `file/info` was asked for all 68 codes; content.st caps a batch at 50 and answered `403` (silently ignored) | `sync` now reads statuses from `file/list` first and chunks `file/info` by 50, warning on failure |

## Known leftovers (a cleanup pass, not a feature)

This is intentionally a list of what is still lying around, so nobody mistakes
it for part of the design:

- On the VPS: `/opt/tenbit/byse.json`, `sessions.json`, `tunnel-token.txt`,
  `youtube-cookies.txt`, `vidmoly*.bak*`, `vidmoly.old.json`,
  `vidmoly_bundles/`, `vidmoly_daily_uploader.log`, `tenbit.bak`, `tenbit.prev`.
- In Cloudflare: the KV keys `byse` / `byse_v2` and the D1 `vidmoly_links` rows
  that pointed at Byse.
- In GitHub: the `BYSE_API_KEY` secret; in `/opt/tenbit/.env`, any Byse key.

None of it is read by the code any more. Remove it when convenient.

**content.st downloads (2026-12-12):** the dashboard's Download is real, but
owner-only: the watch page hands `dlOwner` to the uploader/an admin (one click,
no ads, the file at once) while viewers get `dl: false` and `/d/<code>` answers
"this video cannot be downloaded"; the API has no download endpoint. Enabling
downloads on content.st switches viewers to the ad-gated `/d/<id>` page.

**content.st ads (2026-12-10):** the embed has no stream URL in the page — it is
a 4-click smartlink gate (`plan.gate.clicks: 4`) plus a social bar, and the
player's `window.open` pop-unders are what make it unusable. `POST /x/k/<code>`
with `{"bc":""}` returns the direct m3u8, but it needs `Referer:
https://content.st/` and allows CORS only for content.st (the `.ts` segments
too), so a clean player needs a VPS proxy or the uploader's content.st login.
The player now sandboxes only the content.st iframe (Vidara's player 404s in a
sandbox) to block the pop-unders/redirects; the gate still advances because it
counts clicks whether `window.open` works or not.

**Known gap:** a provider action (`contentst upload` / `link` / `sync`, or the
panel's 30-min Vidara sync) publishes to KV + D1 but **not to the bucket** — the
six files reach the bucket only on a full `tenbit sync` or `POST /api/publish`.
A FreeMilk/local site can therefore lag a provider action until the next publish
(the VPS site reads its own files and is current). On 2026-12-10 the bucket's
`contentst.json` still held 1 entry while the VPS had 50 — push the file after a
provider action, or use the Dashboard's **Republish site**.

## Where the docs themselves came from

The docs were rewritten on 2026-12-09, after content.st and the Byse removal, to
match the code rather than the code of October: seven state files (not three), the
site as a Node server (not the Worker), `/api/library` on both servers, D1 as the
Worker's source of truth and the JSON files as the VPS site's, and providers as
Vidara + content.st + legacy Vidmoly (not Vidmoly alone).

When a feature, route, state file or provider changes, update the matching doc in
the same commit — a doc that lies is worse than no doc, because the next person
trusts it.
