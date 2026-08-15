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
}

// Workers runtime API (not in lib.dom): an identity TransformStream that
// permits exactly `bytes` to be written, letting the runtime set a real
// Content-Length header on a streamed response.
declare class FixedLengthStream {
  constructor(bytes: number);
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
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
const MANIFEST_CACHE_TTL_MS = 5_000;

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

    // GET /api/search?q= — full-text search over the catalog (D1 FTS5)
    if (path === "/api/search") {
      const q = url.searchParams.get("q") || "";
      return handleSearch(q, env);
    }

    // GET /api/favorites — list favorite movie ids
    if (path === "/api/favorites") {
      return handleFavorites(env);
    }

    // PUT/DELETE /api/favorites/:id — add/remove a favorite
    if (path.startsWith("/api/favorites/")) {
      const movieId = decodeURIComponent(path.replace("/api/favorites/", ""));
      if (request.method === "PUT") return handleFavoriteToggle(movieId, true, env);
      if (request.method === "DELETE") return handleFavoriteToggle(movieId, false, env);
    }

    // GET /api/progress — watch progress for all movies
    if (path === "/api/progress") {
      return handleProgress(env);
    }

    // PUT/DELETE /api/progress/:id — save/clear watch progress
    if (path.startsWith("/api/progress/")) {
      const movieId = decodeURIComponent(path.replace("/api/progress/", ""));
      if (request.method === "PUT") return handleProgressUpsert(movieId, request, env);
      if (request.method === "DELETE") return handleProgressDelete(movieId, env);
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

      // A real filename (extension present) needs NO manifest lookup — skip
      // the expensive D1 rebuild entirely. This is the path vidmoly's remote
      // downloader uses (the real filename in the URL), and it keeps stream
      // requests off the 10ms CPU budget that caused intermittent 1102s.
      if (/\.[a-z0-9]{2,5}$/i.test(rawSlug) || rawSlug.includes("/")) {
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

/**
 * Fetch the manifest. Source order:
 * 1. D1 (source of truth) — strongly consistent, so admin edits appear
 *    instantly (no KV propagation lag). Assembled from relational rows.
 * 2. KV (cache written by the CLI alongside D1) — covers D1 failures and
 *    the transition period before D1 is populated.
 * 3. HF bucket manifest.json — last-resort fallback.
 */
async function fetchManifestData(env: Env): Promise<unknown> {
  // 0. In-memory cache (fresh within 5s) — avoids the D1 rebuild CPU cost on
  //    every stream request (which caused intermittent 1102 CPU-limit 503s).
  if (manifestCache && Date.now() - manifestCache.at < MANIFEST_CACHE_TTL_MS) {
    return manifestCache.data;
  }

  // 1. D1 first
  if (env.DB) {
    try {
      const fromD1 = await fetchManifestFromD1(env.DB);
      if (fromD1) {
        manifestCache = { at: Date.now(), data: fromD1 };
        return fromD1;
      }
    } catch (e) {
      // D1 failed — fall through to KV
    }
  }

  // 2. KV cache
  try {
    const kvData = await env.MANIFEST.get(MANIFEST_KV_KEY);
    if (kvData) {
      const parsed = JSON.parse(kvData);
      manifestCache = { at: Date.now(), data: parsed };
      return parsed;
    }
  } catch (e) {
    // KV failed silently — fall through to bucket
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
  const parsed = await response.json();
  manifestCache = { at: Date.now(), data: parsed };
  return parsed;
}

/**
 * Reassemble the manifest JSON shape (same as the CLI's manifest.json) from
 * the D1 relational rows. Returns null when D1 isn't populated yet, so the
 * caller falls back to KV/bucket.
 */
async function fetchManifestFromD1(db: any): Promise<any> {
  const [metaRes, movieRes, versionRes, audioRes, subRes] = await db.batch([
    db.prepare("SELECT key, value FROM meta"),
    db.prepare("SELECT * FROM movies ORDER BY sort_order"),
    db.prepare("SELECT * FROM versions ORDER BY movie_id, sort_order"),
    db.prepare(
      "SELECT owner_type, owner_id, idx, codec, language, channels, bitrate, is_default FROM audio_tracks"
    ),
    db.prepare(
      "SELECT owner_type, owner_id, idx, language, codec, is_default, forced, vtt_url FROM subtitle_tracks"
    ),
  ]);

  const meta = new Map<string, string>();
  for (const r of metaRes.results || []) meta.set(r.key, r.value);
  if (!meta.has("generated_at")) return null; // not published to D1 yet

  const versionRows = versionRes.results || [];
  const audioRows = audioRes.results || [];
  const subRows = subRes.results || [];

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

  const movies = (movieRes.results || []).map((r: any) => {
    const versions = versionRows
      .filter((v: any) => v.movie_id === r.id)
      .map((v: any) => ({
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
        audioTracks: audioRows
          .filter((a: any) => a.owner_type === "version" && a.owner_id === v.id)
          .map(toAudio),
        subtitleTracks: subRows
          .filter((s: any) => s.owner_type === "version" && s.owner_id === v.id)
          .map(toSub),
        badges: JSON.parse(v.badges || "[]"),
      }));
    return {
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
      audioTracks: audioRows
        .filter((a: any) => a.owner_type === "movie" && a.owner_id === r.id)
        .map(toAudio),
      subtitleTracks: subRows
        .filter((s: any) => s.owner_type === "movie" && s.owner_id === r.id)
        .map(toSub),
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
      badges: JSON.parse(r.badges || "[]"),
      versions,
    };
  });

  return {
    version: Number(meta.get("manifest_version") || 1),
    generated_at: meta.get("generated_at") || "",
    total_movies: Number(meta.get("total_movies") || movies.length),
    total_size: Number(meta.get("total_size") || 0),
    movies,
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
    return jsonResponse({ success: true, data: { movies: [], total: 0 } });
  }
  if (env.DB) {
    try {
      const res = await env.DB.prepare(
        "SELECT id FROM movies_fts WHERE movies_fts MATCH ? ORDER BY rank LIMIT 25"
      )
        .bind(buildFtsQuery(trimmed))
        .all();
      const ids = (res.results || []).map((r: any) => r.id);
      if (ids.length) {
        const movies = await fetchSearchMoviesByIds(env.DB, ids);
        return jsonResponse({ success: true, data: { movies, total: movies.length } });
      }
      return jsonResponse({ success: true, data: { movies: [], total: 0 } });
    } catch (e) {
      // D1 search failed — fall through to in-memory filter
    }
  }
  const manifest = (await fetchManifestData(env)) as { movies: any[] };
  const ql = trimmed.toLowerCase();
  const movies = (manifest.movies || [])
    .filter(
      (m: any) =>
        m.title?.toLowerCase().includes(ql) ||
        String(m.year).includes(trimmed) ||
        (m.genres || []).some((g: string) => g.toLowerCase().includes(ql))
    )
    .slice(0, 25);
  return jsonResponse({ success: true, data: { movies, total: movies.length } });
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
    poster: r.poster,
    tmdbPosterUrl: r.tmdb_poster_url,
    tmdbBackdropUrl: r.tmdb_backdrop_url,
  }));
}

/// GET /api/favorites — list favorite movie ids (newest first).
async function handleFavorites(env: Env): Promise<Response> {
  if (!env.DB) {
    return jsonResponse({ success: true, data: { ids: [] } });
  }
  try {
    const res = await env.DB
      .prepare("SELECT movie_id FROM favorites ORDER BY added_at DESC")
      .all();
    const ids = (res.results || []).map((r: any) => r.movie_id);
    return jsonResponse({ success: true, data: { ids } });
  } catch (e) {
    return jsonResponse({ success: false, error: String(e) }, 500);
  }
}

/// PUT/DELETE /api/favorites/:id — add or remove a favorite.
async function handleFavoriteToggle(movieId: string, add: boolean, env: Env): Promise<Response> {
  if (!env.DB) return jsonResponse({ success: false, error: "D1 not configured" }, 500);
  try {
    if (add) {
      await env.DB
        .prepare(
          "INSERT INTO favorites (movie_id, added_at) VALUES (?, ?) \
           ON CONFLICT(movie_id) DO UPDATE SET added_at = excluded.added_at"
        )
        .bind(movieId, new Date().toISOString())
        .run();
    } else {
      await env.DB.prepare("DELETE FROM favorites WHERE movie_id = ?").bind(movieId).run();
    }
    return jsonResponse({ success: true });
  } catch (e) {
    return jsonResponse({ success: false, error: String(e) }, 500);
  }
}

/// GET /api/progress — watch progress for all movies (most recent first).
async function handleProgress(env: Env): Promise<Response> {
  if (!env.DB) {
    return jsonResponse({ success: true, data: { entries: [] } });
  }
  try {
    const res = await env.DB
      .prepare(
        "SELECT movie_id, version_id, position, duration, updated_at \
         FROM watch_progress ORDER BY updated_at DESC"
      )
      .all();
    const entries = (res.results || []).map((r: any) => ({
      movieId: r.movie_id,
      versionId: r.version_id,
      position: r.position,
      duration: r.duration,
      updatedAt: r.updated_at,
    }));
    return jsonResponse({ success: true, data: { entries } });
  } catch (e) {
    return jsonResponse({ success: false, error: String(e) }, 500);
  }
}

/// PUT /api/progress/:id — upsert watch progress for a movie.
async function handleProgressUpsert(
  movieId: string,
  request: Request,
  env: Env
): Promise<Response> {
  if (!env.DB) return jsonResponse({ success: false, error: "D1 not configured" }, 500);
  try {
    const body: any = await request.json();
    const versionId = String(body?.versionId || "");
    const position = Number(body?.position) || 0;
    const duration = Number(body?.duration) || 0;
    await env.DB
      .prepare(
        "INSERT INTO watch_progress (movie_id, version_id, position, duration, updated_at) \
         VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT(movie_id) DO UPDATE SET version_id = excluded.version_id, \
           position = excluded.position, duration = excluded.duration, \
           updated_at = excluded.updated_at"
      )
      .bind(movieId, versionId, position, duration, new Date().toISOString())
      .run();
    return jsonResponse({ success: true });
  } catch (e) {
    return jsonResponse({ success: false, error: String(e) }, 500);
  }
}

/// DELETE /api/progress/:id — clear watch progress for a movie.
async function handleProgressDelete(movieId: string, env: Env): Promise<Response> {
  if (!env.DB) return jsonResponse({ success: false, error: "D1 not configured" }, 500);
  try {
    await env.DB.prepare("DELETE FROM watch_progress WHERE movie_id = ?").bind(movieId).run();
    return jsonResponse({ success: true });
  } catch (e) {
    return jsonResponse({ success: false, error: String(e) }, 500);
  }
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

/// Parse a `Range` header into `{ start, end }` (inclusive), or null when the
/// header is absent/unparsable. Handles `bytes=0-`, `bytes=N-`, `bytes=A-B`.
/// (Suffix ranges `bytes=-N` are not handled — callers fall back to 200.)
function parseRange(
  rangeHeader: string | null,
  total: number
): { start: number; end: number } | null {
  if (!rangeHeader) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!m) return null;
  const startStr = m[1] ?? "";
  const endStr = m[2] ?? "";
  if (startStr === "" && endStr === "") return null;
  if (startStr === "") return null; // suffix range — not supported, serve 200
  const start = parseInt(startStr, 10);
  if (Number.isNaN(start) || start < 0) return null;
  const end =
    endStr === "" ? total - 1 : Math.min(parseInt(endStr, 10), total - 1);
  if (Number.isNaN(end) || end < start) return null;
  return { start, end };
}

/// Stream a file in chunks, re-resolving a FRESH HF CDN URL before every
/// chunk. Handles both plain GETs and `Range` requests (vidmoly's remote
/// uploader sends `Range: bytes=0-`, same as aria2/wget -c).
///
/// Why: HF CDN URLs are signed and expire 60 minutes after issuance. A single
/// long-lived fetch dies mid-transfer for files that take longer than that to
/// download (a 10.6GB file at ~3MB/s takes ~61 min → cut at ~99% → truncated
/// MKV → vidmoly rejects it with "FS: Not video file"). Re-resolving per
/// chunk (each chunk downloads in well under a minute) makes the total
/// transfer duration irrelevant.
async function streamFullFileChunked(
  resolveUrl: string,
  filePath: string,
  env: Env,
  rangeHeader: string | null = null
): Promise<Response> {
  const CHUNK_BYTES = 256 * 1024 * 1024; // 256 MB per upstream fetch

  // Total size via HEAD on the CDN URL.
  let cdnUrl = await resolveCdnUrl(resolveUrl, env);
  if (!cdnUrl) return streamUnavailable();
  let total = 0;
  try {
    const head = await fetch(cdnUrl, { method: "HEAD" });
    const cl = head.headers.get("Content-Length");
    if (cl) total = parseInt(cl, 10);
  } catch {
    // fall through — learn total from the first chunk's Content-Range below
  }
  if (total <= 0) return streamUnavailable();

  const range = parseRange(rangeHeader, total);
  const start = range?.start ?? 0;
  const end = range?.end ?? total - 1;
  const len = end - start + 1;
  const isPartial = range !== null && !(start === 0 && end === total - 1);

  // FixedLengthStream: the runtime sets Content-Length automatically from the
  // byte count (a plain ReadableStream body would be chunked, and vidmoly's
  // downloader needs a real Content-Length to know the total size).
  const encoder = new FixedLengthStream(len);
  const writer = encoder.writable.getWriter();

  void (async () => {
    let offset = start;
    try {
      while (offset <= end) {
        // Force a fresh URL every chunk: each has a full 60-min lifetime, so
        // a slow transfer can never outlive it.
        cdnUrl = (await resolveCdnUrl(resolveUrl, env, true)) || cdnUrl;
        const chunkEnd = Math.min(offset + CHUNK_BYTES - 1, end);
        const resp = await fetch(cdnUrl, {
          headers: { Range: `bytes=${offset}-${chunkEnd}` },
        });
        if (!resp.ok && resp.status !== 206) {
          throw new Error(`chunk fetch failed: ${resp.status}`);
        }
        const reader = resp.body?.getReader();
        if (!reader) throw new Error("chunk has no body");
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          await writer.write(value);
        }
        offset = chunkEnd + 1;
      }
      await writer.close();
    } catch (err) {
      try {
        await writer.abort(err);
      } catch {
        // writer already closed — ignore
      }
    }
  })();

