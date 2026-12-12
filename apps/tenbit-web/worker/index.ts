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
const DEFAULT_BUCKET = "sacreblue/tenbit-bkp";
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

// In-memory cache for provider encode maps (Vidmoly and Vidara), so polling
// and parallel requests don't hit KV or D1 repeatedly.
let vidmolyCache: { at: number; data: Record<string, VidmolyEntry> } | null = null;
let vidaraCache: { at: number; data: Record<string, VidmolyEntry> } | null = null;
let contentstCache: { at: number; data: Record<string, VidmolyEntry> } | null = null;
let webstreamsCache: { at: number; data: Record<string, any> } | null = null;
const ENCODE_CACHE_TTL_MS = 60_000;

// Mirrored in public/_headers (applied to edge-served assets).
const SECURITY_HEADERS: Record<string, string> = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy": [
    "default-src 'self'",
    // Hash of the inline pre-paint theme snippet in index.html (inlined to
    // avoid a render-blocking request while keeping script-src strict).
    "script-src 'self' 'sha256-kvRSfuK2re7aQpf1DGtuDbCleWiSdrATMAoyJJ3XqHs='",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "media-src 'self' blob: https://*.hf.co",
    "frame-src 'self' https://vidara.to https://*.vidara.to https://content.st https://*.content.st https://vidmoly.me https://*.vidmoly.me https://vidmoly.biz https://*.vidmoly.biz blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // HTML shell: inject a preload for the first hero backdrop. Without this
    // the LCP image is discovered only after React downloads, parses ~40 KB
    // of catalog JSON and renders — a full extra network waterfall.
    if (path === "/" || path === "/index.html") {
      return handleDocument(request, env);
    }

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

    // GET /api/library - Compact catalog for the public UI (cards + hero only).
    // The full manifest is ~5 MB because every movie carries hundreds of
    // audio/subtitle track rows across versions. Parsing that on the main
    // thread dominated LCP/TBT. This endpoint ships only what the grid needs
    // (~40 KB); detail pages still use the full per-title endpoints.
    if (path === "/api/library") {
      return handleLibrary(env);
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

    // GET /api/vidmoly or /api/vidara - Return the encode map
    if (path === "/api/vidmoly") {
      return handleVidmoly(env);
    }
    if (path === "/api/vidara") {
      return handleVidara(env);
    }
    if (path === "/api/contentst") {
      return handleContentst(env);
    }

    // GET /api/speedtest - Stream generated payload for speed measurement and latency check
    if (path === "/api/speedtest") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip, speedtestBuckets, SPEEDTEST_RATE_LIMIT, SPEEDTEST_RATE_WINDOW_MS)) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "60", "Access-Control-Allow-Origin": "*" },
        });
      }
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
      return handleImage(filePath, env, request);
    }

    // GET /api/backdrop/:id - Proxy backdrop image
    if (path.startsWith("/api/backdrop/")) {
      const filePath = path.replace("/api/backdrop/", "");
      return handleImage(filePath, env, request);
    }

    // GET /api/tmdb-image/* - Proxy TMDb images
    if (path.startsWith("/api/tmdb-image/")) {
      const imagePath = path.replace("/api/tmdb-image/", "");
      return handleTmdbImage(imagePath, request);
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
    // Only reached for paths with no matching asset (client-side routes).
    const assetResponse = await env.ASSETS.fetch(request);
    const headers = new Headers(assetResponse.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      headers.set(name, value);
    }
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
};

