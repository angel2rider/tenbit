// ============================================================
// Tenbit Cloudflare Worker
// Serves React SPA + proxies Hugging Face bucket content
// ============================================================

interface Env {
  ASSETS: any;
  MANIFEST: any;
  DB?: any;
  HF_TOKEN: string;
  HF_BUCKET: string;
  TMDB_API_KEY?: string;
  // When set, /api/dl and /api/stream require a per-path HMAC signature
  // (issued by /api/stream-url, the CLI, or this worker for trailers). When
  // unset, everything works as before (unsigned).
  STREAM_SIGNING_SECRET?: string;
}

interface MovieEntry {
  id: string;
  title: string;
  stream: string;
  versions?: { id: string; stream: string }[];
}

interface VidmolyEntry {
  file_code: string;
  embed_url: string;
  status: string;
  canplay: boolean;
}

interface VidmolyState {
  entries?: Record<string, VidmolyEntry>;
}

interface ManifestData {
  movies: MovieEntry[];
}

const HF_API_BASE = "https://huggingface.co";
const DEFAULT_BUCKET = "Angelrider/test";
const MANIFEST_KV_KEY = "manifest";

// In-memory cache for the bucket's trailers/ listing, so trailer resolution
// is fast while still picking up new uploads within a few seconds.
let trailerListCache: { at: number; paths: string[] } | null = null;
const TRAILER_CACHE_TTL_MS = 5_000;
const TRAILER_EXT_RE = /\.(mp4|mkv|mov|webm|m4v)$/i;

// In-memory cache for the assembled manifest. Rebuilding it from D1 (5
// batched queries + JSON assembly for the whole catalog) on EVERY /api/dl
// request blows the free plan's 10ms CPU budget -> intermittent "1102" 503s
// mid-download. A short TTL (5s) keeps admin edits near-instant while making
// stream requests cheap.
let manifestCache: { at: number; data: unknown } | null = null;
const MANIFEST_CACHE_TTL_MS = 60_000;

// In-memory cache for provider encode maps (Byse/Vidmoly and Vidara), so polling
// and parallel requests don't hit KV or D1 repeatedly.
let vidmolyCache: { at: number; data: Record<string, VidmolyEntry> } | null = null;
let vidaraCache: { at: number; data: Record<string, VidmolyEntry> } | null = null;
const ENCODE_CACHE_TTL_MS = 60_000;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // Light per-IP throttle on API endpoints (enumeration protection).
    // Stream endpoints are EXCLUDED — they get their own generous limiter
    // further down, and a video player legitimately makes 100+ range
    // requests/min (double-throttling caused playback stalls).
    const isStreamPath =
      path.startsWith("/api/dl/") || path.startsWith("/api/stream/");
    if (path.startsWith("/api/") && !isStreamPath) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip, apiBuckets, API_RATE_LIMIT, API_RATE_WINDOW_MS)) {
        return new Response("Too Many Requests", { status: 429 });
      }
    }

    // --- API Routes ---

    // GET /api/manifest - Return the manifest
    if (path === "/api/manifest") {
      return handleManifest(env);
    }

    // GET /api/movies - List all movies
    if (path === "/api/movies") {
      return handleMovies(env);
    }

    // GET /api/movies/:id - Get movie details
    if (path.startsWith("/api/movies/")) {
      const rawId = path.split("/api/movies/")[1];
      if (rawId) {
        const id = decodeURIComponent(rawId);
        return handleMovieDetail(id, env);
      }
    }

    // GET /api/shows - List all TV shows
    if (path === "/api/shows") {
      return handleShows(env);
    }

    // GET /api/shows/:id - Get TV show details or season details
    if (path.startsWith("/api/shows/")) {
      const rest = path.replace("/api/shows/", "");
      const parts = rest.split("/");
      const showId = decodeURIComponent(parts[0] || "");
      if (parts.length >= 3 && parts[1] === "season" && parts[2]) {
        const seasonNum = parseInt(parts[2], 10);
        return handleSeasonDetail(showId, seasonNum, env);
      }
      return handleShowDetail(showId, env);
    }

    // GET /api/search?q= — full-text search over the catalog (D1 FTS5)
    if (path === "/api/search") {
      const q = url.searchParams.get("q") || "";
      return handleSearch(q, env);
    }

    // GET /api/trailer/:slug - Resolve a trailer path from the live bucket
    // listing, so a freshly-uploaded trailer works instantly (no sync needed)
    if (path.startsWith("/api/trailer/")) {
      const slug = decodeURIComponent(path.replace("/api/trailer/", ""));
      return handleTrailerResolve(slug, env);
    }

    // GET /api/vidmoly or /api/byse or /api/vidara - Return the encode map
    if (path === "/api/vidmoly" || path === "/api/byse") {
      return handleVidmoly(env);
    }
    if (path === "/api/vidara") {
      return handleVidara(env);
    }

    // GET /api/speedtest - Stream generated payload for speed measurement and latency check
    if (path === "/api/speedtest") {
      return handleSpeedtest(url);
    }


    // GET /api/stream-url?movie=<id>&version=<version-id> — resolve a movie
    // (and optional version) to its signed /api/dl URL. The frontend uses this
    // for copy/open/playlist actions; the signature scopes the URL to exactly
    // one file and expires (default 24h), so shared links can't be repurposed
    // and eventually stop working. Rate-limited because it MINTs valid URLs —
    // without this, anyone could enumerate movie ids and mint unlimited links.
    if (path === "/api/stream-url") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip, mintBuckets, MINT_RATE_LIMIT, MINT_RATE_WINDOW_MS)) {
        return new Response("Too Many Requests", { status: 429 });
      }
      return handleStreamUrl(url, env);
    }

    // GET /api/stream/:id or /api/dl/:id - Proxy media stream with Range support
    // Both accept a movie ID, a URL-safe title slug, or fall back to legacy
    // file-path mode. A `?version=<id>` picks a specific version.
    //
    // Privacy hardening: when STREAM_SIGNING_SECRET is set, every stream
    // request must carry a valid `expires` + `sig` (HMAC over the decoded
    // path) — otherwise anyone could stream the whole library. A per-IP rate
    // limit throttles scrapers regardless.
    if (path.startsWith("/api/stream/") || path.startsWith("/api/dl/")) {
      const prefix = path.startsWith("/api/stream/") ? "/api/stream/" : "/api/dl/";
      const rawSlug = path.replace(prefix, "");
      let slug = decodeURIComponent(rawSlug);
      const versionId = url.searchParams.get("version");

      // Per-IP throttle on stream endpoints. NOTE: in-memory counters are
      // per-isolate (best-effort — Cloudflare may spread one IP's requests
      // across isolates), so the HMAC signature gate is the real protection;
      // this is a cheap second layer that still catches single-isolate
      // scraper bursts.
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip, streamRateBuckets, STREAM_RATE_LIMIT, STREAM_RATE_WINDOW_MS)) {
        return new Response("Too Many Requests", { status: 429 });
      }

      // Signature gate — applies to every form (real filename, movie id, slug).
      let sigOk = await verifySignature(
        slug,
        url.searchParams.get("expires"),
        url.searchParams.get("sig"),
        env
      );
      if (!sigOk && rawSlug !== slug) {
        // Handle files whose literal bucket key contains percent-encoded tokens (e.g. "%2B")
        if (
          await verifySignature(
            rawSlug,
            url.searchParams.get("expires"),
            url.searchParams.get("sig"),
            env
          )
        ) {
          sigOk = true;
          slug = rawSlug;
        }
      }
      if (!sigOk) {
        return jsonResponse({ success: false, error: "Forbidden" }, 403);
      }

      // A real filename (extension present) with no version parameter needs NO manifest lookup — skip
      // the expensive D1 rebuild entirely. This is the path vidmoly's remote
      // downloader uses (the real filename in the URL), and it keeps stream
      // requests off the 10ms CPU budget that caused intermittent 1102s.
      if (!versionId && (/\.[a-z0-9]{2,5}$/i.test(rawSlug) || rawSlug.includes("/"))) {
        return handleStream(slug, request, env);
      }

      try {
        const manifest = await fetchManifestData(env) as ManifestData;

        // 1. A ?version= id pins an exact file — search ALL movies for it.
        //    Version ids are globally unique (resolution label + path hash),
        //    so this works even when two movies slugify to the same string.
        if (versionId) {
          const versionMovie = manifest.movies.find((m) =>
            m.versions?.some((v) => v.id === versionId)
          );
          if (versionMovie) {
            const version = versionMovie.versions!.find((v) => v.id === versionId)!;
            return handleStream(version.stream, request, env);
          }
        }

        // 2. Try to resolve as a movie ID, title, or URL-safe slug
        const movie = manifest.movies.find(
          (m) =>
            m.id === slug ||
            m.title.toLowerCase() === slug.toLowerCase() ||
            slugify(m.title) === slug
        );

        if (movie) {
          let filePath: string;
          if (versionId && movie.versions) {
            const version = movie.versions.find((v) => v.id === versionId);
            filePath = version?.stream || movie.stream;
          } else {
            filePath = movie.stream;
          }
          return handleStream(filePath, request, env);
        }
      } catch {
        // Manifest fetch failed — fall through to legacy file-path mode
      }

      // Legacy fallback: treat slug as an actual file path
      return handleStream(slug, request, env);
    }

    // GET /api/poster/:id - Proxy poster image
    if (path.startsWith("/api/poster/")) {
      const filePath = path.replace("/api/poster/", "");
      return handleImage(filePath, env);
    }

    // GET /api/backdrop/:id - Proxy backdrop image
    if (path.startsWith("/api/backdrop/")) {
      const filePath = path.replace("/api/backdrop/", "");
      return handleImage(filePath, env);
    }

    // GET /api/tmdb-image/* - Proxy TMDb images
    if (path.startsWith("/api/tmdb-image/")) {
      const imagePath = path.replace("/api/tmdb-image/", "");
      return handleTmdbImage(imagePath);
    }

    // OPTIONS /api/subtitles/* - CORS preflight for embed players
    if (request.method === "OPTIONS" && path.startsWith("/api/subtitles/")) {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "*",
        },
      });
    }

    // GET /api/subtitles/* - Proxy WebVTT subtitle files from HF bucket
    if (path.startsWith("/api/subtitles/")) {
      const subPath = path.replace("/api/subtitles/", "");
      return handleSubtitle(subPath, env, request);
    }

    // --- Fallback: Serve static assets (React SPA) ---
    // Add privacy/security headers on top of the static asset responses: the
    // Referer header would otherwise reveal this site's origin to any third
    // party the page loads (video embeds, etc.).
    const assetResponse = await env.ASSETS.fetch(request);
    const headers = new Headers(assetResponse.headers);
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Content-Type-Options", "nosniff");
    // Strict CSP: the site loads nothing external (fonts are self-hosted), so
    // lock it down to same-origin + the vidmoly embed player. 'unsafe-inline'
    // for styles is required by the app's inline style attributes.
    headers.set(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self'",
        "img-src 'self' data: https: blob:",
        "font-src 'self'",
        "media-src 'self' blob: https:",
        "frame-src 'self' https: blob: data:",
        "connect-src 'self' https:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; ")
    );
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
};

