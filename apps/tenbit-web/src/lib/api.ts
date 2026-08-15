import type { Movie } from '../types';
import { getFavorites as getLocalFavorites } from './storage';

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
    (m: Movie) => m.id === id || m.title.toLowerCase() === id.toLowerCase()
  );
  if (!movie) {
    throw new Error(`Movie '${id}' not found`);
  }
  return movie;
}

// For desktop players (VLC, IINA, MPV) — movie-ID-based URL.
export function getDirectStreamUrl(movieId: string): string {
  return `${API_BASE}/dl/${encodeURIComponent(movieId)}`;
}

export function getPosterUrl(path: string | undefined): string {
  if (!path) return '';
  // `poster` is normally a bucket-relative path (e.g. "posters/x.jpg"), but a
  // TMDb rematch override can also fill it with a FULL image.tmdb.org URL —
  // route those through the TMDb-image proxy (the bucket proxy can't fetch
  // them, which showed broken posters after a rematch).
  if (/^https?:\/\//i.test(path)) {
    return `${API_BASE}/tmdb-image/${path.replace(/^\//, '')}`;
  }
  return `${API_BASE}/poster/${path}`;
}

export function getBackdropUrl(path: string | undefined): string {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) {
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

// ============================================================
// D1-backed state: search, favorites, watch progress
// (D1 is the source of truth; localStorage is the offline cache)
// ============================================================

/** Full-text search over the catalog (D1 FTS5 on the worker). */
export async function searchMovies(q: string): Promise<Movie[]> {
  try {
    const response = await fetch(`${API_BASE}/search?q=${encodeURIComponent(q)}`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.movies) {
        return data.data.movies;
      }
    }
  } catch {
    // fall through
  }
  return [];
}

export interface ProgressEntry {
  movieId: string;
  versionId?: string;
  position: number;
  duration: number;
  updatedAt?: string;
}

/** Favorite ids, synced from D1 (falls back to localStorage). */
export async function fetchFavorites(): Promise<string[]> {
  try {
    const response = await fetch(`${API_BASE}/favorites`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.ids) return data.data.ids;
    }
  } catch {
    // fall through
  }
  return getLocalFavorites();
}

/** Add/remove a favorite in D1 (fire-and-forget; localStorage mirrors it). */
export async function setFavoriteRemote(movieId: string, add: boolean): Promise<void> {
  try {
    await fetch(`${API_BASE}/favorites/${encodeURIComponent(movieId)}`, {
      method: add ? 'PUT' : 'DELETE',
    });
  } catch {
    // D1 unavailable — localStorage still tracks it locally
  }
}

/** Watch progress for all movies, synced from D1. */
export async function fetchProgress(): Promise<ProgressEntry[]> {
  try {
    const response = await fetch(`${API_BASE}/progress`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.data?.entries) return data.data.entries;
    }
  } catch {
    // fall through
  }
  return [];
}

/** Upsert watch progress in D1 (fire-and-forget). */
export async function saveProgressRemote(
  movieId: string,
  p: { versionId?: string; position: number; duration: number }
): Promise<void> {
  try {
    await fetch(`${API_BASE}/progress/${encodeURIComponent(movieId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(p),
    });
  } catch {
    // D1 unavailable — the caller's localStorage backup still applies
  }
}

/** Clear watch progress in D1 (fire-and-forget). */
export async function clearProgressRemote(movieId: string): Promise<void> {
  try {
    await fetch(`${API_BASE}/progress/${encodeURIComponent(movieId)}`, {
      method: 'DELETE',
    });
  } catch {
    // ignore
  }
}