/// Serve index.html with the first hero image preloaded so its request starts
/// during HTML parsing instead of after the JS bundle + catalog fetch.
async function handleDocument(request: Request, env: Env): Promise<Response> {
  const assetResponse = await env.ASSETS.fetch(request);
  if (!assetResponse.ok) return assetResponse;

  let preload = "";
  let bootstrap = "";
  try {
    const manifest = (await fetchManifestData(env)) as any;
    // Home.tsx builds featuredItems as [...shows, ...movies].
    const featured = manifest.shows?.[0] || manifest.movies?.[0];
    let src: string | null = null;
    if (featured?.backdrop) {
      src = `/api/backdrop/${encodeURI(featured.backdrop)}`;
    } else if (featured?.tmdbBackdropUrl) {
      src = `/api/tmdb-image/${featured.tmdbBackdropUrl.replace(/^\//, "")}`;
    }
    if (src) {
      preload = `<link rel="preload" as="image" href="${src}" fetchpriority="high">`;
    }

    // Ship the compact catalog inside the HTML too. The client uses it for
    // its first render, removing the /api/library round trip from the LCP
    // path entirely; later refreshes still call the endpoint.
    const library = {
      movies: (manifest.movies || []).map(compactMovie),
      shows: (manifest.shows || []).map(compactShow),
    };
    bootstrap = `<script id="__TENBIT_LIBRARY__" type="application/json">${JSON.stringify(library).replace(/</g, "\\u003c")}</script>`;
  } catch {
    // No manifest available — the app still renders its gradient fallback.
  }

  const headers = new Headers(assetResponse.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  // The injected link depends on live catalog data, so this HTML is not
  // cacheable at the edge. JS/CSS/fonts remain edge-cached immutable assets.
  headers.set("Cache-Control", "public, max-age=0, must-revalidate");

  if (!preload && !bootstrap) {
    return new Response(assetResponse.body, { status: assetResponse.status, headers });
  }
  const html = await assetResponse.text();
  return new Response(html.replace("</head>", `${preload}${bootstrap}</head>`), {
    status: assetResponse.status,
    headers,
  });
}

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
const speedtestBuckets = new Map<string, { count: number; windowStart: number }>();
const SPEEDTEST_RATE_LIMIT = 20; // /api/speedtest requests per min per IP
const SPEEDTEST_RATE_WINDOW_MS = 60_000;
const SPEEDTEST_MAX_BYTES = 10 * 1024 * 1024; // 10 MB payload ceiling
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
    // KV read failed, fall through to bucket
  }

  // NOTE: D1 full-manifest rebuild removed. Each call read ~19,841 rows across
  // 9 tables (audio_tracks: 3,814, subtitle_tracks: 14,653, etc.). With cold
  // isolates this easily caused 100K+ row reads/day. KV is always populated by
  // the CLI; HF bucket is the last-resort fallback.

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
  if (!manifest) return manifest;

  const sanitizeValue = (val: any): any => {
    if (typeof val === "string") {
      return stripTmdbHost(val);
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        val[i] = sanitizeValue(val[i]);
      }
      return val;
    }
    if (val && typeof val === "object") {
      for (const k of Object.keys(val)) {
        val[k] = sanitizeValue(val[k]);
      }
      return val;
    }
    return val;
  };

  return sanitizeValue(manifest);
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

/// Minimal card/hero shape. Undefined fields disappear from the JSON payload.
function compactMovie(m: any): Record<string, unknown> {
  const atmos = (m.audioTracks || []).find((t: any) =>
    /eac3|truehd|atmos/i.test(t.codec || "")
  );
  return {
    id: m.id,
    title: m.title,
    year: m.year,
    duration: m.duration,
    resolution: m.resolution,
    codec: m.codec,
    container: m.container,
    bitrate: m.bitrate,
    fileSize: m.fileSize,
    hdr: !!m.hdr,
    dolbyVision: !!m.dolbyVision,
    poster: m.poster,
    backdrop: m.backdrop,
    tmdbPosterUrl: m.tmdbPosterUrl,
    tmdbBackdropUrl: m.tmdbBackdropUrl,
    overview: m.overview,
    genres: m.genres,
    rating: m.rating,
    contentRating: m.contentRating,
    badges: m.badges || [],
    trailer: m.trailer,
    atmosChannels: atmos?.channels,
    versionCount: m.versions?.length || 1,
  };
}