// ============================================================
// Stream URL signing + rate limiting
// ============================================================

const STREAM_SIG_TTL_SECS = 24 * 3600; // default expiry for issued URLs

/// HMAC-SHA256 over `msg`, hex-encoded (Web Crypto — available on Workers).
async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(msg)
  );
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/// Constant-time hex comparison (avoids length/prefix timing leaks).
function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/// Build a signed /api/dl URL for a bucket file path. Returns an unsigned URL
/// when no secret is configured (backwards compatible).
async function signStreamUrl(env: Env, filePath: string, ttlSecs = STREAM_SIG_TTL_SECS): Promise<string> {
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  const secret = env.STREAM_SIGNING_SECRET;
  if (!secret) return `/api/dl/${encodedPath}`;
  const expires = Math.floor(Date.now() / 1000) + ttlSecs;
  const sig = await hmacHex(secret, `${filePath}:${expires}`);
  return `/api/dl/${encodedPath}?expires=${expires}&sig=${sig}`;
}

/// Verify an incoming `expires` + `sig` pair for a decoded stream path.
/// Returns true when signing is disabled (no secret configured).
async function verifySignature(
  filePath: string,
  expires: string | null,
  sig: string | null,
  env: Env
): Promise<boolean> {
  const secret = env.STREAM_SIGNING_SECRET;
  if (!secret) return true; // signing disabled — accept everything
  if (!expires || !sig) return false;
  const ts = Number(expires);
  if (!Number.isFinite(ts) || ts <= 0 || Date.now() > ts * 1000) return false;
  const expected = await hmacHex(secret, `${filePath}:${expires}`);
  return timingSafeEqualHex(sig.toLowerCase(), expected);
}

/// GET /api/stream-url?movie=<id>&version=<version-id> or ?episode=<id> or ?stream=<path>
async function handleStreamUrl(url: URL, env: Env): Promise<Response> {
  try {
    const rawStream = url.searchParams.get("stream");
    if (rawStream) {
      const streamUrl = await signStreamUrl(env, rawStream);
      return jsonResponse({ success: true, data: { url: streamUrl } });
    }

    const episodeId = url.searchParams.get("episode");
    const movieId = url.searchParams.get("movie") || "";
    const versionId = url.searchParams.get("version");
    const manifest = (await fetchManifestData(env)) as ManifestData & { shows?: any[] };

    if (episodeId) {
      for (const show of manifest.shows || []) {
        for (const season of show.seasons || []) {
          for (const ep of season.episodes || []) {
            if (ep.id === episodeId) {
              let filePath = ep.stream;
              if (versionId && ep.versions) {
                const v = ep.versions.find((ver: any) => ver.id === versionId);
                if (v) filePath = v.stream;
              }
              const streamUrl = await signStreamUrl(env, filePath);
              return jsonResponse({ success: true, data: { url: streamUrl } });
            }
          }
        }
      }
      return jsonResponse({ success: false, error: "Episode not found" }, 404);
    }

    const movie = manifest.movies.find(
      (m) =>
        m.id === movieId ||
        m.title.toLowerCase() === movieId.toLowerCase() ||
        slugify(m.title) === movieId
    );
    if (!movie) {
      return jsonResponse({ success: false, error: "Movie not found" }, 404);
    }
    let filePath = movie.stream;
    if (versionId && movie.versions) {
      const version = movie.versions.find((v) => v.id === versionId);
      if (!version) {
        return jsonResponse({ success: false, error: "Version not found" }, 404);
      }
      filePath = version.stream;
    }
    const streamUrl = await signStreamUrl(env, filePath);
    return jsonResponse({ success: true, data: { url: streamUrl } });
  } catch (error) {
    return jsonResponse({ success: false, error: String(error) }, 500);
  }
}

