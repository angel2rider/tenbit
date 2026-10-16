import { useEffect, useMemo, useState, useCallback } from 'react';
import { motion } from 'framer-motion';
import { api } from '../api';
import type { MovieView, TvShowView } from '../types';
import { bustArtwork, formatBytes, formatResolution } from '../lib/format';
import { parseHash, updateUrlQueryParam } from '../lib/router';
import RemoteIngestModal from './RemoteIngestModal';
import { CloudDownloadIcon, FilmIcon, TvIcon, StarIcon } from './Icons';

export default function Movies({
  onOpen,
  onOpenShow,
}: {
  onOpen: (id: string) => void;
  onOpenShow?: (id: string) => void;
}) {
  const [movies, setMovies] = useState<MovieView[]>([]);
  const [shows, setShows] = useState<TvShowView[]>([]);
  const [activeTab, setActiveTab] = useState<'all' | 'movies' | 'shows'>(() => {
    const t = parseHash().params.tab;
    if (t === 'movies' || t === 'shows') return t;
    return 'all';
  });

  const handleTabChange = (t: 'all' | 'movies' | 'shows') => {
    setActiveTab(t);
    updateUrlQueryParam('tab', t === 'all' ? null : t);
  };
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Cache-busting key: every manifest publish bumps generated_at, so a
  // re-matched poster shows up on the next visit instead of the browser
  // serving the year-long-cached TMDb image.
  const [artVersion, setArtVersion] = useState<string>('');
  const [showIngestModal, setShowIngestModal] = useState(false);

  useEffect(() => {
    Promise.all([api.movies(), api.shows().catch(() => ({ shows: [], total: 0 }))])
      .then(([mRes, sRes]) => {
        setMovies(mRes.movies);
        setShows(sRes.shows || []);
        setArtVersion(mRes.manifest_generated_at ?? '');
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  const [itemToDelete, setItemToDelete] = useState<{
    type: 'movie' | 'show';
    id: string;
    title: string;
  } | null>(null);
  const [deleteStorage, setDeleteStorage] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [deleteMsg, setDeleteMsg] = useState<{ text: string; error?: boolean } | null>(null);

  const reloadLibrary = useCallback(() => {
    setLoading(true);
    Promise.all([api.movies(), api.shows().catch(() => ({ shows: [], total: 0 }))])
      .then(([mRes, sRes]) => {
        setMovies(mRes.movies);
        setShows(sRes.shows || []);
        setArtVersion(mRes.manifest_generated_at ?? Date.now().toString());
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  const handleDeleteConfirm = async () => {
    if (!itemToDelete) return;
    setDeleting(true);
    setDeleteMsg(null);
    try {
      if (itemToDelete.type === 'movie') {
        await api.deleteMovie(itemToDelete.id, deleteStorage);
      } else {
        await api.deleteShow(itemToDelete.id, deleteStorage);
      }
      setDeleteMsg({
        text: `✓ Successfully removed "${itemToDelete.title}" from library and storage.`,
      });
      setItemToDelete(null);
      reloadLibrary();
    } catch (e: any) {
      setDeleteMsg({
        text: `Failed to remove: ${e.message}`,
        error: true,
      });
    } finally {
      setDeleting(false);
    }
  };

  const filteredMovies = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return movies;
    return movies.filter(
      (m) =>
        m.title.toLowerCase().includes(q) ||
        m.year.toString().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.contentRating && m.contentRating.toLowerCase().includes(q))
    );
  }, [movies, query]);

  const filteredShows = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return shows;
    return shows.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.firstAirYear.toString().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        (s.contentRating && s.contentRating.toLowerCase().includes(q))
    );
  }, [shows, query]);

  const totalCount =
    activeTab === 'movies'
      ? filteredMovies.length
      : activeTab === 'shows'
      ? filteredShows.length
      : filteredMovies.length + filteredShows.length;

  if (loading) {
    return <p className="py-16 text-center text-warm-subtle">Loading library…</p>;
  }

  if (error) {
    return (
      <p className="rounded-2xl border border-red-400/20 bg-red-500/10 p-6 text-red-300">{error}</p>
    );
  }

  return (
    <div>
      {deleteMsg && (
        <div
          className={`mb-6 flex items-center justify-between rounded-2xl border p-4 text-sm font-medium ${
            deleteMsg.error
              ? 'border-red-400/30 bg-red-500/10 text-red-300'
              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
          }`}
        >
          <span>{deleteMsg.text}</span>
          <button
            onClick={() => setDeleteMsg(null)}
            className="text-xs opacity-70 hover:opacity-100"
          >
            ✕
          </button>
        </div>
      )}

      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-2xl text-warm">Library</h2>
          <p className="text-sm text-warm-subtle">
            {movies.length} films · {shows.length} series
          </p>
        </div>

        {/* Filter Tabs & Search */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex rounded-xl border border-warm-faint bg-black/30 p-1">
            <button
              onClick={() => handleTabChange('all')}
              className={`rounded-lg px-3 py-1 text-xs font-semibold transition-colors ${
                activeTab === 'all' ? 'bg-accent/20 text-accent-light' : 'text-warm-subtle hover:text-warm'
              }`}
            >
              All ({movies.length + shows.length})
            </button>
            <button
              onClick={() => handleTabChange('movies')}
              className={`rounded-lg px-3 py-1 text-xs font-semibold transition-colors ${
                activeTab === 'movies' ? 'bg-accent/20 text-accent-light' : 'text-warm-subtle hover:text-warm'
              }`}
            >
              Movies ({movies.length})
            </button>
            <button
              onClick={() => handleTabChange('shows')}
              className={`rounded-lg px-3 py-1 text-xs font-semibold transition-colors ${
                activeTab === 'shows' ? 'bg-accent/20 text-accent-light' : 'text-warm-subtle hover:text-warm'
              }`}
            >
              TV Shows ({shows.length})
            </button>
          </div>

          <input
            className="input max-w-xs"
            placeholder="Search title, year, id…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />

          <button
            onClick={() => setShowIngestModal(true)}
            className="flex items-center gap-2 rounded-xl border border-accent/40 bg-accent/15 px-3.5 py-2 text-xs font-semibold text-accent-light shadow-sm transition-all hover:bg-accent/25 active:scale-95"
            title="Ingest media files or season archives directly from the cloud using GitHub Actions runners"
          >
            <CloudDownloadIcon className="h-4 w-4" />
            <span>Remote Ingest</span>
          </button>
        </div>
      </div>

      {totalCount === 0 ? (
        <p className="py-16 text-center text-warm-subtle">No entries match “{query}”.</p>
      ) : (
        <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {/* Movies */}
          {(activeTab === 'all' || activeTab === 'movies') &&
            filteredMovies.map((m, i) => (
              <motion.div
                key={`m-${m.id}`}
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.35, delay: Math.min(i * 0.02, 0.4) }}
                className="group relative overflow-hidden rounded-2xl border border-warm-faint bg-surface-300 text-left transition-all duration-300 hover:-translate-y-1 hover:border-accent/40 hover:shadow-[0_12px_40px_rgba(0,0,0,0.5)]"
              >
                {/* Poster */}
                <div
                  onClick={() => onOpen(m.id)}
                  className="relative aspect-[2/3] w-full cursor-pointer overflow-hidden bg-surface-400"
                >
                  {m.poster || m.tmdbPosterUrl ? (
                    <img
                      src={bustArtwork(m.poster || m.tmdbPosterUrl, artVersion)}
                      alt={m.title}
                      loading="lazy"
                      className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center bg-gradient-to-br from-surface-300 to-surface-500">
                      <FilmIcon className="h-10 w-10 text-warm-subtle/40" />
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent" />
                  {/* Override badge */}
                  {m.overridden && (
                    <span className="absolute right-2 top-2 rounded-full border border-accent/50 bg-black/70 px-2 py-0.5 text-[10px] font-bold text-accent-light backdrop-blur">
                      ✎ edited
                    </span>
                  )}
                  {m.hidden && (
                    <span className="absolute left-2 top-2 rounded-full border border-red-400/40 bg-black/70 px-2 py-0.5 text-[10px] font-bold text-red-300 backdrop-blur">
                      hidden
                    </span>
                  )}

                  {/* Delete Button (appears on card hover) */}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setItemToDelete({ type: 'movie', id: m.id, title: m.title });
                    }}
                    title="Delete movie from library & storage"
                    className="absolute right-2 bottom-2 z-10 flex h-7 w-7 items-center justify-center rounded-full bg-red-600/80 text-white opacity-0 backdrop-blur transition-all duration-200 hover:scale-110 hover:bg-red-600 group-hover:opacity-100"
                  >
                    <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                    </svg>
                  </button>
                </div>
                {/* Info */}
                <div onClick={() => onOpen(m.id)} className="cursor-pointer p-3">
                  <p className="truncate text-sm font-semibold text-warm">{m.title}</p>
                  <p className="mt-0.5 text-xs text-warm-subtle flex items-center gap-1">
                    <span>
                      {m.year > 0 ? `${m.year} · ` : ''}
                      {formatResolution(m.resolution)}
                    </span>
                    {m.rating ? (
                      <span className="inline-flex items-center gap-0.5 text-amber-400">
                        <span>·</span>
                        <StarIcon className="h-3 w-3 inline fill-amber-400" />
                        <span>{m.rating.toFixed(1)}</span>
                      </span>
                    ) : null}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {m.contentRating && (
                      <span className="chip !text-[9px] !border-amber-500/30 !bg-amber-500/10 !text-amber-300 font-semibold whitespace-nowrap shrink-0">
                        {m.contentRating}
                      </span>
                    )}
                    {m.badges.slice(0, 3).map((b) => (
                      <span key={b} className="chip !text-[9px]">
                        {b}
                      </span>
                    ))}
                    {m.versions.length > 1 && (
                      <span className="chip !text-[9px]">{m.versions.length} versions</span>
                    )}
                  </div>
                  <p className="mt-1.5 truncate font-mono text-[9.5px] text-warm-subtle/60">
                    {formatBytes(m.fileSize)}
                  </p>
                </div>
              </motion.div>
            ))}

          {/* TV Shows */}
          {(activeTab === 'all' || activeTab === 'shows') &&
            filteredShows.map((s, i) => {
              const epCount = (s.seasons || []).reduce((acc, sn) => acc + (sn.episodes || []).length, 0);
              return (
                <motion.div
                  key={`s-${s.id}`}
                  initial={{ opacity: 0, y: 16 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.35, delay: Math.min((movies.length + i) * 0.02, 0.4) }}
                  className="group relative overflow-hidden rounded-2xl border border-warm-faint bg-surface-300 text-left transition-all duration-300 hover:-translate-y-1 hover:border-accent/40 hover:shadow-[0_12px_40px_rgba(0,0,0,0.5)]"
                >
                  {/* Poster */}
                  <div
                    onClick={() => onOpenShow?.(s.id)}
                    className="relative aspect-[2/3] w-full cursor-pointer overflow-hidden bg-surface-400"
                  >
                    {s.poster || s.tmdbPosterUrl ? (
                      <img
                        src={bustArtwork(s.poster || s.tmdbPosterUrl, artVersion)}
                        alt={s.title}
                        loading="lazy"
                        className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                      />
                    ) : (
                      <div className="flex h-full items-center justify-center bg-gradient-to-br from-surface-300 to-surface-500">
                        <TvIcon className="h-10 w-10 text-warm-subtle/40" />
                      </div>
                    )}
                    <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent" />
                    <span className="absolute left-2 top-2 rounded-full border border-purple-400/40 bg-black/70 px-2 py-0.5 text-[10px] font-bold text-purple-300 backdrop-blur">
                      TV Series
                    </span>
                    {s.overridden && (
                      <span className="absolute right-2 top-2 rounded-full border border-accent/50 bg-black/70 px-2 py-0.5 text-[10px] font-bold text-accent-light backdrop-blur">
                        ✎ edited
                      </span>
                    )}
                    {s.hidden && (
                      <span className="absolute left-2 top-2 rounded-full border border-red-400/40 bg-black/70 px-2 py-0.5 text-[10px] font-bold text-red-300 backdrop-blur">
                        hidden
                      </span>
                    )}

                    {/* Delete Button (appears on card hover) */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setItemToDelete({ type: 'show', id: s.id, title: s.title });
                      }}
                      title="Delete TV show from library & storage"
                      className="absolute right-2 bottom-2 z-10 flex h-7 w-7 items-center justify-center rounded-full bg-red-600/80 text-white opacity-0 backdrop-blur transition-all duration-200 hover:scale-110 hover:bg-red-600 group-hover:opacity-100"
                    >
                      <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </button>
                  </div>
                  {/* Info */}
                  <div onClick={() => onOpenShow?.(s.id)} className="cursor-pointer p-3">
                    <p className="truncate text-sm font-semibold text-warm">{s.title}</p>
                    <p className="mt-0.5 text-xs text-warm-subtle flex items-center gap-1">
                      <span>
                        {s.firstAirYear > 0 ? `${s.firstAirYear} · ` : ''}
                        {s.seasons.length} Season{s.seasons.length === 1 ? '' : 's'}
                      </span>
                      {s.rating ? (
                        <span className="inline-flex items-center gap-0.5 text-amber-400">
                          <span>·</span>
                          <StarIcon className="h-3 w-3 inline fill-amber-400" />
                          <span>{s.rating.toFixed(1)}</span>
                        </span>
                      ) : null}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1">
                      <span className="chip !text-[9px] !bg-purple-500/10 !text-purple-300 !border-purple-500/20">
                        {epCount} Episodes
                      </span>
                      {s.contentRating && (
                        <span className="chip !text-[9px] !border-amber-500/30 !bg-amber-500/10 !text-amber-300 font-semibold whitespace-nowrap shrink-0">
                          {s.contentRating}
                        </span>
                      )}
                      {s.badges.slice(0, 2).map((b) => (
                        <span key={b} className="chip !text-[9px]">
                          {b}
                        </span>
                      ))}
                    </div>
                  </div>
                </motion.div>
              );
            })}
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {itemToDelete && (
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
                <h3 className="font-display text-lg font-bold text-warm">
                  Delete {itemToDelete.type === 'movie' ? 'Movie' : 'TV Series'}
                </h3>
                <p className="text-xs text-warm-subtle">{itemToDelete.title}</p>
              </div>
            </div>

            <p className="mt-4 text-sm leading-relaxed text-warm/80">
              Are you sure you want to remove <span className="font-semibold text-warm">"{itemToDelete.title}"</span>? This will remove all catalog entries from Cloudflare D1 SQL, Cloudflare KV, and your live website in real-time.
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
                Permanently removes the video files from bucket <code className="text-accent-light">sacreblue/tenbit-bkp</code>.
              </span>
            </label>

            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setItemToDelete(null)}
                className="btn-secondary text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={handleDeleteConfirm}
                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white shadow-lg shadow-red-600/30 transition-all hover:bg-red-500 disabled:opacity-50"
              >
                {deleting ? 'Deleting…' : 'Permanently Delete'}
              </button>
            </div>
          </motion.div>
        </div>
      )}

      {/* Remote Ingest Modal */}
      <RemoteIngestModal
        isOpen={showIngestModal}
        onClose={() => setShowIngestModal(false)}
        onSuccess={reloadLibrary}
      />
    </div>
  );
}