function compactShow(s: any): Record<string, unknown> {
  const seasons = s.seasons || [];
  return {
    id: s.id,
    title: s.title,
    firstAirYear: s.firstAirYear,
    overview: s.overview,
    poster: s.poster,
    backdrop: s.backdrop,
    tmdbPosterUrl: s.tmdbPosterUrl,
    tmdbBackdropUrl: s.tmdbBackdropUrl,
    genres: s.genres,
    rating: s.rating,
    contentRating: s.contentRating,
    badges: s.badges || [],
    trailer: s.trailer,
    seasonCount: seasons.length,
    episodeCount: seasons.reduce(
      (sum: number, season: any) => sum + (season.episodes?.length || 0),
      0
    ),
  };
}

async function handleLibrary(env: Env): Promise<Response> {
  try {
    const manifest = (await fetchManifestData(env)) as any;
    const data = {
      movies: (manifest.movies || []).map(compactMovie),
      shows: (manifest.shows || []).map(compactShow),
    };
    return jsonResponse({ success: true, data });
  } catch (error) {
    return jsonResponse(
      { success: false, error: `Failed to fetch library: ${error}` },
      500
    );
  }
}

async function handleMovies(env: Env): Promise<Response> {
  try {
    const manifest = await fetchManifestData(env) as { movies: any[] };
    const [vidmoly, vidara, contentst, webstreams] = await Promise.all([
      fetchVidmolyData(env).catch(() => ({})),
      fetchVidaraData(env).catch(() => ({})),
      fetchContentstData(env).catch(() => ({})),
      fetchWebstreamsData(env).catch(() => ({})),
    ]);
    mergeVidmoly(manifest.movies, vidmoly);
    mergeVidara(manifest.movies, vidara);
    mergeContentst(manifest.movies, contentst);
    mergeWebstreams(manifest.movies, webstreams);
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
    const [vidmoly, vidara, contentst, webstreams] = await Promise.all([
      fetchVidmolyData(env).catch(() => ({})),
      fetchVidaraData(env).catch(() => ({})),
      fetchContentstData(env).catch(() => ({})),
      fetchWebstreamsData(env).catch(() => ({})),
    ]);
    mergeVidmoly([movie], vidmoly);
    mergeVidara([movie], vidara);
    mergeContentst([movie], contentst);
    mergeWebstreams([movie], webstreams);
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
    const [vidmoly, vidara, contentst, webstreams] = await Promise.all([
      fetchVidmolyData(env).catch(() => ({})),
      fetchVidaraData(env).catch(() => ({})),
      fetchContentstData(env).catch(() => ({})),
      fetchWebstreamsData(env).catch(() => ({})),
    ]);
    mergeVidmolyShows(shows, vidmoly);
    mergeVidaraShows(shows, vidara);
    mergeContentstShows(shows, contentst);
    mergeWebstreamsShows(shows, webstreams);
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
    const [vidmoly, vidara, contentst, webstreams] = await Promise.all([
      fetchVidmolyData(env).catch(() => ({})),
      fetchVidaraData(env).catch(() => ({})),
      fetchContentstData(env).catch(() => ({})),
      fetchWebstreamsData(env).catch(() => ({})),
    ]);
    mergeVidmolyShows([show], vidmoly);
    mergeVidaraShows([show], vidara);
    mergeContentstShows([show], contentst);
    mergeWebstreamsShows([show], webstreams);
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
    const [vidmoly, vidara, contentst, webstreams] = await Promise.all([
      fetchVidmolyData(env).catch(() => ({})),
      fetchVidaraData(env).catch(() => ({})),
      fetchContentstData(env).catch(() => ({})),
      fetchWebstreamsData(env).catch(() => ({})),
    ]);
    mergeVidmolyShows([show], vidmoly);
    mergeVidaraShows([show], vidara);
    mergeContentstShows([show], contentst);
    mergeWebstreamsShows([show], webstreams);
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
    .slice(0, 10)
    .map(compactShow);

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
      .slice(0, 25)
      .map(compactMovie);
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
              poster, tmdb_poster_url, tmdb_backdrop_url, content_rating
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
    contentRating: r.content_rating || undefined,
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

/**
 * Serve public images from Cloudflare's edge cache. Without this, every
 * poster/backdrop costs an HF round-trip through the Worker (the LCP element
 * is one of these). `caches.default` is shared across isolates and PoPs for
 * the zone, so the first visitor warms it for everyone after them.
 */
async function cachedPublicImage(
  request: Request | undefined,
  load: () => Promise<Response>,
  cacheControl: string
): Promise<Response> {
  const cache = request ? (globalThis as any).caches?.default : null;

  if (cache) {
    try {
      const hit = await cache.match(request);
      if (hit && hit.ok) {
        const headers = new Headers(hit.headers);
        headers.set("Referrer-Policy", "no-referrer");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response(hit.body, { status: hit.status, headers });
      }
    } catch {
      // Cache API unavailable — fall through to origin.
    }
  }

  const response = await load();
  if (!response.ok || response.status === 304) return response;

  const headers = new Headers(response.headers);
  headers.set("Cache-Control", cacheControl);
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  const result = new Response(response.body, {
    status: response.status,
    headers,
  });

  if (cache && result.status === 200) {
    // Non-blocking: a cache write failure must never delay the image response.
    cache.put(request, result.clone()).catch(() => {});
  }
  return result;
}

async function handleImage(rawPath: string, env: Env, request?: Request): Promise<Response> {
  try {
    // The URL pathname arrives percent-encoded — decode once to the real
    // filename. `bucketUrl` must NOT decode (see its comment), so the decode
    // happens here exactly once.
    const filePath = decodeURIComponent(rawPath);
    const bucket = env.HF_BUCKET || DEFAULT_BUCKET;
    const url = bucketUrl(bucket, filePath);

    return await cachedPublicImage(
      request,
      () => fetch(url, { headers: { Authorization: `Bearer ${env.HF_TOKEN}` } }),
      // Artwork paths are content-addressed in practice (renames get a new
      // path, and the admin app cache-busts with the manifest timestamp).
      "public, max-age=31536000, immutable"
    );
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

async function handleTmdbImage(imagePath: string, request?: Request): Promise<Response> {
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
    return await cachedPublicImage(
      request,
      () => fetch(tmdbUrl),
      // Poster rematches are rare; one day at the edge + browser keeps repeat
      // views instant without serving week-old artwork.
      "public, max-age=86400, stale-while-revalidate=604800"
    );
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

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: any;
  const timeoutPromise = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      resolve(fallback);
    }, timeoutMs);
  });
  return Promise.race([
    promise.then((res) => {
      clearTimeout(timer);
      return res;
    }).catch(() => fallback),
    timeoutPromise,
  ]);
}