// In-memory per-IP rate limits. Best-effort: counters live per isolate, so
// this throttles single-isolate bursts but is NOT a hard limit across the
// whole worker fleet — the HMAC signature gate is the real protection.
const streamRateBuckets = new Map<string, { count: number; windowStart: number }>();
// Generous limit: a video player makes many range requests per minute (IINA/mpv
// can burst well past 60/min on a fast connection, which caused playback
// stalls). The HMAC signature gate is the real protection; this only catches
// sustained single-isolate scraper bursts.
const STREAM_RATE_LIMIT = 600; // /api/dl + /api/stream requests per min per IP
const STREAM_RATE_WINDOW_MS = 60_000;
const mintBuckets = new Map<string, { count: number; windowStart: number }>();
const MINT_RATE_LIMIT = 30; // /api/stream-url (URL minting) per min per IP
const MINT_RATE_WINDOW_MS = 60_000;
const apiBuckets = new Map<string, { count: number; windowStart: number }>();
const API_RATE_LIMIT = 120; // all other /api/* endpoints per min per IP
const API_RATE_WINDOW_MS = 60_000;
const RATE_MAX_BUCKETS = 10_000;

function rateLimited(
  ip: string,
  buckets: Map<string, { count: number; windowStart: number }>,
  limit: number,
  windowMs: number
): boolean {
  const now = Date.now();
  const bucket = buckets.get(ip);
  if (!bucket || now - bucket.windowStart > windowMs) {
    buckets.set(ip, { count: 1, windowStart: now });
    return false;
  }
  bucket.count += 1;
  if (bucket.count > limit) return true;
  // Lazy cleanup so the maps never grow unbounded.
  if (buckets.size > RATE_MAX_BUCKETS) {
    for (const [key, b] of buckets) {
      if (now - b.windowStart > windowMs) buckets.delete(key);
    }
  }
  return false;
}

// ============================================================
// Handler Functions
// ============================================================

function bucketUrl(bucket: string, filePath: string): string {
  // `filePath` is the ACTUAL bucket filename (callers already URL-decode once
  // from the request pathname). Encode each path segment so special characters
  // (spaces, #, %, …) survive the trip to HF — but NEVER decode again here: a
  // filename that legitimately contains "%2B" (e.g. "...DD%2B5.1-Pahe.in.mkv")
  // would be turned into "+" and HF would 404 on the renamed file.
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  // NOTE: no `?download=true` — measured ~40% faster TTFB on range requests
  // from HF's CDN without it (the CDN redirect works either way).
  return `${HF_API_BASE}/buckets/${bucket}/resolve/${encodedPath}`;
}

/**
 * Fetch the manifest. Source order:
 * 1. D1 (source of truth) — strongly consistent, so admin edits appear
 *    instantly (no KV propagation lag). Assembled from relational rows.
 * 2. KV (cache written by the CLI alongside D1) — covers D1 failures and
 *    the transition period before D1 is populated.
 * 3. HF bucket manifest.json — last-resort fallback.
 *
 * Every source is passed through `sanitizeManifest` so the API never exposes
 * the raw `image.tmdb.org` host — the browser only ever talks to this worker.
 */
