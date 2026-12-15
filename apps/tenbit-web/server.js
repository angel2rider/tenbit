/**
 * Tenbit Web Standalone Server
 * Serves React SPA (dist/) and Tenbit APIs directly on Node 20+.
 * Zero runtime dependencies (uses native node:http, node:fs, node:crypto, node:path).
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// --- Configuration & Environment ---
const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/opt/tenbit') ? '/opt/tenbit' : path.resolve(__dirname, '../../data'));
const DIST_DIR = process.env.DIST_DIR || path.join(__dirname, 'dist');

// Load environment variables from .env if present
function loadEnvFile(envPath) {
  if (fs.existsSync(envPath)) {
    try {
      const content = fs.readFileSync(envPath, 'utf8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx !== -1) {
          const key = trimmed.slice(0, eqIdx).trim();
          let val = trimmed.slice(eqIdx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (!process.env[key]) {
            process.env[key] = val;
          }
        }
      }
    } catch (e) {
      console.warn(`[WARN] Could not parse .env at ${envPath}:`, e.message);
    }
  }
}

loadEnvFile(path.join(DATA_DIR, '.env'));
loadEnvFile(path.join(__dirname, '.env'));

const HF_TOKEN = process.env.HF_TOKEN || '';
const HF_BUCKET = process.env.HF_BUCKET || 'sacreblue/tenbit-bkp';
const STREAM_SIGNING_SECRET = process.env.STREAM_SIGNING_SECRET || '';
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const HF_API_BASE = 'https://huggingface.co';

console.log(`[INIT] Starting Tenbit Web Server`);
console.log(`[INIT] DATA_DIR: ${DATA_DIR}`);
console.log(`[INIT] DIST_DIR: ${DIST_DIR}`);
console.log(`[INIT] HF_BUCKET: ${HF_BUCKET}`);
console.log(`[INIT] STREAM_SIGNING: ${STREAM_SIGNING_SECRET ? 'ENABLED' : 'DISABLED'}`);

// --- Content Types ---
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
};

// --- In-Memory Catalog Cache ---
let catalogCache = null;
let lastCatalogLoad = 0;
const CATALOG_RELOAD_INTERVAL = 30_000; // 30s check

function stripTmdbHost(value) {
  if (typeof value === 'string' && value.startsWith('https://image.tmdb.org/')) {
    return value.slice('https://image.tmdb.org'.length);
  }
  return value;
}

function sanitizeManifest(manifest) {
  if (!manifest) return manifest;
  const sanitizeValue = (val) => {
    if (typeof val === 'string') return stripTmdbHost(val);
    if (Array.isArray(val)) return val.map(sanitizeValue);
    if (val && typeof val === 'object') {
      const res = {};
      for (const k of Object.keys(val)) {
        res[k] = sanitizeValue(val[k]);
      }
      return res;
    }
    return val;
  };
  return sanitizeValue(manifest);
}


function getEncodeEntry(map, streamPath) {
  if (!streamPath || !map) return undefined;
  if (map[streamPath]) return map[streamPath];
  if (streamPath.startsWith('movies/') && map[streamPath.slice(7)]) {
    return map[streamPath.slice(7)];
  }
  if (!streamPath.startsWith('movies/') && !streamPath.startsWith('shows/') && map[`movies/${streamPath}`]) {
    return map[`movies/${streamPath}`];
  }
  return undefined;
}

/**
 * Attach a provider's PLAYABLE encodings to a movie (or an episode).
 *
 * Only entries whose `canplay` is true are attached — an encode that is still
 * processing would open an empty player. The full provider map stays at
 * /api/vidmoly and /api/vidara for the admin panel.
 *
 * `key` is the field the frontend reads: 'vidmoly' (legacy) or 'vidara'.
 */
function mergeProvider(item, map, key) {
  let bestReady = null;

  for (const version of item.versions || []) {
    const entry = getEncodeEntry(map, version?.stream);
    if (!entry?.canplay) continue;
    version[key] = entry;
    if (!bestReady) bestReady = entry;
  }

  const primary = getEncodeEntry(map, item.stream);
  item[key] = primary?.canplay ? primary : bestReady;
}

function mergeVidmoly(movies, vidmoly) {
  for (const movie of movies) mergeProvider(movie, vidmoly, 'vidmoly');
}

function mergeVidara(movies, vidara) {
  for (const movie of movies) mergeProvider(movie, vidara, 'vidara');
}