function getEncodeEntry(map: Record<string, VidmolyEntry> | undefined, streamPath?: string): VidmolyEntry | undefined {
  if (!streamPath || !map) return undefined;
  if (map[streamPath]) return map[streamPath];
  if (streamPath.startsWith("movies/") && map[streamPath.slice(7)]) {
    return map[streamPath.slice(7)];
  }
  if (!streamPath.startsWith("movies/") && !streamPath.startsWith("shows/") && map[`movies/${streamPath}`]) {
    return map[`movies/${streamPath}`];
  }
  return undefined;
}

/** Fetch the legacy vidmoly encode map. KV first (zero D1 row reads), then the in-memory cache. */
async function fetchVidmolyData(env: Env): Promise<Record<string, VidmolyEntry>> {
  if (vidmolyCache && Date.now() - vidmolyCache.at < ENCODE_CACHE_TTL_MS) {
    return vidmolyCache.data;
  }

  try {
    const kvData = await withTimeout(env.MANIFEST.get("vidmoly"), 2500, null);
    if (kvData) {
      const parsed = JSON.parse(kvData) as VidmolyState;
      const raw = parsed.entries || {};
      vidmolyCache = { at: Date.now(), data: raw };
      return raw;
    }
  } catch (e) {
    // KV failed
  }

  // D1 vidmoly_links is no longer maintained (writes removed to stay under
  // the free-plan 100K daily row-write limit). Return empty if KV is down.
  return {};
}

/**
 * Attach a provider's PLAYABLE encodings to a movie (movie-level = best ready
 * entry, or a ready version) and to each version.
 *
 * Only entries whose `canplay` is true are attached — an encode that is still
 * processing would open an empty player.
 */
