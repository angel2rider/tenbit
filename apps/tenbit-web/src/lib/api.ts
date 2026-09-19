import type { Movie, TvShow } from '../types';

const API_BASE = '/api';

let cachedMovies: Movie[] | null = null;
let cachedShows: TvShow[] | null = null;
let moviesPromise: Promise<Movie[]> | null = null;
let showsPromise: Promise<TvShow[]> | null = null;
let lastMoviesFetch = 0;
let lastShowsFetch = 0;
const CACHE_TTL_MS = 60_000; // 1 minute in-memory cache

export async function fetchMovies(forceRefresh = false): Promise<Movie[]> {
  if (!forceRefresh && cachedMovies && (Date.now() - lastMoviesFetch < CACHE_TTL_MS)) {
    return cachedMovies;
  }

  if (moviesPromise && !forceRefresh) {
    return moviesPromise;
  }

  moviesPromise = (async () => {
    try {
      const response = await fetch(`${API_BASE}/movies`);
      if (response.ok) {
        const data = await response.json();
        if (data.success && data.data?.movies) {
          cachedMovies = data.data.movies;
          lastMoviesFetch = Date.now();
          return data.data.movies;
        }
      }
    } catch {
      // API endpoint unavailable, fall through to static manifest fallback
    }

    try {
      const manifestRes = await fetch('/manifest.json');
      if (manifestRes.ok) {
        const manifest = await manifestRes.json();
        cachedMovies = manifest.movies || [];
        lastMoviesFetch = Date.now();
        return cachedMovies;
      }
    } catch {
      // fall through
    }

    if (cachedMovies) return cachedMovies;
    throw new Error('Failed to fetch movies or manifest');
  })().finally(() => {
    moviesPromise = null;
  });

  return moviesPromise;
}

export async function fetchShows(forceRefresh = false): Promise<TvShow[]> {
  if (!forceRefresh && cachedShows && (Date.now() - lastShowsFetch < CACHE_TTL_MS)) {
    return cachedShows;
  }

  if (showsPromise && !forceRefresh) {
    return showsPromise;
  }

  showsPromise = (async () => {
    try {
      const response = await fetch(`${API_BASE}/shows`);
      if (response.ok) {
        const data = await response.json();
        if (data.success && data.data?.shows) {
          cachedShows = data.data.shows;
          lastShowsFetch = Date.now();
          return data.data.shows;
        }
      }
    } catch {
      // Fallback
    }

    try {
      const manifestRes = await fetch('/manifest.json');
      if (manifestRes.ok) {
        const manifest = await manifestRes.json();
        cachedShows = manifest.shows || [];
        lastShowsFetch = Date.now();
        return cachedShows;
      }
    } catch {
      // fall through
    }

    return cachedShows || [];
  })().finally(() => {
    showsPromise = null;
  });

  return showsPromise;
}

export async function fetchShow(id: string): Promise<TvShow> {
  // If we already have shows cached in memory, search immediately
  if (cachedShows) {
    const show = cachedShows.find(
      (s: TvShow) => s.id === id || s.title.toLowerCase() === id.toLowerCase() || slugifyTitle(s.title) === id
    );
    if (show) return show;
  }

  try {
    const response = await fetch(`${API_BASE}/shows/${encodeURIComponent(id)}`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.show) {
        return data.data.show;
      }
    }
  } catch {
    // Fallback
  }

  const shows = await fetchShows();
  const show = shows.find(
    (s: TvShow) => s.id === id || s.title.toLowerCase() === id.toLowerCase() || slugifyTitle(s.title) === id
  );
  if (!show) {
    throw new Error(`TV Show '${id}' not found`);
  }
  return show;
}

export async function fetchMovie(id: string): Promise<Movie> {
  // If we already have movies cached in memory, search immediately
  if (cachedMovies) {
    const movie = cachedMovies.find(
      (m: Movie) => m.id === id || m.title.toLowerCase() === id.toLowerCase() || slugifyTitle(m.title) === id
    );
    if (movie) return movie;
  }

  try {
    const response = await fetch(`${API_BASE}/movies/${encodeURIComponent(id)}`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.movie) {
        return data.data.movie;
      }
    }
  } catch {
    // API endpoint unavailable, fall through to static manifest fallback
  }

  const movies = await fetchMovies();
  const movie = movies.find(
    (m: Movie) => m.id === id || m.title.toLowerCase() === id.toLowerCase() || slugifyTitle(m.title) === id
  );
  if (!movie) {
    throw new Error(`Movie '${id}' not found`);
  }
  return movie;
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
  movies: Movie[];
  shows: TvShow[];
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
export async function searchMovies(q: string): Promise<Movie[]> {
  const res = await searchCatalog(q);
  return res.movies;
}

