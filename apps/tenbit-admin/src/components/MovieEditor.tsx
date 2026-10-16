import { useCallback, useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { api, ApiError } from '../api';
import type { MovieView, TmdbSearchHit, TrailersResponse } from '../api';
import { bustArtwork, formatBytes, formatDuration } from '../lib/format';
import CookiesModal from './CookiesModal';
import {
  FilmIcon,
  StarIcon,
  EyeIcon,
  EyeSlashIcon,
  ArrowPathIcon,
  ScissorsIcon,
  CloudDownloadIcon,
  KeyIcon,
} from './Icons';

interface LocalDraft {
  title: string;
  year: string;
  overview: string;
  genres: string;
  rating: string;
  contentRating: string;
  badges: string;
  poster: string;
  backdrop: string;
}

export default function MovieEditor({
  movieId,
  onBack,
  onSaved,
}: {
  movieId: string;
  onBack: () => void;
  onSaved: () => Promise<void>;
}) {
  const [movie, setMovie] = useState<MovieView | null>(null);
  const [draft, setDraft] = useState<LocalDraft | null>(null);
  const [overridden, setOverridden] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [noMerge, setNoMerge] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState('');
  // Cache-busting key — bumped on every (re)load so a rematch or artwork
  // edit shows the new image immediately instead of the browser serving the
  // year-long-cached TMDb poster.
  const [artVersion, setArtVersion] = useState(Date.now().toString());

  // TMDb rematch state
  const [searchQ, setSearchQ] = useState('');
  const [searchYear, setSearchYear] = useState('');
  const [searchResults, setSearchResults] = useState<TmdbSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  // Trailers
  const [trailers, setTrailers] = useState<TrailersResponse | null>(null);
  // Fetch trailer from YouTube
  const [trailerUrl, setTrailerUrl] = useState('');
  const [trailerFetching, setTrailerFetching] = useState(false);
  const [trailerFetchMsg, setTrailerFetchMsg] = useState('');
  const [showCookiesModal, setShowCookiesModal] = useState(false);

  // Delete State
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleteStorage, setDeleteStorage] = useState(true);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const m = await api.movie(movieId);
      setMovie(m);
      setOverridden(m.overridden);
      setHidden(m.hidden);
      setNoMerge(!!m.noMerge);
      setDraft({
        title: m.title,
        year: m.year > 0 ? String(m.year) : '',
        overview: m.overview ?? '',
        genres: (m.genres ?? []).join(', '),
        rating: m.rating ? String(m.rating) : '',
        contentRating: m.contentRating ?? '',
        badges: (m.badges ?? []).join(', '),
        poster: m.poster ?? '',
        backdrop: m.backdrop ?? '',
      });
      setArtVersion(Date.now().toString());
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [movieId]);

  useEffect(() => {
    load();
  }, [load]);

  // Load trailer data once
  useEffect(() => {
    api
      .trailers()
      .then(setTrailers)
      .catch(() => {});
  }, []);

  const patch = async (p: Record<string, unknown>) => {
    await api.patchMovie(movieId, p);
    setOverridden(true);
    setFlash('Saved — updating live site…');
    setTimeout(() => setFlash(''), 3000);
    onSaved();
    // Confirm the live site was actually updated (synchronous publish — no
    // sync needed). The background publish from the save usually beats us,
    // so this doubles as a guaranteed republish + explicit confirmation.
    try {
      await api.publish();
      setFlash('✓ Published to live site — no sync needed');
    } catch (e) {
      setFlash(e instanceof ApiError ? `⚠ Saved, but publish failed: ${e.message}` : '⚠ Saved, but publish failed');
    }
    setTimeout(() => setFlash(''), 4000);
  };

  const doSearch = async () => {
    if (!searchQ.trim()) return;
    setSearching(true);
    try {
      const res = await api.tmdbSearch(searchQ.trim(), searchYear ? parseInt(searchYear, 10) : undefined);
      setSearchResults(res.results);
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
    } finally {
      setSearching(false);
    }
  };

  const doRematch = async (hit: TmdbSearchHit) => {
    try {
      const res = await api.tmdbRematch(movieId, hit.id);
      setFlash(res.message);
      setTimeout(() => setFlash(''), 2500);
      await load();
    } catch (e) {
      if (e instanceof ApiError) setError(e.message);
    }
  };

  const saveDraft = async () => {
    if (!draft) return;
    // Empty artwork field = clear the override so the TMDb value wins again.
    await patch({
      title: draft.title || undefined,
      year: draft.year ? parseInt(draft.year, 10) : undefined,
      overview: draft.overview || undefined,
      genres: draft.genres
        ? draft.genres.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined,
      rating: draft.rating ? parseFloat(draft.rating) : undefined,
      contentRating: draft.contentRating.trim(),
      badges: draft.badges
        ? draft.badges.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined,
      poster: draft.poster.trim() || '',
      backdrop: draft.backdrop.trim() || '',
    });
  };

  /** Restore artwork from the current TMDb match (clears the poster/backdrop overrides). */
  const restoreArtwork = async () => {
    if (!movie) return;
    await patch({ poster: '', backdrop: '' });
    await load();
  };

  const toggleHidden = async () => {
    const next = !hidden;
    setHidden(next);
    await patch({ hidden: next });
  };

  const toggleNoMerge = async () => {
    const next = !noMerge;
    if (next) {
      await api.splitMovie(movieId);
    } else {
      await api.patchMovie(movieId, { noMerge: false });
    }
    setOverridden(true);
    setFlash(next ? 'Marked no-merge (split on next sync)' : 'Merge allowed again');
    setTimeout(() => setFlash(''), 2500);
    await load();
  };

  const resetOverride = async () => {
    await api.deleteMovieOverride(movieId);
    setOverridden(false);
    setHidden(false);
    setNoMerge(false);
    setFlash('Overrides cleared');
    setTimeout(() => setFlash(''), 2000);
    await load();
  };

  const saveVersion = async (stream: string, edit: { label?: string; hidden?: boolean }) => {
    await api.versionEdit(movieId, stream, edit);
    setFlash('Version updated ✓');
    setTimeout(() => setFlash(''), 1800);
    await load();
  };

  if (loading) {
    return <p className="py-16 text-center text-warm-subtle">Loading…</p>;
  }

  if (!movie || !draft) {
    return (
      <div className="py-16 text-center">
        <p className="text-warm-subtle">Movie not found.</p>
        <button className="btn-ghost mt-4" onClick={onBack}>
          ← Back to library
        </button>
      </div>
    );
  }

  const currentTrailerOverride = trailers?.overrides?.[movieId] ?? movie.trailer ?? null;

  /** Fetch a trailer from YouTube for THIS movie — the CLI knows the movie
   *  from the editor, so only the URL is needed. Runs as a background command
   *  (progress streams to the Dashboard console); this just reports it started. */
  const doFetchTrailer = async () => {
    const url = trailerUrl.trim();
    if (!url || !movie || trailerFetching) return;
    setTrailerFetching(true);
    setTrailerFetchMsg('');
    try {
      await api.run('trailer fetch', { url, target: movie.id });
      setTrailerFetchMsg(
        '✓ Fetch started — watch progress in the Dashboard console. Run Sync afterwards to publish it.'
      );
      setTrailerUrl('');
    } catch (e) {
      setTrailerFetchMsg(e instanceof ApiError ? `⚠ ${e.message}` : '⚠ Fetch failed to start');
    } finally {
      setTrailerFetching(false);
    }
  };

  return (
    <div>
      {/* Header */}
      <div className="mb-6 flex flex-wrap items-center gap-4">
        <button className="btn-ghost" onClick={onBack}>
          ← Library
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-display text-2xl text-warm">{movie.title}</h2>
          <p className="truncate font-mono text-[11px] text-warm-subtle">{movie.id}</p>
        </div>
        {flash && (
          <motion.span
            key={flash}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            className="rounded-full border border-emerald-400/30 bg-emerald-500/10 px-3 py-1 text-xs text-emerald-300"
          >
            {flash}
          </motion.span>
        )}
        {overridden && <span className="chip">✎ edited</span>}
      </div>

      {error && (
        <p className="mb-6 rounded-2xl border border-red-400/20 bg-red-500/10 p-4 text-sm text-red-300">
          {error}
        </p>
      )}

      <div className="grid gap-6 lg:grid-cols-[280px_1fr]">
        {/* Poster column */}
        <div className="space-y-4">
          <div className="card overflow-hidden">
            <div className="relative aspect-[2/3] w-full bg-surface-400">
              {movie.poster || movie.tmdbPosterUrl ? (
                <img
                  src={bustArtwork(movie.poster || movie.tmdbPosterUrl, artVersion)}
                  alt={movie.title}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full items-center justify-center text-warm-subtle/40">
                  <FilmIcon className="h-16 w-16" />
                </div>
              )}
            </div>
            <div className="p-4">
              <div className="flex flex-wrap gap-1.5 items-center">
                {movie.badges.map((b) => (
                  <span key={b} className="chip">
                    {b}
                  </span>
                ))}
                {movie.contentRating && (
                  <span className="chip !border-amber-500/30 !bg-amber-500/10 !text-amber-300 font-semibold">
                    {movie.contentRating}
                  </span>
                )}
              </div>
              {movie.rating ? (
                <p className="mt-3 text-sm text-warm flex items-center gap-1.5">
                  <StarIcon className="h-4 w-4 text-amber-400 fill-amber-400" />
                  <span>{movie.rating.toFixed(1)}</span>
                  <span className="text-warm-subtle">TMDb</span>
                </p>
              ) : null}
            </div>
          </div>

          {/* Danger zone */}
          <div className="card p-4">
            <p className="mb-3 text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">
              Library flags
            </p>
            <div className="space-y-2">
              <button
                className={`w-full rounded-xl border px-4 py-2 text-sm flex items-center justify-center gap-2 transition-all duration-300 ${
                  hidden
                    ? 'border-red-400/40 bg-red-500/15 text-red-300'
                    : 'border-warm-faint bg-white/[0.03] text-warm hover:bg-white/[0.07]'
                }`}
                onClick={toggleHidden}
              >
                {hidden ? (
                  <>
                    <EyeIcon className="h-4 w-4" />
                    <span>Un-hide from library</span>
                  </>
                ) : (
                  <>
                    <EyeSlashIcon className="h-4 w-4" />
                    <span>Hide from library</span>
                  </>
                )}
              </button>
              <button
                className={`w-full rounded-xl border px-4 py-2 text-sm flex items-center justify-center gap-2 transition-all duration-300 ${
                  noMerge
                    ? 'border-accent/50 bg-accent/15 text-accent-light'
                    : 'border-warm-faint bg-white/[0.03] text-warm hover:bg-white/[0.07]'
                }`}
                onClick={toggleNoMerge}
              >
                {noMerge ? (
                  <>
                    <ArrowPathIcon className="h-4 w-4" />
                    <span>Allow merging again</span>
                  </>
                ) : (
                  <>
                    <ScissorsIcon className="h-4 w-4" />
                    <span>Split (no-merge)</span>
                  </>
                )}
              </button>
              {overridden && (
                <button
                  className="w-full rounded-xl border border-warm-faint bg-white/[0.03] px-4 py-2 text-sm text-red-300 transition-all hover:bg-red-500/10"
                  onClick={resetOverride}
                >
                  ↺ Reset to auto-detected
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Main column */}
        <div className="space-y-6">
          {/* Metadata form */}
          <div className="card p-6">
            <h3 className="mb-4 font-display text-lg text-warm">Metadata</h3>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="md:col-span-2">
                <label className="label">Title</label>
                <input
                  className="input"
                  value={draft.title}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                />
              </div>
              <div>
                <label className="label">Year</label>
                <input
                  className="input"
                  value={draft.year}
                  onChange={(e) => setDraft({ ...draft, year: e.target.value })}
                  placeholder="2014"
                />
              </div>
              <div>
                <label className="label">Rating (0–10)</label>
                <input
                  className="input"
                  value={draft.rating}
                  onChange={(e) => setDraft({ ...draft, rating: e.target.value })}
                  placeholder="8.4"
                />
              </div>
              <div>
                <label className="label">Age Rating (MPA)</label>
                <input
                  className="input"
                  value={draft.contentRating}
                  onChange={(e) => setDraft({ ...draft, contentRating: e.target.value })}
                  placeholder="G, PG, PG-13, R, NC-17, NR"
                />
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {['G', 'PG', 'PG-13', 'R', 'NC-17', 'NR'].map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setDraft({ ...draft, contentRating: r })}
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold transition-colors ${
                        draft.contentRating === r
                          ? 'border border-accent/50 bg-accent/30 text-accent-light'
                          : 'border border-warm-faint bg-white/[0.04] text-warm-subtle hover:text-warm'
                      }`}
                    >
                      {r}
                    </button>
                  ))}
                </div>
              </div>
              <div className="md:col-span-2">
                <label className="label">Overview</label>
                <textarea
                  className="input min-h-[90px] resize-y"
                  value={draft.overview}
                  onChange={(e) => setDraft({ ...draft, overview: e.target.value })}
                />
              </div>
              <div>
                <label className="label">Genres (comma separated)</label>
                <input
                  className="input"
                  value={draft.genres}
                  onChange={(e) => setDraft({ ...draft, genres: e.target.value })}
                  placeholder="Sci-Fi, Drama"
                />
              </div>
              <div>
                <label className="label">Badges (comma separated)</label>
                <input
                  className="input"
                  value={draft.badges}
                  onChange={(e) => setDraft({ ...draft, badges: e.target.value })}
                  placeholder="4K, HDR, Atmos"
                />
              </div>
            </div>
            <button className="btn-primary mt-5" onClick={saveDraft}>
              Save metadata
            </button>
            <p className="mt-3 text-xs text-warm-subtle">
              Saved corrections live in <code className="text-accent-light">overrides.json</code> and win over auto-detected data on every sync.
            </p>
          </div>

          {/* Artwork */}
          <div className="card p-6">
            <h3 className="mb-1 font-display text-lg text-warm">Artwork</h3>
            <p className="mb-4 text-xs text-warm-subtle">
              Poster and backdrop URLs. Clear a field and save to restore the value from the
              current TMDb match.
            </p>
            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <label className="label">Poster URL</label>
                <input
                  className="input"
                  value={draft.poster}
                  onChange={(e) => setDraft({ ...draft, poster: e.target.value })}
                  placeholder="https://image.tmdb.org/t/p/w500/…"
                />
                {draft.poster && (
                  <img
                    src={bustArtwork(draft.poster, artVersion)}
                    alt="poster preview"
                    className="mt-2 h-44 w-full rounded-xl object-cover"
                  />
                )}
              </div>
              <div>
                <label className="label">Backdrop URL</label>
                <input
                  className="input"
                  value={draft.backdrop}
                  onChange={(e) => setDraft({ ...draft, backdrop: e.target.value })}
                  placeholder="https://image.tmdb.org/t/p/w1280/…"
                />
                {draft.backdrop && (
                  <img
                    src={bustArtwork(draft.backdrop, artVersion)}
                    alt="backdrop preview"
                    className="mt-2 h-44 w-full rounded-xl object-cover"
                  />
                )}
              </div>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <button className="btn-primary" onClick={saveDraft}>
                Save artwork
              </button>
              <button className="btn-ghost" onClick={restoreArtwork}>
                ↺ Restore from TMDb
              </button>
            </div>
          </div>

          {/* TMDb rematch */}
          <div className="card p-6">
            <h3 className="mb-1 font-display text-lg text-warm">Fix TMDb match</h3>
            <p className="mb-4 text-xs text-warm-subtle">
              Current match: {movie.tmdbId ? `TMDb #${movie.tmdbId}` : 'none'}. Search by title — or paste a
              TMDb ID (e.g. <span className="font-mono text-accent-light">859987</span>) to fetch that exact film.
            </p>
            <div className="flex gap-2">
              <input
                className="input"
                placeholder="Search title or TMDb ID…"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && doSearch()}
              />
              <input
                className="input w-24"
                placeholder="Year"
                value={searchYear}
                onChange={(e) => setSearchYear(e.target.value)}
              />
              <button className="btn-primary shrink-0" onClick={doSearch} disabled={searching || !searchQ.trim()}>
                {searching ? '…' : 'Search'}
              </button>
            </div>
            {searchResults.length > 0 && (
              <div className="mt-4 space-y-2">
                {searchResults.map((hit) => (
                  <div
                    key={hit.id}
                    className="flex items-center gap-3 rounded-xl border border-warm-faint bg-surface-400/60 p-3 transition-all duration-300 hover:border-accent/40"
                  >
                    {hit.poster ? (
                      <img src={hit.poster} alt="" className="h-16 w-11 shrink-0 rounded-lg object-cover" />
                    ) : (
                      <div className="flex h-16 w-11 shrink-0 items-center justify-center rounded-lg bg-surface-300 text-warm-subtle/50">
                        <FilmIcon className="h-5 w-5" />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-warm">
                        {hit.title} {hit.year ? `(${hit.year})` : ''}
                      </p>
                      <p className="line-clamp-2 text-xs text-warm-subtle">{hit.overview}</p>
                    </div>
                    {hit.rating ? (
                      <span className="shrink-0 text-xs text-amber-400 flex items-center gap-1">
                        <StarIcon className="h-3 w-3 fill-amber-400" />
                        <span>{hit.rating.toFixed(1)}</span>
                      </span>
                    ) : null}
                    <button className="btn-primary shrink-0 !py-1.5 text-xs" onClick={() => doRematch(hit)}>
                      Use
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Trailer */}
          <div className="card p-6">
            <h3 className="mb-1 font-display text-lg text-warm">Trailer</h3>
            <p className="mb-4 text-xs text-warm-subtle">
              Current: <span className="font-mono text-accent-light">{currentTrailerOverride ?? 'none'}</span>
              {' · '}Expected name: <span className="font-mono">{movie ? `trailers/${slug(movie.title)}.mp4` : ''}</span>
            </p>

            {/* Fetch from YouTube — downloads, uploads as trailers/<slug>.mp4, no manual steps */}
            <div className="mb-4 rounded-xl border border-warm-faint bg-white/[0.03] p-4">
              <p className="mb-2 text-xs text-warm/85 flex items-center gap-1.5">
                <CloudDownloadIcon className="h-4 w-4 text-accent-light" />
                <span className="font-semibold text-accent-light">Fetch from YouTube</span> — paste a trailer
                URL and it's downloaded (max 1080p, mp4), uploaded as{' '}
                <span className="font-mono text-accent-light">
                  trailers/{movie ? slug(movie.title) : ''}.mp4
                </span>{' '}
                and the temp file is deleted. No renaming needed.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  className="input min-w-[220px] flex-1"
                  placeholder="https://www.youtube.com/watch?v=…"
                  value={trailerUrl}
                  onChange={(e) => setTrailerUrl(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && doFetchTrailer()}
                  disabled={trailerFetching}
                />
                <button
                  className="btn-primary flex items-center gap-1.5"
                  onClick={doFetchTrailer}
                  disabled={trailerFetching || !trailerUrl.trim()}
                >
                  <CloudDownloadIcon className="h-4 w-4" />
                  <span>{trailerFetching ? 'Fetching…' : 'Fetch'}</span>
                </button>
                <button
                  type="button"
                  className="flex items-center gap-1.5 rounded-xl border border-warm-faint bg-white/[0.04] px-3 py-2 text-xs font-medium text-warm-subtle hover:bg-white/[0.08] hover:text-warm transition-all"
                  onClick={() => setShowCookiesModal(true)}
                  title="Update YouTube cookies for yt-dlp trailer downloads"
                >
                  <KeyIcon className="h-3.5 w-3.5" />
                  <span>Cookies</span>
                </button>
              </div>
              {trailerFetchMsg && (
                <p className="mt-2 text-xs text-accent-light">{trailerFetchMsg}</p>
              )}
            </div>

            {trailers && trailers.available.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {trailers.available.map((t) => (
                  <button
                    key={t}
                    className={`rounded-xl border px-3 py-1.5 text-xs transition-all duration-300 ${
                      t === currentTrailerOverride
                        ? 'border-accent/60 bg-accent/15 text-accent-light'
                        : 'border-warm-faint bg-white/[0.03] text-warm hover:bg-white/[0.07]'
                    }`}
                    onClick={() => api.assignTrailer(movieId, t).then(() => { setFlash('Trailer assigned ✓'); setTimeout(() => setFlash(''), 1800); load(); })}
                  >
                    {t.replace('trailers/', '')}
                  </button>
                ))}
              </div>
            )}
            {(!trailers || trailers.available.length === 0) && (
              <p className="text-sm text-warm-subtle">
                No trailer files found in the bucket (needs HF_TOKEN on the server). Upload as{' '}
                <span className="font-mono text-accent-light">
                  trailers/{movie ? slug(movie.title) : ''}.mp4
                </span>
              </p>
            )}
          </div>

          {/* Versions */}
          <div className="card p-6">
            <h3 className="mb-4 font-display text-lg text-warm">
              Versions <span className="text-sm text-warm-subtle">({movie.versions.length})</span>
            </h3>
            <div className="space-y-3">
              {movie.versions.map((v) => (
                <VersionRow key={v.stream} version={v} onSave={saveVersion} />
              ))}
            </div>

            {movie.versions.length === 0 && (
              <p className="text-sm text-warm-subtle">No versions found.</p>
            )}
          </div>

          {/* Technical info */}
          <div className="card p-6">
            <h3 className="mb-4 font-display text-lg text-warm">Technical</h3>
            <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
              <Tech label="Runtime" value={formatDuration(movie.duration)} />
              <Tech label="Resolution" value={movie.resolution} />
              <Tech label="Codec" value={movie.codec} />
              <Tech label="HDR" value={movie.hdr ? 'Yes' : 'No'} />
              <Tech label="Dolby Vision" value={movie.dolbyVision ? 'Yes' : 'No'} />
              <Tech label="Size" value={formatBytes(movie.fileSize)} />
              <Tech label="FPS" value={movie.fps ? movie.fps.toFixed(2) : '—'} />
              <Tech label="Container" value={movie.container} />
            </div>
            <div className="mt-4 grid gap-3 md:grid-cols-2">
              <div>
                <p className="mb-1 text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">
                  Audio tracks
                </p>
                {movie.audioTracks.length === 0 && <p className="text-xs text-warm-subtle">—</p>}
                {movie.audioTracks.map((a, i) => (
                  <p key={i} className="truncate font-mono text-[11px] text-warm/80">
                    {a.codec} · {a.language} · {a.channels}ch
                  </p>
                ))}
              </div>
              <div>
                <p className="mb-1 text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">
                  Subtitles
                </p>
                {movie.subtitleTracks.length === 0 && <p className="text-xs text-warm-subtle">—</p>}
                {movie.subtitleTracks.map((s, i) => (
                  <p key={i} className="truncate font-mono text-[11px] text-warm/80">
                    {s.language} · {s.codec}
                  </p>
                ))}
              </div>
            </div>
          </div>

          {/* Danger Zone */}
          <div className="rounded-2xl border border-red-500/30 bg-red-950/20 p-6 backdrop-blur">
            <h3 className="font-display text-lg font-bold text-red-400">Danger Zone</h3>
            <p className="mt-1 text-xs text-warm-subtle">
              Permanently delete this movie from your catalog, Cloudflare databases, and live website.
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="text-sm font-semibold text-warm">Delete Movie</p>
                <p className="text-xs text-warm-subtle">Optionally deletes media file from Hugging Face storage</p>
              </div>
              <button
                type="button"
                onClick={() => setDeleteModalOpen(true)}
                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white shadow-lg shadow-red-600/30 transition-all hover:bg-red-500"
              >
                Delete Movie…
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Delete Confirmation Modal */}
      {deleteModalOpen && movie && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="w-full max-w-md rounded-2xl border border-red-500/30 bg-surface-200 p-6 shadow-2xl"
          >
            <div className="flex items-center gap-3 text-red-400">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-red-500/20">
                <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </div>
              <div>
                <h3 className="font-display text-lg font-bold text-warm">Delete Movie</h3>
                <p className="text-xs text-warm-subtle">{movie.title}</p>
              </div>
            </div>

            <p className="mt-4 text-sm leading-relaxed text-warm/80">
              Are you sure you want to delete <span className="font-semibold text-warm">"{movie.title}"</span>? This will permanently remove it from Cloudflare D1 SQL, Cloudflare KV, and your live website in real-time.
            </p>

            <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl border border-warm-faint bg-black/40 p-3">
              <input
                type="checkbox"
                checked={deleteStorage}
                onChange={(e) => setDeleteStorage(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded accent-red-500"
              />
              <span className="text-xs leading-tight text-warm-subtle">
                <strong className="text-warm">Also delete media files from Hugging Face storage</strong>
                <br />
                Permanently removes video file from bucket <code className="text-accent-light">sacreblue/tenbit-bkp</code>.
              </span>
            </label>

            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteModalOpen(false)}
                className="btn-secondary text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={async () => {
                  setDeleting(true);
                  try {
                    await api.deleteMovie(movie.id, deleteStorage);
                    await onSaved();
                    onBack();
                  } catch (e: any) {
                    setError(`Failed to delete: ${e.message}`);
                    setDeleteModalOpen(false);
                  } finally {
                    setDeleting(false);
                  }
                }}
                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white shadow-lg shadow-red-600/30 transition-all hover:bg-red-500 disabled:opacity-50"
              >
                {deleting ? 'Deleting…' : 'Permanently Delete'}
              </button>
            </div>
          </motion.div>
        </div>
      )}

      {/* YouTube Cookies Modal for yt-dlp */}
      <CookiesModal
        isOpen={showCookiesModal}
        onClose={() => setShowCookiesModal(false)}
      />
    </div>
  );
}

function VersionRow({
  version,
  onSave,
}: {
  version: MovieView['versions'][number];
  onSave: (stream: string, edit: { label?: string; hidden?: boolean }) => Promise<void>;
}) {
  const [label, setLabel] = useState(version.label);
  const [saving, setSaving] = useState(false);
  const isHidden = version.id.endsWith('-hidden');

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-warm-faint bg-surface-400/60 p-3">
      <div className="min-w-0 flex-1">
        <input
          className="input !py-1.5 text-sm"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        <p className="mt-1 truncate font-mono text-[10px] text-warm-subtle">{version.stream}</p>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {version.badges.map((b) => (
          <span key={b} className="chip !text-[9px]">
            {b}
          </span>
        ))}
      </div>
      <span className="text-xs text-warm-subtle">{version.resolution}</span>
      <button
        className={`rounded-xl border px-3 py-1.5 text-xs transition-all ${
          isHidden
            ? 'border-accent/50 bg-accent/15 text-accent-light'
            : 'border-warm-faint bg-white/[0.03] text-warm hover:bg-white/[0.07]'
        }`}
        onClick={() => {
          onSave(version.stream, { hidden: !isHidden });
        }}
      >
        {isHidden ? 'Show' : 'Hide'}
      </button>
      <button
        className="btn-primary !py-1.5 text-xs"
        disabled={saving || label === version.label}
        onClick={async () => {
          setSaving(true);
          await onSave(version.stream, { label });
          setSaving(false);
        }}
      >
        Save
      </button>
    </div>
  );
}

function Tech({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-[10px] font-semibold uppercase tracking-widest text-warm-subtle">{label}</p>
      <p className="mt-0.5 text-sm text-warm">{value || '—'}</p>
    </div>
  );
}

function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