function mergeProvider(item: any, map: Record<string, VidmolyEntry>, key: 'vidmoly' | 'vidara' | 'contentst'): void {
  let bestReady: VidmolyEntry | null = null;

  for (const version of item.versions || []) {
    const entry = getEncodeEntry(map, version?.stream);
    if (!entry?.canplay) continue;
    version[key] = entry;
    if (!bestReady) bestReady = entry;
  }

  const primary = getEncodeEntry(map, item.stream);
  item[key] = primary?.canplay ? primary : bestReady;
}

/** Attach the legacy vidmoly encodes to every movie, version and episode. */
async function fetchWebstreamsData(env: Env): Promise<Record<string, any>> {
  if (webstreamsCache && Date.now() - webstreamsCache.at < ENCODE_CACHE_TTL_MS) {
    return webstreamsCache.data;
  }
  try {
    const kvData = await withTimeout(env.MANIFEST.get("webstreams"), 2500, null);
    if (kvData) {
      const parsed = JSON.parse(kvData);
      const raw = parsed.entries || {};
      webstreamsCache = { at: Date.now(), data: raw };
      return raw;
    }
  } catch (e) {
    // KV failed — the clean stream is optional; providers still play
  }
  return {};
}

function mergeWebstream(item: any, map: Record<string, any>): void {
  const readyFor = (stream: string) => {
    const entry = map[stream];
    return entry?.status === 'ready' && entry?.path ? entry : undefined;
  };
  let best: any = null;
  for (const version of item.versions || []) {
    const entry = readyFor(version?.stream);
    if (!entry) continue;
    version.webStream = entry;
    if (!best) best = entry;
  }
  item.webStream = readyFor(item.stream) || best || null;
}

function mergeWebstreams(movies: any[], webstreams: Record<string, any>): void {
  for (const movie of movies) mergeWebstream(movie, webstreams);
}

function mergeWebstreamsShows(shows: any[], webstreams: Record<string, any>): void {
  for (const show of shows) {
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) mergeWebstream(ep, webstreams);
    }
  }
}

function mergeVidmoly(movies: any[], vidmoly: Record<string, VidmolyEntry>): void {
  for (const movie of movies) mergeProvider(movie, vidmoly, 'vidmoly');
}

function mergeVidmolyShows(shows: any[], vidmoly: Record<string, VidmolyEntry>): void {
  for (const show of shows) {
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) mergeProvider(ep, vidmoly, 'vidmoly');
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
    const kvData = await withTimeout(env.MANIFEST.get("vidara"), 2500, null);
    if (kvData) {
      const parsed = JSON.parse(kvData);
      const raw = parsed.entries || {};
      vidaraCache = { at: Date.now(), data: raw };
      return raw;
    }
  } catch (e) {
    // KV failed
  }

  // D1 vidara_links is no longer maintained (writes removed to stay under
  // the free-plan 100K daily row-write limit). Return empty if KV is down.
  return {};
}

async function fetchContentstData(env: Env): Promise<Record<string, VidmolyEntry>> {
  // 0. In-memory cache
  if (contentstCache && Date.now() - contentstCache.at < ENCODE_CACHE_TTL_MS) {
    return contentstCache.data;
  }

  // 1. KV first (key 'contentst' — single edge key read, 0 D1 rows)
  try {
    const kvData = await withTimeout(env.MANIFEST.get("contentst"), 2500, null);
    if (kvData) {
      const parsed = JSON.parse(kvData);
      const raw = parsed.entries || {};
      contentstCache = { at: Date.now(), data: raw };
      return raw;
    }
  } catch (e) {
    // KV failed
  }

  // D1 contentst_links is no longer maintained (writes removed to stay under
  // the free-plan 100K daily row-write limit). Return empty if KV is down.
  return {};
}

/** Attach `vidara` info to every movie (movie-level = best ready entry)
 *  and to each version (entry keyed by that version's stream path). */