async function fetchManifestData(env: Env): Promise<unknown> {
  // 0. In-memory cache (fresh within 5s) — avoids the D1 rebuild CPU cost on
  //    every stream request (which caused intermittent 1102 CPU-limit 503s).
  if (manifestCache && Date.now() - manifestCache.at < MANIFEST_CACHE_TTL_MS) {
    return manifestCache.data;
  }

  // 1. Fetch from KV cache (contains the complete, fast, monolithic manifest.json)
  // KV reads cost 0 D1 rows and return sub-millisecond from Cloudflare's global edge cache.
  try {
    const kvData = await env.MANIFEST.get(MANIFEST_KV_KEY);
    if (kvData) {
      const kvManifest = sanitizeManifest(JSON.parse(kvData));
      manifestCache = { at: Date.now(), data: kvManifest };
      return kvManifest;
    }
  } catch (e) {
    // KV read failed, fall through to D1
  }

  // 2. Fallback to D1 ONLY if KV is not populated or failed
  if (env.DB) {
    try {
      const fromD1 = await fetchManifestFromD1(env.DB);
      if (fromD1) {
        const d1Manifest = sanitizeManifest(fromD1);
        manifestCache = { at: Date.now(), data: d1Manifest };
        return d1Manifest;
      }
    } catch (e) {
      // D1 read failed
    }
  }

  // 3. Fallback: fetch from HF bucket
  const bucket = env.HF_BUCKET || DEFAULT_BUCKET;
  const url = bucketUrl(bucket, "manifest.json");
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${env.HF_TOKEN}` },
  });
  if (!response.ok) {
    throw new Error(`Manifest not found in bucket: ${response.status}`);
  }
  const parsed = sanitizeManifest(await response.json());
  manifestCache = { at: Date.now(), data: parsed };
  return parsed;
}

/// Strip the `https://image.tmdb.org` host from poster/backdrop fields so API
/// JSON never reveals the TMDb origin — the frontend proxies those through
/// /api/tmdb-image/ (which itself handles bare `t/p/...` paths).
function stripTmdbHost(value: unknown): unknown {
  if (typeof value === "string" && value.startsWith("https://image.tmdb.org/")) {
    return value.slice("https://image.tmdb.org".length); // -> "/t/p/w500/x.jpg"
  }
  return value;
}

function sanitizeManifest(manifest: any): any {
  if (manifest && Array.isArray(manifest.movies)) {
    for (const m of manifest.movies) {
      if (!m) continue;
      m.poster = stripTmdbHost(m.poster);
      m.backdrop = stripTmdbHost(m.backdrop);
      m.tmdbPosterUrl = stripTmdbHost(m.tmdbPosterUrl);
      m.tmdbBackdropUrl = stripTmdbHost(m.tmdbBackdropUrl);
    }
  }
  return manifest;
}

/**
 * Reassemble the manifest JSON shape (same as the CLI's manifest.json) from
 * the D1 relational rows. Returns null when D1 isn't populated yet, so the
 * caller falls back to KV/bucket.
 */
async function fetchManifestFromD1(db: any): Promise<any> {
  const [
    metaRes,
    movieRes,
    versionRes,
    audioRes,
    subRes,
    showRes,
    seasonRes,
    episodeRes,
    epVersionRes,
  ] = await db.batch([
    db.prepare("SELECT key, value FROM meta"),
    db.prepare("SELECT * FROM movies ORDER BY sort_order"),
    db.prepare("SELECT * FROM versions ORDER BY movie_id, sort_order"),
    db.prepare(
      "SELECT owner_type, owner_id, idx, codec, language, channels, bitrate, is_default FROM audio_tracks"
    ),
    db.prepare(
      "SELECT owner_type, owner_id, idx, language, codec, is_default, forced, vtt_url FROM subtitle_tracks"
    ),
    db.prepare("SELECT * FROM shows ORDER BY sort_order"),
    db.prepare("SELECT * FROM seasons ORDER BY show_id, sort_order, season_number"),
    db.prepare("SELECT * FROM episodes ORDER BY show_id, season_number, sort_order, episode_number"),
    db.prepare("SELECT * FROM episode_versions ORDER BY episode_id, sort_order"),
  ]);

  const meta = new Map<string, string>();
  for (const r of metaRes.results || []) meta.set(r.key, r.value);
  if (!meta.has("generated_at")) return null; // not published to D1 yet

  const versionRows = versionRes.results || [];
  const audioRows = audioRes.results || [];
  const subRows = subRes.results || [];
  const showRows = showRes?.results || [];
  const seasonRows = seasonRes?.results || [];
  const episodeRows = episodeRes?.results || [];
  const epVersionRows = epVersionRes?.results || [];

  const toAudio = (r: any) => ({
    index: r.idx,
    codec: r.codec,
    language: r.language,
    channels: r.channels,
    bitrate: r.bitrate ?? null,
    isDefault: !!r.is_default,
  });
  const toSub = (r: any) => ({
    index: r.idx,
    language: r.language,
    codec: r.codec,
    isDefault: !!r.is_default,
    forced: !!r.forced,
    ...(r.vtt_url ? { vttUrl: r.vtt_url } : {}),
  });

  // Pre-index audio & sub tracks by "owner_type:owner_id"
  const audioByOwner = new Map<string, any[]>();
  for (const a of audioRows) {
    const key = `${a.owner_type}:${a.owner_id}`;
    const list = audioByOwner.get(key);
    if (list) list.push(toAudio(a));
    else audioByOwner.set(key, [toAudio(a)]);
  }

  const subByOwner = new Map<string, any[]>();
  for (const s of subRows) {
    const key = `${s.owner_type}:${s.owner_id}`;
    const list = subByOwner.get(key);
    if (list) list.push(toSub(s));
    else subByOwner.set(key, [toSub(s)]);
  }

  // Pre-index versions by movie_id
  const versionsByMovie = new Map<string, any[]>();
  for (const v of versionRows) {
    const item = {
      id: v.id,
      label: v.label,
      stream: v.stream,
      resolution: v.resolution,
      codec: v.codec,
      bitrate: v.bitrate,
      fps: v.fps,
      hdr: !!v.hdr,
      dolbyVision: !!v.dolby_vision,
      container: v.container,
      fileSize: v.file_size,
      audioTracks: audioByOwner.get(`version:${v.id}`) || [],
      subtitleTracks: subByOwner.get(`version:${v.id}`) || [],
      badges: v.badges ? JSON.parse(v.badges) : [],
    };
    const list = versionsByMovie.get(v.movie_id);
    if (list) list.push(item);
    else versionsByMovie.set(v.movie_id, [item]);
  }

  const movies = (movieRes.results || []).map((r: any) => ({
    id: r.id,
    title: r.title,
    year: r.year,
    duration: r.duration,
    resolution: r.resolution,
    codec: r.codec,
    bitrate: r.bitrate,
    fps: r.fps,
    hdr: !!r.hdr,
    dolbyVision: !!r.dolby_vision,
    container: r.container,
    fileSize: r.file_size,
    audioTracks: audioByOwner.get(`movie:${r.id}`) || [],
    subtitleTracks: subByOwner.get(`movie:${r.id}`) || [],
    stream: r.stream,
    trailer: r.trailer,
    poster: r.poster,
    backdrop: r.backdrop,
    tmdbId: r.tmdb_id,
    overview: r.overview,
    genres: r.genres ? JSON.parse(r.genres) : null,
    rating: r.rating,
    tmdbPosterUrl: r.tmdb_poster_url,
    tmdbBackdropUrl: r.tmdb_backdrop_url,
    badges: r.badges ? JSON.parse(r.badges) : [],
    versions: versionsByMovie.get(r.id) || [],
  }));

  // Pre-index episode versions by episode_id
  const epVersionsByEp = new Map<string, any[]>();
  for (const ev of epVersionRows) {
    const item = {
      id: ev.id,
      label: ev.label,
      stream: ev.stream,
      resolution: ev.resolution,
      codec: ev.codec,
      bitrate: ev.bitrate,
      fps: ev.fps,
      hdr: !!ev.hdr,
      dolbyVision: !!ev.dolby_vision,
      container: ev.container,
      fileSize: ev.file_size,
      audioTracks: audioByOwner.get(`episode_version:${ev.id}`) || [],
      subtitleTracks: subByOwner.get(`episode_version:${ev.id}`) || [],
      badges: ev.badges ? JSON.parse(ev.badges) : [],
    };
    const list = epVersionsByEp.get(ev.episode_id);
    if (list) list.push(item);
    else epVersionsByEp.set(ev.episode_id, [item]);
  }

  // Pre-index episodes by "show_id:season_number"
  const episodesBySeason = new Map<string, any[]>();
  for (const e of episodeRows) {
    const key = `${e.show_id}:${e.season_number}`;
    const item = {
      id: e.id,
      episodeNumber: e.episode_number,
      seasonNumber: e.season_number,
      title: e.title,
      overview: e.overview,
      airDate: e.air_date,
      stillPath: e.still_path,
      tmdbStillUrl: e.tmdb_still_url,
      rating: e.rating,
      duration: e.duration,
      resolution: e.resolution,
      codec: e.codec,
      bitrate: e.bitrate,
      fps: e.fps,
      hdr: !!e.hdr,
      dolbyVision: !!e.dolby_vision,
      container: e.container,
      fileSize: e.file_size,
      stream: e.stream,
      audioTracks: audioByOwner.get(`episode:${e.id}`) || [],
      subtitleTracks: subByOwner.get(`episode:${e.id}`) || [],
      badges: e.badges ? JSON.parse(e.badges) : [],
      versions: epVersionsByEp.get(e.id) || [],
    };
    const list = episodesBySeason.get(key);
    if (list) list.push(item);
    else episodesBySeason.set(key, [item]);
  }

  // Pre-index seasons by show_id
  const seasonsByShow = new Map<string, any[]>();
  for (const sn of seasonRows) {
    const item = {
      seasonNumber: sn.season_number,
      title: sn.title || `Season ${sn.season_number}`,
      overview: sn.overview,
      poster: sn.poster,
      tmdbPosterUrl: sn.tmdb_poster_url,
      episodes: episodesBySeason.get(`${sn.show_id}:${sn.season_number}`) || [],
    };
    const list = seasonsByShow.get(sn.show_id);
    if (list) list.push(item);
    else seasonsByShow.set(sn.show_id, [item]);
  }

  const shows = showRows.map((s: any) => ({
    id: s.id,
    title: s.title,
    firstAirYear: s.first_air_year,
    overview: s.overview,
    poster: s.poster,
    backdrop: s.backdrop,
    tmdbId: s.tmdb_id,
    genres: s.genres ? JSON.parse(s.genres) : null,
    rating: s.rating,
    tmdbPosterUrl: s.tmdb_poster_url,
    tmdbBackdropUrl: s.tmdb_backdrop_url,
    trailer: s.trailer,
    badges: s.badges ? JSON.parse(s.badges) : [],
    seasons: seasonsByShow.get(s.id) || [],
  }));

  const totalEpisodes = shows.reduce((sum: number, s: any) => sum + (s.seasons || []).reduce((sSum: number, sn: any) => sSum + (sn.episodes || []).length, 0), 0);

  return {
    version: Number(meta.get("manifest_version") || 1),
    generated_at: meta.get("generated_at") || "",
    total_movies: Number(meta.get("total_movies") || movies.length),
    total_shows: Number(meta.get("total_shows") || shows.length),
    total_episodes: Number(meta.get("total_episodes") || totalEpisodes),
    total_size: Number(meta.get("total_size") || 0),
    movies,
    shows,
  };
}

async function handleManifest(env: Env): Promise<Response> {
  try {
    const manifest = await fetchManifestData(env);
    return jsonResponse({ success: true, data: manifest });
  } catch (error) {
    return jsonResponse(
      { success: false, error: `Failed to fetch manifest: ${error}` },
      500
    );
  }
}

async function handleMovies(env: Env): Promise<Response> {
  try {
    const manifest = await fetchManifestData(env) as { movies: any[] };
    const [vidmoly, vidara] = await Promise.all([
      fetchVidmolyData(env),
      fetchVidaraData(env),
    ]);
    mergeVidmoly(manifest.movies, vidmoly);
    mergeVidara(manifest.movies, vidara);
    return jsonResponse({
      success: true,
      data: { movies: manifest.movies, total: manifest.movies.length },
    });
  } catch (error) {
    return jsonResponse(
      { success: false, error: `Failed to fetch movies: ${error}` },
      500
    );
  }
}

async function handleMovieDetail(id: string, env: Env): Promise<Response> {
  try {
    const manifest = await fetchManifestData(env) as { movies: any[] };
    const movie = manifest.movies.find(
      (m) => m.id === id || m.title.toLowerCase() === id.toLowerCase()
    );
    if (!movie) {
      return jsonResponse({ success: false, error: `Movie '${id}' not found` }, 404);
    }
    const [vidmoly, vidara] = await Promise.all([
      fetchVidmolyData(env),
      fetchVidaraData(env),
    ]);
    mergeVidmoly([movie], vidmoly);
    mergeVidara([movie], vidara);
    return jsonResponse({ success: true, data: { movie } });
  } catch (error) {
    return jsonResponse(
      { success: false, error: `Failed to fetch movie: ${error}` },
      500
    );
  }
}

async function handleShows(env: Env): Promise<Response> {
  try {
    const manifest = (await fetchManifestData(env)) as { shows?: any[] };
    const shows = manifest.shows || [];
    const [vidmoly, vidara] = await Promise.all([
      fetchVidmolyData(env),
      fetchVidaraData(env),
    ]);
    mergeVidmolyShows(shows, vidmoly);
    mergeVidaraShows(shows, vidara);
    return jsonResponse({
      success: true,
      data: { shows, total: shows.length },
    });
  } catch (error) {
    return jsonResponse(
      { success: false, error: `Failed to fetch TV shows: ${error}` },
      500
    );
  }
}

async function handleShowDetail(id: string, env: Env): Promise<Response> {
  try {
    const manifest = (await fetchManifestData(env)) as { shows?: any[] };
    const show = (manifest.shows || []).find(
      (s) => s.id === id || s.title.toLowerCase() === id.toLowerCase() || slugify(s.title) === id
    );
    if (!show) {
      return jsonResponse({ success: false, error: `TV Show '${id}' not found` }, 404);
    }
    const [vidmoly, vidara] = await Promise.all([
      fetchVidmolyData(env),
      fetchVidaraData(env),
    ]);
    mergeVidmolyShows([show], vidmoly);
    mergeVidaraShows([show], vidara);
    return jsonResponse({ success: true, data: { show } });
  } catch (error) {
    return jsonResponse(
      { success: false, error: `Failed to fetch TV show: ${error}` },
      500
    );
  }
}

async function handleSeasonDetail(showId: string, seasonNum: number, env: Env): Promise<Response> {
  try {
    const manifest = (await fetchManifestData(env)) as { shows?: any[] };
    const show = (manifest.shows || []).find(
      (s) => s.id === showId || s.title.toLowerCase() === showId.toLowerCase() || slugify(s.title) === showId
    );
    if (!show) {
      return jsonResponse({ success: false, error: `TV Show '${showId}' not found` }, 404);
    }
    const [vidmoly, vidara] = await Promise.all([
      fetchVidmolyData(env),
      fetchVidaraData(env),
    ]);
    mergeVidmolyShows([show], vidmoly);
    mergeVidaraShows([show], vidara);
    const season = (show.seasons || []).find((s: any) => s.seasonNumber === seasonNum);
    if (!season) {
      return jsonResponse({ success: false, error: `Season ${seasonNum} not found` }, 404);
    }
    return jsonResponse({ success: true, data: { season, showTitle: show.title } });
  } catch (error) {
    return jsonResponse(
      { success: false, error: `Failed to fetch season: ${error}` },
      500
    );
  }
}

/// FTS5 match expression from a raw query. Tokens are sanitized (quotes and
/// operators can't break the parser) and AND'd; the last token is a prefix
/// match so search works while typing: `"jawan" AND "2023"*`.
function buildFtsQuery(q: string): string {
  const tokens = q.toLowerCase().match(/[a-z0-9]+/g) || [];
  if (!tokens.length) return '""';
  const parts = tokens.map((t, i) => (i === tokens.length - 1 ? `"${t}"*` : `"${t}"`));
  return parts.join(" AND ");
}

/// GET /api/search?q= — FTS5 search over the catalog. Returns compact movie
/// objects (enough for search results). Falls back to an in-memory filter of
/// the manifest when D1 isn't available.
async function handleSearch(q: string, env: Env): Promise<Response> {
  const trimmed = q.trim().slice(0, 100);
  if (!trimmed) {
    return jsonResponse({ success: true, data: { movies: [], shows: [], total: 0 } });
  }

  let movies: any[] = [];
  let shows: any[] = [];

  const manifest = (await fetchManifestData(env)) as { movies?: any[]; shows?: any[] };
  const ql = trimmed.toLowerCase();

  // Search shows in memory
  shows = (manifest.shows || [])
    .filter(
      (s: any) =>
        s.title?.toLowerCase().includes(ql) ||
        String(s.firstAirYear).includes(trimmed) ||
        (s.genres || []).some((g: string) => g.toLowerCase().includes(ql))
    )
    .slice(0, 10);

  if (env.DB) {
    try {
      const res = await env.DB.prepare(
        "SELECT id FROM movies_fts WHERE movies_fts MATCH ? ORDER BY rank LIMIT 25"
      )
        .bind(buildFtsQuery(trimmed))
        .all();
      const ids = (res.results || []).map((r: any) => r.id);
      if (ids.length) {
        movies = await fetchSearchMoviesByIds(env.DB, ids);
      }
    } catch (e) {
      // D1 search failed — fall through to in-memory filter
    }
  }

  if (!movies.length) {
    movies = (manifest.movies || [])
      .filter(
        (m: any) =>
          m.title?.toLowerCase().includes(ql) ||
          String(m.year).includes(trimmed) ||
          (m.genres || []).some((g: string) => g.toLowerCase().includes(ql))
      )
      .slice(0, 25);
  }

  return jsonResponse({
    success: true,
    data: { movies, shows, total: movies.length + shows.length },
  });
}

/// Compact movie objects (id/title/year/specs/badges — all the SearchBar
/// renders) for the given movie ids.
async function fetchSearchMoviesByIds(db: any, ids: string[]): Promise<any[]> {
  const placeholders = ids.map(() => "?").join(",");
  const res = await db
    .prepare(
      `SELECT id, title, year, duration, resolution, rating, badges, hdr, dolby_vision,
              poster, tmdb_poster_url, tmdb_backdrop_url
       FROM movies WHERE id IN (${placeholders})`
    )
    .bind(...ids)
    .all();
  return (res.results || []).map((r: any) => ({
    id: r.id,
    title: r.title,
    year: r.year,
    duration: r.duration,
    resolution: r.resolution,
    rating: r.rating,
    badges: JSON.parse(r.badges || "[]"),
    hdr: !!r.hdr,
    dolbyVision: !!r.dolby_vision,
    poster: stripTmdbHost(r.poster),
    tmdbPosterUrl: stripTmdbHost(r.tmdb_poster_url),
    tmdbBackdropUrl: stripTmdbHost(r.tmdb_backdrop_url),
  }));
}

// In-memory cache for resolved HF CDN URLs (valid for 15 minutes)
const cdnUrlCache = new Map<string, { url: string; expiresAt: number }>();
const CDN_URL_CACHE_TTL_MS = 15 * 60 * 1000;

/// Resolve a fresh HF CDN URL for `resolveUrl`, reusing the in-memory cache
/// when it is still valid (15 min TTL). Returns null if resolution fails.
async function resolveCdnUrl(
  resolveUrl: string,
  env: Env,
  force = false
): Promise<string | null> {
  if (!force) {
    const now = Date.now();
    const cached = cdnUrlCache.get(resolveUrl);
    if (cached && cached.expiresAt > now) return cached.url;
  }

  try {
    const resolveResponse = await fetch(resolveUrl, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${env.HF_TOKEN}` },
      redirect: "manual",
    });
    if (resolveResponse.status === 302 || resolveResponse.status === 301) {
      const cdnUrl = resolveResponse.headers.get("Location");
      if (cdnUrl) {
        cdnUrlCache.set(resolveUrl, {
          url: cdnUrl,
          expiresAt: Date.now() + CDN_URL_CACHE_TTL_MS,
        });
        return cdnUrl;
      }
    }
  } catch (err) {
    // ignore — caller falls back
  }
  return null;
}

function streamUnavailable(): Response {
  return new Response(JSON.stringify({ error: "Stream unavailable" }), {
    status: 502,
    headers: { "Content-Type": "application/json" },
  });
}

async function handleStream(
  filePath: string,
  request: Request,
  env: Env
): Promise<Response> {
  const bucket = env.HF_BUCKET || DEFAULT_BUCKET;
  const resolveUrl = bucketUrl(bucket, filePath);

  const range = request.headers.get("Range");
  const ifRange = request.headers.get("If-Range");
  const ifNoneMatch = request.headers.get("If-None-Match");
  const ifModifiedSince = request.headers.get("If-Modified-Since");

  const cdnHeaders: Record<string, string> = {};
  if (range) cdnHeaders["Range"] = range;
  if (ifRange) cdnHeaders["If-Range"] = ifRange;
  if (ifNoneMatch) cdnHeaders["If-None-Match"] = ifNoneMatch;
  if (ifModifiedSince) cdnHeaders["If-Modified-Since"] = ifModifiedSince;

  // An incoming HEAD should return headers only — a full-body fetch of a
  // multi-GB file would hang the prober (VLC, aria2, vidmoly all HEAD first).
  const isHead = request.method === "HEAD";

  const fetchOpts = (headers: Record<string, string>) => ({
    method: isHead ? "HEAD" : "GET",
    headers,
  });

  // 1. Check in-memory CDN URL cache (0ms latency for byte-range requests)
  const cached = cdnUrlCache.get(resolveUrl);
  if (cached && cached.expiresAt > Date.now()) {
    try {
      const response = await fetch(cached.url, fetchOpts(cdnHeaders));
      if (response.ok || response.status === 206 || response.status === 304) {
        return buildStreamResponse(response, filePath, isHead);
      }
      // Stale/invalid CDN URL, evict cache
      cdnUrlCache.delete(resolveUrl);
    } catch {
      cdnUrlCache.delete(resolveUrl);
    }
  }

  // 2. Resolve fresh CDN URL via HEAD request
  const cdnUrl = await resolveCdnUrl(resolveUrl, env);
  if (cdnUrl) {
    try {
      const response = await fetch(cdnUrl, fetchOpts(cdnHeaders));
      if (response.ok || response.status === 206 || response.status === 304) {
        return buildStreamResponse(response, filePath, isHead);
      }
    } catch (err) {
      // Fall through to direct proxy
    }
  }

  // 3. Fallback: Direct proxy with auto-follow redirects
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.HF_TOKEN}`,
    ...cdnHeaders,
  };
  try {
    const response = await fetch(resolveUrl, fetchOpts(headers));
    if (response.ok || response.status === 206 || response.status === 304) {
      return buildStreamResponse(response, filePath, isHead);
    }
  } catch (err) {
    // ignore
  }

  return streamUnavailable();
}

function buildStreamResponse(
  response: Response,
  filePath: string,
  isHead = false
): Response {
  // Trailers get re-uploaded with the same filename, so the browser must
  // revalidate every time (no-cache -> ETag/If-None-Match round-trip) — a
  // replaced trailer is reflected instantly. Movie files are effectively
  // immutable -> cache for a year.
  const isTrailer = filePath.toLowerCase().includes("trailers/");
  const cacheControl = isTrailer
    ? "no-cache"
    : "public, max-age=31536000, immutable";

  const responseHeaders: Record<string, string> = {
    "Content-Type": getContentType(filePath),
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl,
  };

  // For revalidation (304), only ETag matters; skip body headers.
  if (response.status !== 304) {
    const cl = response.headers.get("Content-Length");
    if (cl) responseHeaders["Content-Length"] = cl;
    const cr = response.headers.get("Content-Range");
    if (cr) responseHeaders["Content-Range"] = cr;
  }
  const etag = response.headers.get("ETag");
  if (etag) responseHeaders["ETag"] = etag;

  return new Response(isHead ? null : response.body, {
    status: response.status,
    headers: responseHeaders,
  });
}

async function handleImage(rawPath: string, env: Env): Promise<Response> {
  try {
    // The URL pathname arrives percent-encoded — decode once to the real
    // filename. `bucketUrl` must NOT decode (see its comment), so the decode
    // happens here exactly once.
    const filePath = decodeURIComponent(rawPath);
    const bucket = env.HF_BUCKET || DEFAULT_BUCKET;
    const url = bucketUrl(bucket, filePath);

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${env.HF_TOKEN}` },
    });
    if (!response.ok) {
      return new Response(`Image not found: ${response.status}`, {
        status: response.status,
      });
    }
    const contentType = response.headers.get("Content-Type") || "image/jpeg";
    return new Response(response.body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=86400",
      },
    });
  } catch (error) {
    return new Response(`Image error: ${error}`, { status: 500 });
  }
}

function vttToSrt(vtt: string): string {
  // Remove WEBVTT header and any leading notes/metadata
  let s = vtt.replace(/^WEBVTT[^\n\r]*(\r?\n)+/, "");
  // Replace VTT timestamp format (00:00:00.000) with SRT format (00:00:00,000)
  s = s.replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})/g, "$1,$2");
  return s.trim() + "\n";
}

async function handleSubtitle(rawPath: string, env: Env, request?: Request): Promise<Response> {
  try {
    const subPath = decodeURIComponent(rawPath).trim();
    console.log(`[SUBTITLE_REQUEST] path=${subPath} UA=${request?.headers.get("user-agent")} IP=${request?.headers.get("cf-connecting-ip")}`);
    const isSrt = subPath.toLowerCase().endsWith(".srt");
    const bucket = env.HF_BUCKET || DEFAULT_BUCKET;
    const fullPath = subPath.startsWith("subtitles/") ? subPath : `subtitles/${subPath}`;

    let response = await fetch(bucketUrl(bucket, fullPath), {
      headers: { Authorization: `Bearer ${env.HF_TOKEN}` },
    });

    // If SRT was requested and not directly stored, fetch the VTT and convert
    if (!response.ok && isSrt) {
      const vttPath = fullPath.replace(/\.srt$/i, ".vtt");
      response = await fetch(bucketUrl(bucket, vttPath), {
        headers: { Authorization: `Bearer ${env.HF_TOKEN}` },
      });
      if (response.ok) {
        const vttText = await response.text();
        const srtText = vttToSrt(vttText);
        return new Response(srtText, {
          status: 200,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Cache-Control": "public, max-age=604800, s-maxage=604800",
          },
        });
      }
    }

    if (!response.ok) {
      return new Response(`Subtitle not found: ${response.status}`, {
        status: response.status,
      });
    }

    return new Response(response.body, {
      status: 200,
      headers: {
        "Content-Type": isSrt ? "text/plain; charset=utf-8" : "text/vtt; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Cache-Control": "public, max-age=604800, s-maxage=604800",
      },
    });
  } catch (error) {
    return new Response(`Subtitle error: ${error}`, { status: 500 });
  }
}

async function handleTmdbImage(imagePath: string): Promise<Response> {
  // Accept any of: a full https://image.tmdb.org/... URL, a bare t/p/... path
  // (what the sanitized manifest carries), or a bare filename.
  let tmdbUrl: string;
  if (/^https?:\/\//i.test(imagePath)) {
    tmdbUrl = imagePath;
  } else if (imagePath.startsWith("t/p/")) {
    tmdbUrl = `https://image.tmdb.org/${imagePath.replace(/^\//, "")}`;
  } else {
    tmdbUrl = `https://image.tmdb.org/t/p/original/${imagePath.replace(/^\//, "")}`;
  }
  try {
    const response = await fetch(tmdbUrl);
    if (!response.ok) {
      return new Response(`TMDb image not found: ${response.status}`, {
        status: response.status,
      });
    }
    const contentType = response.headers.get("Content-Type") || "image/jpeg";
    return new Response(response.body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        // Short cache + stale-while-revalidate so a re-matched poster shows
        // up quickly instead of a week-old image (and the admin/frontend both
        // cache-bust with the manifest timestamp anyway).
        "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
      },
    });
  } catch (error) {
    return new Response(`TMDb image error: ${error}`, { status: 500 });
  }
}

