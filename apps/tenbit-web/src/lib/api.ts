import type { Movie, TvShow, CompactMovie, CompactShow } from '../types';

// API base. On the VPS and on Cloudflare Pages the API is same-origin
// ('/api'). When the SPA is uploaded as static files to a plain host (the
// FTP trial), build with VITE_API_BASE=https://tenbit-web.pages.dev so the
// app calls the Pages Functions API instead of the static host, which has
// no backend.
const RAW_API_BASE = (import.meta.env?.VITE_API_BASE ?? '').replace(/\/+$/, '');
const API_BASE = `${RAW_API_BASE}/api`;

/** Absolute URL for an API-relative path. Uses the API origin when the SPA
 *  runs on a static host, so desktop-player links and copied links survive
 *  (window.location.origin alone would point at the static host). */
export function absoluteApiUrl(path: string): string {
  if (/^https?:/i.test(path)) return path;
  if (RAW_API_BASE) return `${RAW_API_BASE}${path}`;
  return `${window.location.origin}${path}`;
}

interface Library {
  movies: CompactMovie[];
  shows: CompactShow[];
}

let cachedMovies: CompactMovie[] | null = null;
let cachedShows: CompactShow[] | null = null;
let libraryPromise: Promise<Library> | null = null;
let lastLibraryFetch = 0;
const CACHE_TTL_MS = 60_000; // 1 minute in-memory cache

// The Worker embeds the compact catalog in the HTML shell so the very first
// React render already has data — no /api/library waterfall before LCP.
try {
  const bootstrap = document.getElementById('__TENBIT_LIBRARY__')?.textContent;
  if (bootstrap) {
    const data = JSON.parse(bootstrap);
    if (Array.isArray(data.movies) && Array.isArray(data.shows)) {
      cachedMovies = data.movies;
      cachedShows = data.shows;
      lastLibraryFetch = Date.now();
    }
  }
} catch {
  // No bootstrap (e.g. dev server) — fetchLibrary will use the endpoint.
}

/**
 * One small request for both grids. The old code fetched /api/movies and
 * /api/shows separately — both deserialised the entire ~5 MB manifest, even
 * though the grid only needs ~40 KB of card fields.
 */
async function fetchLibrary(forceRefresh = false): Promise<Library> {
  if (!forceRefresh && cachedMovies && cachedShows && Date.now() - lastLibraryFetch < CACHE_TTL_MS) {
    return { movies: cachedMovies, shows: cachedShows };
  }
  if (libraryPromise && !forceRefresh) return libraryPromise;

  const promise = (async (): Promise<Library> => {
    try {
      const response = await fetch(`${API_BASE}/library`);
      if (response.ok) {
        const data = await response.json();
        if (data.success && data.data) {
          cachedMovies = data.data.movies || [];
          cachedShows = data.data.shows || [];
          lastLibraryFetch = Date.now();
          return { movies: cachedMovies ?? [], shows: cachedShows ?? [] };
        }
      }
    } catch {
      // Older worker without /api/library — fall through to legacy endpoints.
    }

    try {
      const [moviesRes, showsRes] = await Promise.all([
        fetch(`${API_BASE}/movies`),
        fetch(`${API_BASE}/shows`),
      ]);
      const [moviesData, showsData] = await Promise.all([
        moviesRes.ok ? moviesRes.json() : { data: { movies: [] } },
        showsRes.ok ? showsRes.json() : { data: { shows: [] } },
      ]);
      cachedMovies = moviesData.data?.movies || [];
      cachedShows = showsData.data?.shows || [];
      lastLibraryFetch = Date.now();
    } catch {
      // Keep the last known data if we have any.
    }

    return { movies: cachedMovies || [], shows: cachedShows || [] };
  })();

  libraryPromise = promise;
  const clear = () => {
    if (libraryPromise === promise) libraryPromise = null;
  };
  void promise.then(clear, clear);
  return promise;
}