function mergeVidara(movies: any[], vidara: Record<string, VidmolyEntry>): void {
  for (const movie of movies) {
    const versions = movie.versions || [];
    let bestReady: VidmolyEntry | null = null;
    let anyVersionEntry: VidmolyEntry | null = null;

    for (const version of versions) {
      const entry = getEncodeEntry(vidara, version?.stream);
      if (entry) {
        version.vidara = entry;
        if (!anyVersionEntry) anyVersionEntry = entry;
      }
      if (entry && entry.canplay && !bestReady) bestReady = entry;
    }

    const primary = getEncodeEntry(vidara, movie.stream);
    let finalEntry: VidmolyEntry | null = null;
    if (primary && primary.canplay) {
      finalEntry = primary;
    } else if (bestReady) {
      finalEntry = bestReady;
    } else if (primary) {
      finalEntry = primary;
    } else if (anyVersionEntry) {
      finalEntry = anyVersionEntry;
    }

    movie.vidara = finalEntry;
  }
}

function mergeContentst(movies: any[], contentst: Record<string, VidmolyEntry>): void {
  for (const movie of movies) {
    const versions = movie.versions || [];
    let bestReady: VidmolyEntry | null = null;
    let anyVersionEntry: VidmolyEntry | null = null;

    for (const version of versions) {
      const entry = getEncodeEntry(contentst, version?.stream);
      if (entry) {
        version.contentst = entry;
        if (!anyVersionEntry) anyVersionEntry = entry;
      }
      if (entry && entry.canplay && !bestReady) bestReady = entry;
    }

    const primary = getEncodeEntry(contentst, movie.stream);
    let finalEntry: VidmolyEntry | null = null;
    if (primary && primary.canplay) {
      finalEntry = primary;
    } else if (bestReady) {
      finalEntry = bestReady;
    } else if (primary) {
      finalEntry = primary;
    } else if (anyVersionEntry) {
      finalEntry = anyVersionEntry;
    }

    movie.contentst = finalEntry;
  }
}

/** Attach `vidara` info to every show, season, and episode. */
function mergeVidaraShows(shows: any[], vidara: Record<string, VidmolyEntry>): void {
  for (const show of shows) {
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) {
        let bestReady: VidmolyEntry | null = null;
        let anyVersionEntry: VidmolyEntry | null = null;

        for (const version of ep.versions || []) {
          const entry = getEncodeEntry(vidara, version?.stream);
          if (entry) {
            version.vidara = entry;
            if (!anyVersionEntry) anyVersionEntry = entry;
          }
          if (entry && entry.canplay && !bestReady) bestReady = entry;
        }

        const primary = getEncodeEntry(vidara, ep.stream);
        let finalEntry: VidmolyEntry | null = null;
        if (primary && primary.canplay) {
          finalEntry = primary;
        } else if (bestReady) {
          finalEntry = bestReady;
        } else if (primary) {
          finalEntry = primary;
        } else if (anyVersionEntry) {
          finalEntry = anyVersionEntry;
        }

        ep.vidara = finalEntry;
      }
    }
  }
}

function mergeContentstShows(shows: any[], contentst: Record<string, VidmolyEntry>): void {
  for (const show of shows) {
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) {
        let bestReady: VidmolyEntry | null = null;
        let anyVersionEntry: VidmolyEntry | null = null;

        for (const version of ep.versions || []) {
          const entry = getEncodeEntry(contentst, version?.stream);
          if (entry) {
            version.contentst = entry;
            if (!anyVersionEntry) anyVersionEntry = entry;
          }
          if (entry && entry.canplay && !bestReady) bestReady = entry;
        }

        const primary = getEncodeEntry(contentst, ep.stream);
        let finalEntry: VidmolyEntry | null = null;
        if (primary && primary.canplay) {
          finalEntry = primary;
        } else if (bestReady) {
          finalEntry = bestReady;
        } else if (primary) {
          finalEntry = primary;
        } else if (anyVersionEntry) {
          finalEntry = anyVersionEntry;
        }

        ep.contentst = finalEntry;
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

async function handleContentst(env: Env): Promise<Response> {
  try {
    const contentst = await fetchContentstData(env);
    return jsonResponse({ success: true, data: contentst });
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
    if (!isNaN(parsed) && parsed > 0) {
      totalBytes = Math.min(parsed, SPEEDTEST_MAX_BYTES);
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