// ============================================================
// Helpers
// ============================================================

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      // API data must never be cached — the manifest can change at any moment
      // (admin edits publish to KV instantly), so clients always revalidate.
      "Cache-Control": "no-cache",
      // Privacy hardening: never leak this site's origin to third parties via
      // the Referer header, and don't let browsers sniff response types.
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function normalizeEmbedUrl(url: string | undefined): string {
  if (!url) return "";
  return url.replace(/^https?:\/\/byse\.sx\/e\//i, "https://bysefujedu.com/e/");
}

/** Fetch the vidmoly/byse encode map. KV first (zero D1 row reads), then in-memory cache, then D1 fallback. */
async function fetchVidmolyData(env: Env): Promise<Record<string, VidmolyEntry>> {
  // 0. In-memory cache
  if (vidmolyCache && Date.now() - vidmolyCache.at < ENCODE_CACHE_TTL_MS) {
    return vidmolyCache.data;
  }

  // 1. KV first (key 'byse' or 'vidmoly' — single edge key read, 0 D1 rows)
  try {
    const kvData = (await env.MANIFEST.get("byse")) || (await env.MANIFEST.get("vidmoly"));
    if (kvData) {
      const parsed = JSON.parse(kvData) as VidmolyState;
      const raw = parsed.entries || {};
      for (const k of Object.keys(raw)) {
        if (raw[k]?.embed_url) {
          raw[k].embed_url = normalizeEmbedUrl(raw[k].embed_url);
        }
      }
      vidmolyCache = { at: Date.now(), data: raw };
      return raw;
    }
  } catch (e) {
    // KV failed, fall through to D1
  }

  // 2. D1 fallback (only when KV is unavailable or empty)
  if (env.DB) {
    try {
      const res = await env.DB.prepare(
        "SELECT stream_path, file_code, embed_url, status, canplay FROM vidmoly_links"
      ).all();
      const entries: Record<string, VidmolyEntry> = {};
      for (const r of res.results || []) {
        entries[r.stream_path] = {
          file_code: r.file_code,
          embed_url: normalizeEmbedUrl(r.embed_url),
          status: r.status,
          canplay: !!r.canplay,
        };
      }
      vidmolyCache = { at: Date.now(), data: entries };
      return entries;
    } catch (e) {
      // D1 failed
    }
  }

  return {};
}

/** Attach `vidmoly` info to every movie (movie-level = best ready entry)
 *  and to each version (entry keyed by that version's stream path). */
function mergeVidmoly(movies: any[], vidmoly: Record<string, VidmolyEntry>): void {
  for (const movie of movies) {
    const versions = movie.versions || [];
    let best: VidmolyEntry | null = null;
    for (const version of versions) {
      const entry = version?.stream ? vidmoly[version.stream] : undefined;
      if (entry) {
        version.vidmoly = entry;
        version.byse = entry;
      }
      if (entry && entry.canplay && !best) best = entry;
    }
    // Movie-level: prefer the primary stream's entry, else the best ready one
    const primary = movie.stream ? vidmoly[movie.stream] : undefined;
    const finalEntry = primary || best || null;
    movie.vidmoly = finalEntry;
    movie.byse = finalEntry;
  }
}

/** Attach `vidmoly` and `byse` info to every show, season, and episode. */
function mergeVidmolyShows(shows: any[], vidmoly: Record<string, VidmolyEntry>): void {
  for (const show of shows) {
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) {
        for (const version of ep.versions || []) {
          const entry = version?.stream ? vidmoly[version.stream] : undefined;
          if (entry) {
            version.vidmoly = entry;
            version.byse = entry;
          }
        }
        const primary = ep.stream ? vidmoly[ep.stream] : undefined;
        let best = primary;
        if (!best || !best.canplay) {
          for (const v of ep.versions || []) {
            if (v.vidmoly && v.vidmoly.canplay) {
              best = v.vidmoly;
              break;
            }
          }
        }
        const finalEntry = best || primary || null;
        ep.vidmoly = finalEntry;
        ep.byse = finalEntry;
      }
    }
  }
}