function mergeContentst(movies, contentst) {
  for (const movie of movies) mergeProvider(movie, contentst, 'contentst');
}

/**
 * Attach the clean HF web stream (`web/<stream>.mp4`) to a movie or episode.
 *
 * `webStreams` is `webstreams.json`: stream path -> { path, status, ... }. The
 * player maps `web/<stream>.mp4` and the site signs `/api/dl/<path>`; a failed
 * or missing conversion simply leaves the movie on the provider servers.
 */
function mergeWebStreamProvider(item, map) {
  const readyFor = (stream) => {
    const entry = getEncodeEntry(map, stream);
    return entry?.status === 'ready' && entry?.path ? entry : undefined;
  };
  let best = null;
  for (const version of item.versions || []) {
    const entry = readyFor(version?.stream);
    if (!entry) continue;
    version.webStream = entry;
    if (!best) best = entry;
  }
  item.webStream = readyFor(item.stream) || best || null;
}

function mergeWebStreams(movies, webstreams) {
  for (const movie of movies) mergeWebStreamProvider(movie, webstreams);
}

function mergeWebStreamShows(shows, webstreams) {
  for (const show of shows) {
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) mergeWebStreamProvider(ep, webstreams);
    }
  }
}

function mergeVidmolyShows(shows, vidmoly) {
  for (const show of shows) {
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) mergeProvider(ep, vidmoly, 'vidmoly');
    }
  }
}

function mergeVidaraShows(shows, vidara) {
  for (const show of shows) {
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) mergeProvider(ep, vidara, 'vidara');
    }
  }
}

function mergeContentstShows(shows, contentst) {
  for (const show of shows) {
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) mergeProvider(ep, contentst, 'contentst');
    }
  }
}

function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function loadCatalog(force = false) {
  const now = Date.now();
  if (catalogCache && !force && (now - lastCatalogLoad < CATALOG_RELOAD_INTERVAL)) {
    return catalogCache;
  }

  try {
    const manifestPath = path.join(DATA_DIR, 'manifest.json');
    const vidmolyPath = path.join(DATA_DIR, 'vidmoly.json');
    const vidaraPath = path.join(DATA_DIR, 'vidara.json');
    const contentstPath = path.join(DATA_DIR, 'contentst.json');

    if (!fs.existsSync(manifestPath)) {
      console.warn(`[WARN] manifest.json not found at ${manifestPath}`);
      return catalogCache || { manifest: { movies: [], shows: [] }, vidmoly: {}, vidara: {}, contentst: {}, movies: [], shows: [] };
    }

    const rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const sanitizedManifest = sanitizeManifest(rawManifest);

    let vidmolyEntries = {};
    if (fs.existsSync(vidmolyPath)) {
      try {
        const m = JSON.parse(fs.readFileSync(vidmolyPath, 'utf8'));
        vidmolyEntries = m.entries || m;
      } catch (e) {
        console.warn(`[WARN] Failed to load vidmoly.json:`, e.message);
      }
    }

    let vidaraEntries = {};
    if (fs.existsSync(vidaraPath)) {
      try {
        const v = JSON.parse(fs.readFileSync(vidaraPath, 'utf8'));
        vidaraEntries = v.entries || v;
      } catch (e) {
        console.warn(`[WARN] Failed to load vidara.json:`, e.message);
      }
    }

    let contentstEntries = {};
    if (fs.existsSync(contentstPath)) {
      try {
        const c = JSON.parse(fs.readFileSync(contentstPath, 'utf8'));
        contentstEntries = c.entries || c;
      } catch (e) {
        console.warn(`[WARN] Failed to load contentst.json:`, e.message);
      }
    }

    let webstreamEntries = {};
    const webstreamsPath = path.join(DATA_DIR, 'webstreams.json');
    if (fs.existsSync(webstreamsPath)) {
      try {
        const w = JSON.parse(fs.readFileSync(webstreamsPath, 'utf8'));
        webstreamEntries = w.entries || w;
      } catch (e) {
        console.warn(`[WARN] Failed to load webstreams.json:`, e.message);
      }
    }

    // Deep clone movies and shows for merging
    const mergedMovies = JSON.parse(JSON.stringify(sanitizedManifest.movies || []));
    const mergedShows = JSON.parse(JSON.stringify(sanitizedManifest.shows || []));

    mergeVidmoly(mergedMovies, vidmolyEntries);
    mergeVidara(mergedMovies, vidaraEntries);
    mergeContentst(mergedMovies, contentstEntries);
    mergeWebStreams(mergedMovies, webstreamEntries);

    mergeVidmolyShows(mergedShows, vidmolyEntries);
    mergeVidaraShows(mergedShows, vidaraEntries);
    mergeContentstShows(mergedShows, contentstEntries);
    mergeWebStreamShows(mergedShows, webstreamEntries);

    catalogCache = {
      manifest: sanitizedManifest,
      vidmoly: vidmolyEntries,
      vidara: vidaraEntries,
      contentst: contentstEntries,
      webstreams: webstreamEntries,
      movies: mergedMovies,
      shows: mergedShows,
    };
    lastCatalogLoad = now;
    console.log(`[CATALOG] Loaded ${mergedMovies.length} movies, ${mergedShows.length} shows, ${Object.keys(vidmolyEntries).length} Vidmoly, ${Object.keys(vidaraEntries).length} Vidara, ${Object.keys(contentstEntries).length} content.st, ${Object.keys(webstreamEntries).length} web stream(s)`);
    return catalogCache;
  } catch (err) {
    console.error(`[ERROR] Failed to load catalog:`, err);
    return catalogCache || { manifest: { movies: [], shows: [] }, vidmoly: {}, vidara: {}, contentst: {}, movies: [], shows: [] };
  }
}