export async function fetchMovies(forceRefresh = false): Promise<CompactMovie[]> {
  if (forceRefresh) {
    cachedMovies = null;
    cachedShows = null;
    libraryPromise = null;
  }
  return (await fetchLibrary(forceRefresh)).movies;
}

export async function fetchShows(forceRefresh = false): Promise<CompactShow[]> {
  if (forceRefresh) {
    cachedMovies = null;
    cachedShows = null;
    libraryPromise = null;
  }
  return (await fetchLibrary(forceRefresh)).shows;
}

export async function fetchShow(id: string): Promise<TvShow> {
  // Always ask for the full record: the cached list is deliberately compact
  // (no seasons/episodes) to keep the library request tiny.
  try {
    const response = await fetch(`${API_BASE}/shows/${encodeURIComponent(id)}`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.show) return data.data.show;
    }
  } catch {
    // Fall back to the cached list below.
  }

  const shows = await fetchShows();
  const show = shows.find(
    (s) => s.id === id || s.title.toLowerCase() === id.toLowerCase() || slugifyTitle(s.title) === id
  );
  if (!show) throw new Error(`TV Show '${id}' not found`);
  return show as unknown as TvShow;
}

export async function fetchMovie(id: string): Promise<Movie> {
  try {
    const response = await fetch(`${API_BASE}/movies/${encodeURIComponent(id)}`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.movie) return data.data.movie;
    }
  } catch {
    // Fall back to the cached list below.
  }

  const movies = await fetchMovies();
  const movie = movies.find(
    (m) => m.id === id || m.title.toLowerCase() === id.toLowerCase() || slugifyTitle(m.title) === id
  );
  if (!movie) throw new Error(`Movie '${id}' not found`);
  return movie as unknown as Movie;
}

// For desktop players (VLC, IINA, MPV) — movie-ID-based URL. When stream
// signing is enabled on the worker this legacy form is rejected (403); the
// signed URL from `fetchSignedStreamUrl` must be used instead.
export function getDirectStreamUrl(movieId: string): string {
  return `${API_BASE}/dl/${encodeURIComponent(movieId)}`;
}

/**
 * Fetch the signed /api/dl URL for a movie (optionally a specific version).
 * The worker resolves the movie/version to its bucket file, signs the path
 * (HMAC + expiry), and returns a URL scoped to exactly that file.
 *
 * Returns null on failure — callers fall back to `getDirectStreamUrl`
 * (which works while signing is disabled).
 */
export async function fetchSignedStreamUrl(
  movieId: string,
  versionId?: string | null,
  streamPath?: string | null
): Promise<string | null> {
  try {
    const params = new URLSearchParams();
    if (streamPath) {
      params.set('stream', streamPath);
    } else {
      params.set('movie', movieId);
      if (versionId) params.set('version', versionId);
    }
    const response = await fetch(`${API_BASE}/stream-url?${params.toString()}`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.url) return data.data.url;
    }
  } catch {
    // fall through — caller uses the legacy URL
  }
  return null;
}

/** A signed `/api/dl/...` URL for any bucket path — the clean web MP4
 *  (`web/<stream>.mp4`) or an episode file. */
export async function fetchSignedWebStreamUrl(
  streamPath: string
): Promise<string | null> {
  if (!streamPath) return null;
  return fetchSignedStreamUrl('', null, streamPath);
}

export async function fetchSignedEpisodeStreamUrl(
  episodeId: string,
  versionId?: string | null
): Promise<string | null> {
  try {
    const params = new URLSearchParams({ episode: episodeId });
    if (versionId) params.set('version', versionId);
    const response = await fetch(`${API_BASE}/stream-url?${params.toString()}`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.url) return data.data.url;
    }
  } catch {
    // fall through
  }
  return null;
}

export function getDirectEpisodeStreamUrl(streamPath: string): string {
  return `${API_BASE}/dl/${encodeURIComponent(streamPath)}`;
}