/// GET /api/vidmoly — raw vidmoly state (all entries keyed by stream path).
async function handleVidmoly(env: Env): Promise<Response> {
  try {
    const vidmoly = await fetchVidmolyData(env);
    return jsonResponse({ success: true, data: vidmoly });
  } catch (error) {
    return jsonResponse({ success: false, error: String(error) }, 500);
  }
}

/** Fetch the vidara encode map. KV first (zero D1 row reads), then in-memory cache, then D1 fallback. */
async function fetchVidaraData(env: Env): Promise<Record<string, VidmolyEntry>> {
  // 0. In-memory cache
  if (vidaraCache && Date.now() - vidaraCache.at < ENCODE_CACHE_TTL_MS) {
    return vidaraCache.data;
  }

  // 1. KV first (key 'vidara' — single edge key read, 0 D1 rows)
  try {
    const kvData = await env.MANIFEST.get("vidara");
    if (kvData) {
      const parsed = JSON.parse(kvData);
      const raw = parsed.entries || {};
      vidaraCache = { at: Date.now(), data: raw };
      return raw;
    }
  } catch (e) {
    // KV failed, fall through to D1
  }

  // 2. D1 fallback (only when KV is unavailable or empty)
  if (env.DB) {
    try {
      const res = await env.DB.prepare(
        "SELECT stream_path, file_code, embed_url, status, canplay FROM vidara_links"
      ).all();
      const entries: Record<string, VidmolyEntry> = {};
      for (const r of res.results || []) {
        entries[r.stream_path as string] = {
          file_code: r.file_code as string,
          embed_url: r.embed_url as string,
          status: r.status as string,
          canplay: !!r.canplay,
        };
      }
      vidaraCache = { at: Date.now(), data: entries };
      return entries;
    } catch (e) {
      // D1 failed
    }
  }

  return {};
}