// Preload catalog at startup
loadCatalog(true);

// --- HMAC Signatures for Stream URLs ---
const STREAM_SIG_TTL_SECS = 24 * 3600;

function hmacHex(secret, msg) {
  return crypto.createHmac('sha256', secret).update(msg).digest('hex');
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function signStreamUrl(filePath, ttlSecs = STREAM_SIG_TTL_SECS) {
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  if (!STREAM_SIGNING_SECRET) return `/api/dl/${encodedPath}`;
  const expires = Math.floor(Date.now() / 1000) + ttlSecs;
  const sig = hmacHex(STREAM_SIGNING_SECRET, `${filePath}:${expires}`);
  return `/api/dl/${encodedPath}?expires=${expires}&sig=${sig}`;
}

function verifySignature(filePath, expires, sig) {
  if (!STREAM_SIGNING_SECRET) return true;
  if (!expires || !sig) return false;
  const ts = Number(expires);
  if (!Number.isFinite(ts) || ts <= 0 || Date.now() > ts * 1000) return false;
  const expected = hmacHex(STREAM_SIGNING_SECRET, `${filePath}:${expires}`);
  return timingSafeEqualHex(sig.toLowerCase(), expected);
}

// --- CDN URL Resolution Cache ---
const cdnUrlCache = new Map();
const CDN_URL_CACHE_TTL_MS = 15 * 60 * 1000;

function bucketUrl(filePath) {
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  return `${HF_API_BASE}/buckets/${HF_BUCKET}/resolve/${encodedPath}`;
}

async function resolveCdnUrl(filePath) {
  const cacheKey = filePath;
  const cached = cdnUrlCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.url;
  }

  const resolveUrl = bucketUrl(filePath);
  try {
    const res = await fetch(resolveUrl, {
      method: 'HEAD',
      headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {},
      redirect: 'manual',
    });
    if (res.status === 301 || res.status === 302) {
      const location = res.headers.get('location');
      if (location) {
        cdnUrlCache.set(cacheKey, {
          url: location,
          expiresAt: Date.now() + CDN_URL_CACHE_TTL_MS,
        });
        return location;
      }
    }
  } catch (e) {
    console.warn(`[WARN] Failed to resolve CDN URL for ${filePath}:`, e.message);
  }
  return null;
}

// --- Rate Limiting (In-Memory IP Bucket) ---
const rateBuckets = new Map();
// Separate bucket for URL minting (Pages parity: 30/min/IP) — sharing the
// general API bucket would let normal browsing exhaust the mint budget.
const mintBuckets = new Map();
function isRateLimited(ip, limit = 120, windowMs = 60_000, buckets = rateBuckets) {
  const now = Date.now();
  const bucket = buckets.get(ip);
  if (!bucket || now - bucket.windowStart > windowMs) {
    buckets.set(ip, { count: 1, windowStart: now });
    return false;
  }
  bucket.count++;
  if (bucket.count > limit) return true;
  if (buckets.size > 5000) {
    for (const [k, b] of buckets.entries()) {
      if (now - b.windowStart > windowMs) buckets.delete(k);
    }
  }
  return false;
}

