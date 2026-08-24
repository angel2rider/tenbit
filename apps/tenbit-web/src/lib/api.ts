import type { Movie, TvShow } from '../types';

const API_BASE = '/api';

export async function fetchMovies(): Promise<Movie[]> {
  try {
    const response = await fetch(`${API_BASE}/movies`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.movies) {
        return data.data.movies;
      }
    }
  } catch {
    // API endpoint unavailable, fall through to static manifest fallback
  }

  // Static manifest fallback (e.g. dev server without worker running)
  const manifestRes = await fetch('/manifest.json');
  if (!manifestRes.ok) {
    throw new Error('Failed to fetch movies or manifest');
  }
  const manifest = await manifestRes.json();
  return manifest.movies || [];
}

export async function fetchShows(): Promise<TvShow[]> {
  try {
    const response = await fetch(`${API_BASE}/shows`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.shows) {
        return data.data.shows;
      }
    }
  } catch {
    // Fallback
  }

  const manifestRes = await fetch('/manifest.json');
  if (!manifestRes.ok) return [];
  const manifest = await manifestRes.json();
  return manifest.shows || [];
}

export async function fetchShow(id: string): Promise<TvShow> {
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

  const manifestRes = await fetch('/manifest.json');
  if (!manifestRes.ok) {
    throw new Error(`TV Show '${id}' not found`);
  }
  const manifest = await manifestRes.json();
  const show = (manifest.shows || []).find(
    (s: TvShow) => s.id === id || s.title.toLowerCase() === id.toLowerCase() || slugifyTitle(s.title) === id
  );
  if (!show) {
    throw new Error(`TV Show '${id}' not found`);
  }
  return show;
}

export async function fetchMovie(id: string): Promise<Movie> {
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

  const manifestRes = await fetch('/manifest.json');
  if (!manifestRes.ok) {
    throw new Error(`Movie '${id}' not found`);
  }
  const manifest = await manifestRes.json();
  const movie = (manifest.movies || []).find(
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
  versionId?: string | null
): Promise<string | null> {
  try {
    const params = new URLSearchParams({ movie: movieId });
    if (versionId) params.set('version', versionId);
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