/** Attach `vidara` info to every movie (movie-level = best ready entry)
 *  and to each version (entry keyed by that version's stream path). */
function mergeVidara(movies: any[], vidara: Record<string, VidmolyEntry>): void {
  for (const movie of movies) {
    const versions = movie.versions || [];
    let best: VidmolyEntry | null = null;
    for (const version of versions) {
      const entry = version?.stream ? vidara[version.stream] : undefined;
      if (entry) {
        version.vidara = entry;
      }
      if (entry && entry.canplay && !best) best = entry;
    }
    const primary = movie.stream ? vidara[movie.stream] : undefined;
    movie.vidara = primary || best || null;
  }
}

/** Attach `vidara` info to every show, season, and episode. */
function mergeVidaraShows(shows: any[], vidara: Record<string, VidmolyEntry>): void {
  for (const show of shows) {
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) {
        for (const version of ep.versions || []) {
          const entry = version?.stream ? vidara[version.stream] : undefined;
          if (entry) {
            version.vidara = entry;
          }
        }
        const primary = ep.stream ? vidara[ep.stream] : undefined;
        let best = primary;
        if (!best || !best.canplay) {
          for (const v of ep.versions || []) {
            if (v.vidara && v.vidara.canplay) {
              best = v.vidara;
              break;
            }
          }
        }
        ep.vidara = best || primary || null;
      }
    }
  }
}