function vttToSrt(vtt) {
  const body = String(vtt).replace(/^WEBVTT[^\n\r]*(\r?\n)+/, '');
  return body.replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})/g, '$1,$2').trim() + '\n';
}

// --- Trailer Resolution Cache ---
let trailerListCache = null;
const TRAILER_CACHE_TTL_MS = 10_000;

async function listTrailerFiles() {
  const now = Date.now();
  if (trailerListCache && now - trailerListCache.at < TRAILER_CACHE_TTL_MS) {
    return trailerListCache.paths;
  }
  try {
    const url = `${HF_API_BASE}/api/buckets/${HF_BUCKET}/tree/trailers?recursive=true`;
    const res = await fetch(url, {
      headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {},
    });
    if (res.ok) {
      const entries = await res.json();
      const paths = entries
        .filter((e) => e.type === 'file' && !!e.path && /\.(mp4|mkv|mov|webm|m4v)$/i.test(e.path))
        .map((e) => e.path);
      trailerListCache = { at: now, paths };
      return paths;
    }
  } catch (e) {
    console.warn(`[WARN] listTrailerFiles error:`, e.message);
  }
  return trailerListCache ? trailerListCache.paths : [];
}

// --- Security Headers ---
const SECURITY_HEADERS = {
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "media-src 'self' blob: https: https://*.hf.co",
    "frame-src 'self' https://vidara.to https://*.vidara.to https://content.st https://*.content.st https://vidmoly.me https://*.vidmoly.me https://vidmoly.biz https://*.vidmoly.biz blob:",
    "connect-src 'self' https:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
};

function sendJson(res, data, status = 200, extraHeaders = {}, isHead = false) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache',
    'Content-Length': Buffer.byteLength(payload),
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  if (isHead) {
    res.end();
  } else {
    res.end(payload);
  }
}

function sendText(res, text, status = 200, contentType = 'text/plain; charset=utf-8', isHead = false) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache',
    'Content-Length': Buffer.byteLength(text),
    ...SECURITY_HEADERS,
  });
  if (isHead) {
    res.end();
  } else {
    res.end(text);
  }
}

// --- Compact catalogue (GET /api/library) ---
// Cards and the hero need only these fields; the full manifest carries every
// audio/subtitle track of every version (~4.8 MB) and is only fetched on the
// detail pages. Same field names as the Worker's compactMovie/compactShow.
function compactMovie(m) {
  const atmos = (m.audioTracks || []).find((t) =>
    /eac3|truehd|atmos/i.test(t.codec || '')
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

function compactShow(s) {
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
      (sum, season) => sum + (season.episodes?.length || 0),
      0
    ),
  };
}

