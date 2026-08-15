// ============================================================
// Tenbit Cloudflare Worker
// Serves React SPA + proxies Hugging Face bucket content
// ============================================================

interface Env {
  ASSETS: any;
  MANIFEST: any;
  HF_TOKEN: string;
  HF_BUCKET: string;
  TMDB_API_KEY?: string;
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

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

    // GET /api/trailer/:slug - Resolve a trailer path from the live bucket
    // listing, so a freshly-uploaded trailer works instantly (no sync needed)
    if (path.startsWith("/api/trailer/")) {
      const slug = decodeURIComponent(path.replace("/api/trailer/", ""));
      return handleTrailerResolve(slug, env);
    }

    // GET /api/vidmoly - Return the vidmoly encode map (which movies have
    // ready in-browser encodes on vidmoly's CDN)
    if (path === "/api/vidmoly") {
      return handleVidmoly(env);
    }

    // GET /api/stream/:id or /api/dl/:id - Proxy media stream with Range support
    // Both accept a movie ID, a URL-safe title slug, or fall back to legacy
    // file-path mode. A `?version=<id>` picks a specific version.
    if (path.startsWith("/api/stream/") || path.startsWith("/api/dl/")) {
      const prefix = path.startsWith("/api/stream/") ? "/api/stream/" : "/api/dl/";
      const rawSlug = path.replace(prefix, "");
      const slug = decodeURIComponent(rawSlug);
      const versionId = url.searchParams.get("version");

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

    // --- Fallback: Serve static assets (React SPA) ---
    return env.ASSETS.fetch(request);
  },
};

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
  return `${HF_API_BASE}/buckets/${bucket}/resolve/${encodedPath}?download=true`;
}

/** Fetch manifest from KV first, fall back to HF bucket */
async function fetchManifestData(env: Env): Promise<unknown> {
  // Try KV first
  try {
    const kvData = await env.MANIFEST.get(MANIFEST_KV_KEY);
    if (kvData) {
      return JSON.parse(kvData);
    }
  } catch (e) {
    // KV failed silently — fall through to bucket
  }

  // Fallback: fetch from HF bucket
  const bucket = env.HF_BUCKET || DEFAULT_BUCKET;
  const url = bucketUrl(bucket, "manifest.json");
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${env.HF_TOKEN}` },
  });
  if (!response.ok) {
    throw new Error(`Manifest not found in bucket: ${response.status}`);
  }
  return response.json();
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
    const vidmoly = await fetchVidmolyData(env);
    mergeVidmoly(manifest.movies, vidmoly);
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
    const vidmoly = await fetchVidmolyData(env);
    mergeVidmoly([movie], vidmoly);
    return jsonResponse({ success: true, data: { movie } });
  } catch (error) {
    return jsonResponse(
      { success: false, error: `Failed to fetch movie: ${error}` },
      500
    );
  }
}

// In-memory cache for resolved HF CDN URLs (valid for 15 minutes)
const cdnUrlCache = new Map<string, { url: string; expiresAt: number }>();
const CDN_URL_CACHE_TTL_MS = 15 * 60 * 1000;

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
  const now = Date.now();
  const cached = cdnUrlCache.get(resolveUrl);
  if (cached && cached.expiresAt > now) {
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

        const response = await fetch(cdnUrl, fetchOpts(cdnHeaders));
        if (response.ok || response.status === 206 || response.status === 304) {
          return buildStreamResponse(response, filePath, isHead);
        }
      }
    }
  } catch (err) {
    // Fall back to direct proxy if HEAD fails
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

  return new Response(
    JSON.stringify({ error: "Stream unavailable" }),
    {
      status: 502,
      headers: { "Content-Type": "application/json" },
    }
  );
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

async function handleTmdbImage(imagePath: string): Promise<Response> {
  const tmdbUrl = `https://image.tmdb.org/t/p/original/${imagePath}`;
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
    },
  });
}

/** Fetch the vidmoly encode map from KV (published by the CLI after every
 *  upload/link/refresh). Falls back to an empty map. */
async function fetchVidmolyData(env: Env): Promise<Record<string, VidmolyEntry>> {
  try {
    const kvData = await env.MANIFEST.get("vidmoly");
    if (kvData) {
      const parsed = JSON.parse(kvData) as VidmolyState;
      return parsed.entries || {};
    }
  } catch (e) {
    // KV failed silently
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
      if (entry) version.vidmoly = entry;
      if (entry && entry.canplay && !best) best = entry;
    }
    // Movie-level: prefer the primary stream's entry, else the best ready one
    const primary = movie.stream ? vidmoly[movie.stream] : undefined;
    movie.vidmoly = primary || best || null;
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
      };
      const movie = (manifest.movies || []).find(
        (m) => m.title && slugify(m.title) === target
      );
      manifestTrailer = movie?.trailer || null;
    } catch {
      // manifest read failed — fall through to bucket slug match
    }
    if (manifestTrailer) {
      const normalized = manifestTrailer.replace(/^\//, "");
      return jsonResponse({ found: true, url: `/api/dl/${normalized}`, path: normalized });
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
      return jsonResponse({ found: true, url: `/api/dl/${match}`, path: match });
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