/// GET /api/vidara — raw vidara state (all entries keyed by stream path).
async function handleVidara(env: Env): Promise<Response> {
  try {
    const vidara = await fetchVidaraData(env);
    return jsonResponse({ success: true, data: vidara });
  } catch (error) {
    return jsonResponse({ success: false, error: String(error) }, 500);
  }
}

/// List the bucket's trailers/ folder with a short in-memory cache.
async function listTrailerFiles(env: Env): Promise<string[]> {
  const now = Date.now();
  if (trailerListCache && now - trailerListCache.at < TRAILER_CACHE_TTL_MS) {
    return trailerListCache.paths;
  }
  const bucket = env.HF_BUCKET || DEFAULT_BUCKET;
  const url = `${HF_API_BASE}/api/buckets/${bucket}/tree/trailers?recursive=true`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${env.HF_TOKEN}` },
  });
  if (!response.ok) {
    // Serve stale cache if we have one — better than failing the request
    if (trailerListCache) return trailerListCache.paths;
    throw new Error(`Trailer listing failed: ${response.status}`);
  }
  const entries = (await response.json()) as { type?: string; path?: string }[];
  const paths = entries
    .filter((e) => e.type === "file" && !!e.path && TRAILER_EXT_RE.test(e.path!))
    .map((e) => e.path!);
  trailerListCache = { at: now, paths };
  return paths;
}

/// Same slug convention as the CLI (lowercase, non-alnum runs -> single dash).
function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/// GET /api/trailer/:slug — the single authority for "which trailer does this
/// movie play". Resolution order:
/// 1. Explicit assignment from the manifest (freshest KV copy) — this catches
///    trailers the user picked by hand in the admin panel (any filename).
/// 2. A bucket file whose slug matches the movie title — real-time, so a
///    freshly-uploaded trailer works instantly even before KV propagates.
async function handleTrailerResolve(slug: string, env: Env): Promise<Response> {
  try {
    const files = await listTrailerFiles(env);
    const target = slugify(slug);

    // 1. Explicit assignment from the manifest (if any)
    let manifestTrailer: string | null = null;
    try {
      const manifest = (await fetchManifestData(env)) as {
        movies?: { title?: string; trailer?: string }[];
        shows?: { title?: string; trailer?: string }[];
      };
      const item = (manifest.movies || []).find(
        (m) => m.title && slugify(m.title) === target
      ) || (manifest.shows || []).find(
        (s) => s.title && slugify(s.title) === target
      );
      manifestTrailer = item?.trailer || null;
    } catch {
      // manifest read failed — fall through to bucket slug match
    }
    if (manifestTrailer) {
      const normalized = manifestTrailer.replace(/^\//, "");
      const url = await signStreamUrl(env, normalized);
      return jsonResponse({ found: true, url, path: normalized });
    }

    // 2. Bucket slug match (prefer exact basename, then any slug match)
    const slugMatches = files.filter((p) => {
      const stem = p
        .replace(/^trailers\//, "")
        .replace(/\.[^.]+$/, "")
        .toLowerCase();
      return slugify(stem) === target;
    });
    const match =
      slugMatches.find((p) => p.replace(/^trailers\//, "").replace(/\.[^.]+$/, "").toLowerCase() === target) ??
      slugMatches[0];
    if (match) {
      const url = await signStreamUrl(env, match);
      return jsonResponse({ found: true, url, path: match });
    }

    return jsonResponse({ found: false, url: null });
  } catch (e) {
    return jsonResponse({ found: false, url: null, error: String(e) });
  }
}

function getContentType(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase();
  const mimeTypes: Record<string, string> = {
    mkv: "video/x-matroska",
    mp4: "video/mp4",
    webm: "video/webm",
    avi: "video/x-msvideo",
    mov: "video/quicktime",
    vtt: "text/vtt; charset=utf-8",
    srt: "text/plain; charset=utf-8",
    ass: "text/plain; charset=utf-8",
    sub: "text/plain; charset=utf-8",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    json: "application/json",
  };
  return mimeTypes[ext || ""] || "application/octet-stream";
}

function handleSpeedtest(url: URL): Response {
  const sizeParam = url.searchParams.get("size");
  let totalBytes = 5 * 1024 * 1024; // 5 MB default
  if (sizeParam === "1mb") totalBytes = 1 * 1024 * 1024;
  else if (sizeParam === "2mb") totalBytes = 2 * 1024 * 1024;
  else if (sizeParam === "5mb") totalBytes = 5 * 1024 * 1024;
  else if (sizeParam === "10mb") totalBytes = 10 * 1024 * 1024;
  else if (sizeParam === "probe" || sizeParam === "ping") totalBytes = 64 * 1024; // 64 KB
  else if (sizeParam) {
    const parsed = parseInt(sizeParam, 10);
    if (!isNaN(parsed) && parsed > 0 && parsed <= 25 * 1024 * 1024) {
      totalBytes = parsed;
    }
  }

  // Pre-generate 64 KB block with pseudo-random byte variation (resists compression)
  const chunkSize = 64 * 1024;
  const chunk = new Uint8Array(chunkSize);
  for (let i = 0; i < chunkSize; i++) {
    chunk[i] = (i * 31 + 17) & 0xff;
  }

  let bytesSent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (bytesSent >= totalBytes) {
        controller.close();
        return;
      }
      const remaining = totalBytes - bytesSent;
      const toSend = Math.min(remaining, chunkSize);
      controller.enqueue(toSend === chunkSize ? chunk : chunk.subarray(0, toSend));
      bytesSent += toSend;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": totalBytes.toString(),
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      "Pragma": "no-cache",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "Content-Length",
      "Timing-Allow-Origin": "*",
    },
  });
}