// --- HTTP Request Handler ---
const server = http.createServer(async (req, res) => {
  try {
    const isHead = req.method === 'HEAD';
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1').split(',')[0].trim();
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

  // Global OPTIONS handler for CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': '*',
      ...SECURITY_HEADERS,
    });
    res.end();
    return;
  }

  // --- API Routes ---
  if (pathname.startsWith('/api/')) {
    // The API is read-only: GET and HEAD only (OPTIONS is answered above).
    // Without this check a POST to /api/movies still answered with the whole
    // catalogue — a mutating method must never be served by a read route.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, { success: false, error: 'Method Not Allowed' }, 405);
      return;
    }

    // Rate limit API endpoints (exclude media redirects)
    const isStreamPath = pathname.startsWith('/api/dl/') || pathname.startsWith('/api/stream/');
    if (!isStreamPath && isRateLimited(clientIp, 300, 60_000)) {
      sendJson(res, { success: false, error: 'Too Many Requests' }, 429);
      return;
    }

    const catalog = loadCatalog();

    // GET /api/manifest
    if (pathname === '/api/manifest') {
      sendJson(res, { success: true, data: catalog.manifest });
      return;
    }

    // GET /api/library — the compact catalogue the grid + hero need (~40 KB
    // instead of the ~4.8 MB full manifest, whose audio/subtitle rows per
    // version dominate the size). Same fields and shape as the Worker's route,
    // so the frontend's first choice works and it never falls back to
    // /api/movies + /api/shows (4.4 MB) on the published site.
    if (pathname === '/api/library') {
      sendJson(res, {
        success: true,
        data: {
          movies: catalog.movies.map(compactMovie),
          shows: catalog.shows.map(compactShow),
        },
      });
      return;
    }

    // GET /api/movies
    if (pathname === '/api/movies') {
      sendJson(res, {
        success: true,
        data: { movies: catalog.movies, total: catalog.movies.length },
      });
      return;
    }

    // GET /api/movies/:id
    if (pathname.startsWith('/api/movies/')) {
      const id = decodeURIComponent(pathname.slice('/api/movies/'.length));
      const movie = catalog.movies.find(
        (m) => m.id === id || m.title.toLowerCase() === id.toLowerCase() || slugify(m.title) === id
      );
      if (!movie) {
        sendJson(res, { success: false, error: `Movie '${id}' not found` }, 404);
        return;
      }
      sendJson(res, { success: true, data: { movie } });
      return;
    }

    // GET /api/shows
    if (pathname === '/api/shows') {
      sendJson(res, {
        success: true,
        data: { shows: catalog.shows, total: catalog.shows.length },
      });
      return;
    }

    // GET /api/shows/:id or /api/shows/:id/season/:seasonNum
    if (pathname.startsWith('/api/shows/')) {
      const rest = pathname.slice('/api/shows/'.length);
      const parts = rest.split('/');
      const showId = decodeURIComponent(parts[0] || '');
      const show = catalog.shows.find(
        (s) => s.id === showId || s.title.toLowerCase() === showId.toLowerCase() || slugify(s.title) === showId
      );
      if (!show) {
        sendJson(res, { success: false, error: `TV Show '${showId}' not found` }, 404);
        return;
      }

      if (parts.length >= 3 && parts[1] === 'season' && parts[2]) {
        const seasonNum = parseInt(parts[2], 10);
        const season = (show.seasons || []).find((s) => s.seasonNumber === seasonNum);
        if (!season) {
          sendJson(res, { success: false, error: `Season ${seasonNum} not found` }, 404);
          return;
        }
        sendJson(res, { success: true, data: { season, showTitle: show.title } });
        return;
      }

      sendJson(res, { success: true, data: { show } });
      return;
    }

    // GET /api/search?q=
    if (pathname === '/api/search') {
      const q = (reqUrl.searchParams.get('q') || '').trim().toLowerCase();
      if (!q) {
        sendJson(res, { success: true, data: { movies: [], shows: [], total: 0 } });
        return;
      }
      const matchedMovies = catalog.movies.filter(
        (m) =>
          m.title.toLowerCase().includes(q) ||
          slugify(m.title).includes(q) ||
          (m.badges && m.badges.some((b) => b.toLowerCase().includes(q)))
      ).slice(0, 30);
      const matchedShows = catalog.shows.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          slugify(s.title).includes(q)
      ).slice(0, 30);
      sendJson(res, {
        success: true,
        data: {
          movies: matchedMovies,
          shows: matchedShows,
          total: matchedMovies.length + matchedShows.length,
        },
      });
      return;
    }

    // GET /api/vidmoly — the legacy provider map
    if (pathname === '/api/vidmoly') {
      sendJson(res, { success: true, data: catalog.vidmoly });
      return;
    }

    // GET /api/vidara
    if (pathname === '/api/vidara') {
      sendJson(res, { success: true, data: catalog.vidara });
      return;
    }

    // GET /api/contentst — the content.st encode map
    if (pathname === '/api/contentst') {
      sendJson(res, { success: true, data: catalog.contentst });
      return;
    }

    // GET /api/webstreams — the clean HF web stream map
    if (pathname === '/api/webstreams') {
      sendJson(res, { success: true, data: catalog.webstreams || {} });
      return;
    }

    // GET /api/stream-url?movie=<id>&version=<ver> or ?episode=<id> or ?stream=<path>
    if (pathname === '/api/stream-url') {
      // This endpoint MINTS signed URLs — throttle separately (30/min/IP)
      // so movie ids cannot be enumerated for unlimited links.
      if (isRateLimited(clientIp, 30, 60_000, mintBuckets)) {
        sendJson(res, { success: false, error: 'Too Many Requests' }, 429);
        return;
      }
      const rawStream = reqUrl.searchParams.get('stream');
      if (rawStream) {
        const streamUrl = signStreamUrl(rawStream);
        sendJson(res, { success: true, data: { url: streamUrl } });
        return;
      }

      const episodeId = reqUrl.searchParams.get('episode');
      const movieId = reqUrl.searchParams.get('movie') || '';
      const versionId = reqUrl.searchParams.get('version');

      if (episodeId) {
        for (const show of catalog.shows) {
          for (const season of show.seasons || []) {
            for (const ep of season.episodes || []) {
              if (ep.id === episodeId) {
                let filePath = ep.stream;
                if (versionId && ep.versions) {
                  const v = ep.versions.find((ver) => ver.id === versionId);
                  if (v) filePath = v.stream;
                }
                const streamUrl = signStreamUrl(filePath);
                sendJson(res, { success: true, data: { url: streamUrl } });
                return;
              }
            }
          }
        }
        sendJson(res, { success: false, error: 'Episode not found' }, 404);
        return;
      }

      const movie = catalog.movies.find(
        (m) => m.id === movieId || m.title.toLowerCase() === movieId.toLowerCase() || slugify(m.title) === movieId
      );
      if (!movie) {
        sendJson(res, { success: false, error: 'Movie not found' }, 404);
        return;
      }

      let filePath = movie.stream;
      if (versionId && movie.versions) {
        const version = movie.versions.find((v) => v.id === versionId);
        if (!version) {
          sendJson(res, { success: false, error: 'Version not found' }, 404);
          return;
        }
        filePath = version.stream;
      }
      const streamUrl = signStreamUrl(filePath);
      sendJson(res, { success: true, data: { url: streamUrl } });
      return;
    }

    // GET /api/stream/:slug or /api/dl/:slug
    // Redirection strategy: 302 Found to direct Hugging Face CDN URL.
    // Consumes zero VPS video proxy bandwidth!
    if (pathname.startsWith('/api/stream/') || pathname.startsWith('/api/dl/')) {
      const prefix = pathname.startsWith('/api/stream/') ? '/api/stream/' : '/api/dl/';
      const rawSlug = pathname.slice(prefix.length);
      let slug = decodeURIComponent(rawSlug);
      const versionId = reqUrl.searchParams.get('version');

      let sigOk = verifySignature(slug, reqUrl.searchParams.get('expires'), reqUrl.searchParams.get('sig'));
      if (!sigOk && rawSlug !== slug) {
        if (verifySignature(rawSlug, reqUrl.searchParams.get('expires'), reqUrl.searchParams.get('sig'))) {
          sigOk = true;
          slug = rawSlug;
        }
      }
      if (!sigOk) {
        sendJson(res, { success: false, error: 'Forbidden' }, 403);
        return;
      }

      // Check if slug is a movie ID or title
      let targetPath = slug;
      if (versionId || !targetPath.includes('.')) {
        if (versionId) {
          const versionMovie = catalog.movies.find((m) => m.versions?.some((v) => v.id === versionId));
          if (versionMovie) {
            const v = versionMovie.versions.find((ver) => ver.id === versionId);
            if (v) targetPath = v.stream;
          }
        }
        if (targetPath === slug) {
          const m = catalog.movies.find(
            (item) => item.id === slug || item.title.toLowerCase() === slug.toLowerCase() || slugify(item.title) === slug
          );
          if (m) {
            targetPath = m.stream;
          }
        }
      }

      // Resolve CDN redirect
      const cdnUrl = await resolveCdnUrl(targetPath);
      if (cdnUrl) {
        res.writeHead(302, {
          Location: cdnUrl,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache',
          'Content-Length': '0',
          ...SECURITY_HEADERS,
        });
        res.end();
        return;
      }

      // Direct bucket fallback redirect
      const fallbackUrl = bucketUrl(targetPath);
      res.writeHead(302, {
        Location: fallbackUrl,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache',
        'Content-Length': '0',
        ...SECURITY_HEADERS,
      });
      res.end();
      return;
    }

    // GET /api/tmdb-image/* - Proxy TMDb images
    if (pathname.startsWith('/api/tmdb-image/')) {
      const imagePath = pathname.slice('/api/tmdb-image/'.length);
      let tmdbUrl;
      if (/^https?:\/\//i.test(imagePath)) {
        tmdbUrl = imagePath;
      } else if (imagePath.startsWith('t/p/')) {
        tmdbUrl = `https://image.tmdb.org/${imagePath.replace(/^\//, '')}`;
      } else {
        tmdbUrl = `https://image.tmdb.org/t/p/original/${imagePath.replace(/^\//, '')}`;
      }

      try {
        const tmdbRes = await fetch(tmdbUrl);
        if (!tmdbRes.ok) {
          res.writeHead(tmdbRes.status, { 'Content-Type': 'text/plain' });
          res.end(`TMDb image not found: ${tmdbRes.status}`);
          return;
        }
        const contentType = tmdbRes.headers.get('content-type') || 'image/jpeg';
        const buffer = Buffer.from(await tmdbRes.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': buffer.length,
          'Cache-Control': 'public, max-age=86400, stale-while-revalidate=86400',
          'Access-Control-Allow-Origin': '*',
          ...SECURITY_HEADERS,
        });
        res.end(buffer);
        return;
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`TMDb image error: ${err.message}`);
        return;
      }
    }

    // GET /api/poster/* or /api/backdrop/*
    if (pathname.startsWith('/api/poster/') || pathname.startsWith('/api/backdrop/')) {
      const rawPath = pathname.replace(/^\/api\/(poster|backdrop)\//, '');
      const filePath = decodeURIComponent(rawPath);
      // A TMDb path can arrive as `t/p/...` OR `/t/p/...` (an override wrote
      // the lead slash). Both must go to TMDb — the bucket has no `t/p` folder,
      // so a lead-slash path used to fall through to HF and answer 302/404.
      const tmdbPath = filePath.replace(/^\//, '');
      if (tmdbPath.startsWith('t/p/') || /^https?:\/\//i.test(filePath)) {
        // Delegate to tmdb image
        const target = tmdbPath.startsWith('t/p/')
          ? `https://image.tmdb.org/${tmdbPath}`
          : filePath;
        res.writeHead(302, { Location: target, ...SECURITY_HEADERS });
        res.end();
        return;
      }

      const hfUrl = bucketUrl(filePath);
      try {
        const hfRes = await fetch(hfUrl, {
          headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {},
        });
        if (!hfRes.ok) {
          res.writeHead(hfRes.status, { 'Content-Type': 'text/plain' });
          res.end(`Image not found: ${hfRes.status}`);
          return;
        }
        const contentType = hfRes.headers.get('content-type') || 'image/jpeg';
        const buffer = Buffer.from(await hfRes.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': buffer.length,
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*',
          ...SECURITY_HEADERS,
        });
        res.end(buffer);
        return;
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`Image error: ${err.message}`);
        return;
      }
    }

    // GET /api/subtitles/*
    if (pathname.startsWith('/api/subtitles/')) {
      const subPath = decodeURIComponent(pathname.slice('/api/subtitles/'.length)).trim();
      // Reject traversal: a decoded %2e%2e%2f must never escape the
      // subtitles directory (locally or in the bucket URL).
      if (subPath.split('/').some((seg) => seg === '..')) {
        sendJson(res, { success: false, error: 'Subtitle not found' }, 404);
        return;
      }
      const isSrt = subPath.toLowerCase().endsWith('.srt');
      const contentType = isSrt ? 'text/plain; charset=utf-8' : 'text/vtt; charset=utf-8';
      const relSubPath = subPath.replace(/^subtitles\//, '');
      const localSubDir = path.join(DATA_DIR, 'subtitles');
      const readLocal = (candidate) => {
        const resolved = path.resolve(localSubDir, relSubPath.replace(/\.[^.]+$/, '') + candidate);
        if (!resolved.startsWith(localSubDir + path.sep)) return null;
        try {
          return fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : null;
        } catch { return null; }
      };
      const localContent = readLocal(isSrt ? '.srt' : '.vtt');
      if (localContent !== null) {
        sendText(res, localContent, 200, contentType);
        return;
      }
      if (isSrt) {
        const localVtt = readLocal('.vtt');
        if (localVtt !== null) {
          sendText(res, vttToSrt(localVtt), 200, contentType);
          return;
        }
      }

      const fullHfPath = subPath.startsWith('subtitles/') ? subPath : `subtitles/${subPath}`;
      try {
        const hfRes = await fetch(bucketUrl(fullHfPath), {
          headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {},
        });
        if (hfRes.ok) {
          const text = await hfRes.text();
          sendText(res, text, 200, contentType);
          return;
        }
        // SRT requested but only the stored VTT exists: convert on the fly
        // (Pages handler parity).
        if (isSrt) {
          const vttHfPath = fullHfPath.replace(/\.srt$/i, '.vtt');
          const vttRes = await fetch(bucketUrl(vttHfPath), {
            headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {},
          });
          if (vttRes.ok) {
            sendText(res, vttToSrt(await vttRes.text()), 200, contentType);
            return;
          }
        }
      } catch (e) {
        console.warn(`[WARN] Subtitle fetch failed for ${fullHfPath}:`, e.message);
      }
      sendJson(res, { success: false, error: 'Subtitle not found' }, 404);
      return;
    }

    // GET /api/trailer/:slug
    if (pathname.startsWith('/api/trailer/')) {
      const rawSlug = pathname.slice('/api/trailer/'.length);
      const targetSlug = slugify(decodeURIComponent(rawSlug));

      // 1. Check explicit manifest assignment
      const allMedia = [...(catalog.manifest.movies || []), ...(catalog.manifest.shows || [])];
      const match = allMedia.find((m) => m.title && slugify(m.title) === targetSlug);
      if (match?.trailer) {
        const normalized = match.trailer.replace(/^\//, '');
        const signedUrl = signStreamUrl(normalized);
        sendJson(res, { found: true, url: signedUrl, path: normalized });
        return;
      }

      // 2. Check live trailer bucket listing
      const trailerPaths = await listTrailerFiles();
      const slugMatch = trailerPaths.find((p) => {
        const stem = p.replace(/^trailers\//, '').replace(/\.[^.]+$/, '');
        return slugify(stem) === targetSlug;
      });
      if (slugMatch) {
        const signedUrl = signStreamUrl(slugMatch);
        sendJson(res, { found: true, url: signedUrl, path: slugMatch });
        return;
      }

      sendJson(res, { found: false, url: null });
      return;
    }

    // GET /api/speedtest
    if (pathname === '/api/speedtest') {
      const sizeParam = reqUrl.searchParams.get('size');
      let totalBytes = 5 * 1024 * 1024; // 5MB default
      if (sizeParam === '1mb') totalBytes = 1 * 1024 * 1024;
      else if (sizeParam === '2mb') totalBytes = 2 * 1024 * 1024;
      else if (sizeParam === '5mb') totalBytes = 5 * 1024 * 1024;
      else if (sizeParam === '10mb') totalBytes = 10 * 1024 * 1024;
      else if (sizeParam === 'probe' || sizeParam === 'ping') totalBytes = 64 * 1024;
      else if (sizeParam) {
        const parsed = parseInt(sizeParam, 10);
        if (!isNaN(parsed) && parsed > 0) totalBytes = Math.min(parsed, 10 * 1024 * 1024);
      }

      const chunkSize = 64 * 1024;
      const chunk = Buffer.alloc(chunkSize);
      for (let i = 0; i < chunkSize; i++) {
        chunk[i] = (i * 31 + 17) & 0xff;
      }

      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': totalBytes,
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Length',
        ...SECURITY_HEADERS,
      });

      let sent = 0;
      while (sent < totalBytes) {
        const remaining = totalBytes - sent;
        const toSend = Math.min(remaining, chunkSize);
        res.write(toSend === chunkSize ? chunk : chunk.subarray(0, toSend));
        sent += toSend;
      }
      res.end();
      return;
    }

    sendJson(res, { success: false, error: 'Endpoint not found' }, 404);
    return;
  }

  // --- Static Asset Serving (React SPA) ---
  let filePath = path.join(DIST_DIR, pathname);
  
  // Prevent directory traversal
  if (!filePath.startsWith(DIST_DIR)) {
    sendJson(res, { error: 'Forbidden' }, 403);
    return;
  }

  // Check if static file exists
  let stat = null;
  try {
    stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      stat = fs.statSync(filePath);
    }
  } catch {
    // File not found -> SPA fallback to dist/index.html
    filePath = path.join(DIST_DIR, 'index.html');
    try {
      stat = fs.statSync(filePath);
    } catch {
      sendText(res, 'SPA dist/index.html not found. Please build the frontend (npm run build).', 404);
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isHtml = ext === '.html';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Cache-Control': isHtml ? 'no-cache, must-revalidate' : 'public, max-age=31536000, immutable',
    ...SECURITY_HEADERS,
  });

  if (isHead) {
    res.end();
    return;
  }

  const readStream = fs.createReadStream(filePath);
  readStream.pipe(res);
  } catch (err) {
    console.error(`[ERROR] Uncaught server error:`, err);
    try {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Internal Server Error' }));
    } catch {}
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[READY] Tenbit Web Server running at http://${HOST}:${PORT}`);
});