// A TMDb image path is a full https://image.tmdb.org URL, a bare `t/p/...`
// path (what the worker's sanitized manifest carries), or a bare filename.
function isTmdbImagePath(path: string): boolean {
  return /^(https?:\/\/|\/?t\/p\/)/i.test(path);
}

export function getPosterUrl(path: string | undefined): string {
  if (!path) return '';
  // `poster` is normally a bucket-relative path (e.g. "posters/x.jpg"), but a
  // TMDb rematch override can also fill it with a TMDb image — route those
  // through the TMDb-image proxy (the bucket proxy can't fetch them).
  if (isTmdbImagePath(path)) {
    return `${API_BASE}/tmdb-image/${path.replace(/^\//, '')}`;
  }
  return `${API_BASE}/poster/${path}`;
}

export function getBackdropUrl(path: string | undefined): string {
  if (!path) return '';
  if (isTmdbImagePath(path)) {
    return `${API_BASE}/tmdb-image/${path.replace(/^\//, '')}`;
  }
  return `${API_BASE}/backdrop/${path}`;
}

export function getTmdbPosterUrl(path: string | undefined): string {
  if (!path) return '';
  return `${API_BASE}/tmdb-image/${path.replace(/^\//, '')}`;
}

export function getTmdbBackdropUrl(path: string | undefined): string {
  if (!path) return '';
  return `${API_BASE}/tmdb-image/${path.replace(/^\//, '')}`;
}

/**
 * Same slug convention as the CLI (lowercase, non-alnum runs -> single dash).
 */
export function slugifyTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Generate a trailer video URL for a movie (synchronous fallback).
 *
 * The CLI writes an explicit `trailer` bucket path into the manifest at sync
 * time (e.g. "trailers/interstellar.mp4"), so this is the source of truth.
 * If a movie has no trailer recorded yet, fall back to the legacy convention:
 * derive the slug from the title (trailers/{slug}.mp4).
 */
export function getTrailerUrl(movie: { title: string; trailer?: string }): string {
  if (movie.trailer) {
    return `${API_BASE}/dl/${movie.trailer.replace(/^\//, '')}`;
  }
  return `${API_BASE}/dl/trailers/${slugifyTitle(movie.title)}.mp4`;
}

/**
 * Resolve the best trailer URL for a movie — async, live.
 *
 * The worker is the single authority: it checks the freshest manifest copy
 * (so a trailer just assigned in the admin panel is honored) AND the live
 * bucket listing (so a freshly-uploaded file works instantly, no sync).
 *
 * Returns `authoritative: false` when nothing was found — the caller should
 * keep retrying briefly, because an assignment/upload can take a few seconds
 * to propagate through KV.
 */
export async function resolveTrailerUrl(movie: {
  title: string;
}): Promise<{ url: string; authoritative: boolean }> {
  const slug = slugifyTitle(movie.title);
  try {
    const response = await fetch(`${API_BASE}/trailer/${encodeURIComponent(slug)}`);
    const data = await response.json();
    if (data.found && data.url) return { url: data.url, authoritative: true };
  } catch {
    // ignore — fall through to the legacy convention
  }
  return { url: `${API_BASE}/dl/trailers/${slug}.mp4`, authoritative: false };
}

export interface SearchResults {
  movies: CompactMovie[];
  shows: CompactShow[];
}

/** Full-text search over the catalog (movies & TV shows). */
export async function searchCatalog(q: string): Promise<SearchResults> {
  try {
    const response = await fetch(`${API_BASE}/search?q=${encodeURIComponent(q)}`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data) {
        return {
          movies: data.data.movies || [],
          shows: data.data.shows || [],
        };
      }
    }
  } catch {
    // fall through
  }
  return { movies: [], shows: [] };
}

/** Full-text search over the movies catalog. */
export async function searchMovies(q: string): Promise<CompactMovie[]> {
  const res = await searchCatalog(q);
  return res.movies;
}