  const headers: Record<string, string> = {
    "Content-Type": getContentType(filePath),
    "Content-Length": String(len),
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable",
  };
  if (isPartial) {
    headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
  }
  return new Response(encoder.readable, {
    status: isPartial ? 206 : 200,
    headers,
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

  // A whole-file pull — plain GET, or a `Range: bytes=0-`/`bytes=N-` request
  // (vidmoly's remote uploader sends `Range: bytes=0-`, same as aria2/wget
  // -c). Stream it in chunks with fresh CDN URLs so the 60-min signed-URL
  // expiry can never truncate the transfer. Revalidation requests (If-Range,
  // If-None-Match, …) and HEADs keep the cheap single-URL path below.
  if (!isHead && !ifRange && !ifNoneMatch && !ifModifiedSince) {
    return streamFullFileChunked(resolveUrl, filePath, env, range);
  }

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

/** Fetch the vidmoly encode map (published by the CLI after every
 *  upload/link/refresh). D1 first (strongly consistent), then KV, then an
 *  empty map. */
async function fetchVidmolyData(env: Env): Promise<Record<string, VidmolyEntry>> {
  // 1. D1
  if (env.DB) {
    try {
      const res = await env.DB.prepare(
        "SELECT stream_path, file_code, embed_url, status, canplay FROM vidmoly_links"
      ).all();
      const entries: Record<string, VidmolyEntry> = {};
      for (const r of res.results || []) {
        entries[r.stream_path] = {
          file_code: r.file_code,
          embed_url: r.embed_url,
          status: r.status,
          canplay: !!r.canplay,
        };
      }
      return entries;
    } catch (e) {
      // D1 failed — fall through to KV
    }
  }

  // 2. KV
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
