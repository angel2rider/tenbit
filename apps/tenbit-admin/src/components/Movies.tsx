import { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { api } from '../api';
import type { MovieView, TvShowView } from '../types';
import { bustArtwork, formatBytes, formatResolution } from '../lib/format';

export default function Movies({
  onOpen,
  onOpenShow,
}: {
  onOpen: (id: string) => void;
  onOpenShow?: (id: string) => void;
}) {
  const [movies, setMovies] = useState<MovieView[]>([]);
  const [shows, setShows] = useState<TvShowView[]>([]);
  const [activeTab, setActiveTab] = useState<'all' | 'movies' | 'shows'>('all');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Cache-busting key: every manifest publish bumps generated_at, so a
  // re-matched poster shows up on the next visit instead of the browser
  // serving the year-long-cached TMDb image.
  const [artVersion, setArtVersion] = useState<string>('');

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

  const filteredMovies = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return movies;
    return movies.filter(
      (m) =>
        m.title.toLowerCase().includes(q) ||
        m.year.toString().includes(q) ||
        m.id.toLowerCase().includes(q)
    );
  }, [movies, query]);

  const filteredShows = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return shows;
    return shows.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.firstAirYear.toString().includes(q) ||
        s.id.toLowerCase().includes(q)
    );
  }, [shows, query]);

  if (loading) {
    return <p className="py-16 text-center text-warm-subtle">Loading library…</p>;
  }

  if (error) {
    return (
      <p className="rounded-2xl border border-red-400/20 bg-red-500/10 p-6 text-red-300">{error}</p>
    );
  }

  const totalCount =
    activeTab === 'movies'
      ? filteredMovies.length
      : activeTab === 'shows'
      ? filteredShows.length
      : filteredMovies.length + filteredShows.length;

  return (
    <div>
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
              onClick={() => setActiveTab('all')}
              className={`rounded-lg px-3 py-1 text-xs font-semibold transition-colors ${
                activeTab === 'all' ? 'bg-accent/20 text-accent-light' : 'text-warm-subtle hover:text-warm'
              }`}
            >
              All ({movies.length + shows.length})
            </button>
            <button
              onClick={() => setActiveTab('movies')}
              className={`rounded-lg px-3 py-1 text-xs font-semibold transition-colors ${
                activeTab === 'movies' ? 'bg-accent/20 text-accent-light' : 'text-warm-subtle hover:text-warm'
              }`}
            >
              Movies ({movies.length})
            </button>
            <button
              onClick={() => setActiveTab('shows')}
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
        </div>
      </div>

      {totalCount === 0 ? (
        <p className="py-16 text-center text-warm-subtle">No entries match “{query}”.</p>
      ) : (
        <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {/* Movies */}
          {(activeTab === 'all' || activeTab === 'movies') &&
            filteredMovies.map((m, i) => (
              <motion.button
                key={`m-${m.id}`}
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.35, delay: Math.min(i * 0.02, 0.4) }}
                onClick={() => onOpen(m.id)}
                className="group relative overflow-hidden rounded-2xl border border-warm-faint bg-surface-300 text-left transition-all duration-300 hover:-translate-y-1 hover:border-accent/40 hover:shadow-[0_12px_40px_rgba(0,0,0,0.5)]"
              >
                {/* Poster */}
                <div className="relative aspect-[2/3] w-full overflow-hidden bg-surface-400">
                  {m.poster || m.tmdbPosterUrl ? (
                    <img
                      src={bustArtwork(m.poster || m.tmdbPosterUrl, artVersion)}
                      alt={m.title}
                      loading="lazy"
                      className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center bg-gradient-to-br from-surface-300 to-surface-500">
                      <span className="text-3xl">🎬</span>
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
                </div>
                {/* Info */}
                <div className="p-3">
                  <p className="truncate text-sm font-semibold text-warm">{m.title}</p>
                  <p className="mt-0.5 text-xs text-warm-subtle">
                    {m.year > 0 ? `${m.year} · ` : ''}
                    {formatResolution(m.resolution)}
                    {m.rating ? ` · ⭐ ${m.rating.toFixed(1)}` : ''}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1">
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
              </motion.button>
            ))}

          {/* TV Shows */}
          {(activeTab === 'all' || activeTab === 'shows') &&
            filteredShows.map((s, i) => {
              const epCount = (s.seasons || []).reduce((acc, sn) => acc + (sn.episodes || []).length, 0);
              return (
                <motion.button
                  key={`s-${s.id}`}
                  initial={{ opacity: 0, y: 16 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.35, delay: Math.min((movies.length + i) * 0.02, 0.4) }}
                  onClick={() => onOpenShow?.(s.id)}
                  className="group relative overflow-hidden rounded-2xl border border-warm-faint bg-surface-300 text-left transition-all duration-300 hover:-translate-y-1 hover:border-accent/40 hover:shadow-[0_12px_40px_rgba(0,0,0,0.5)]"
                >
                  {/* Poster */}
                  <div className="relative aspect-[2/3] w-full overflow-hidden bg-surface-400">
                    {s.poster || s.tmdbPosterUrl ? (
                      <img
                        src={bustArtwork(s.poster || s.tmdbPosterUrl, artVersion)}
                        alt={s.title}
                        loading="lazy"
                        className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                      />
                    ) : (
                      <div className="flex h-full items-center justify-center bg-gradient-to-br from-surface-300 to-surface-500">
                        <span className="text-3xl">📺</span>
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
                  </div>
                  {/* Info */}
                  <div className="p-3">
                    <p className="truncate text-sm font-semibold text-warm">{s.title}</p>
                    <p className="mt-0.5 text-xs text-warm-subtle">
                      {s.firstAirYear > 0 ? `${s.firstAirYear} · ` : ''}
                      {s.seasons.length} Season{s.seasons.length === 1 ? '' : 's'}
                      {s.rating ? ` · ⭐ ${s.rating.toFixed(1)}` : ''}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1">
                      <span className="chip !text-[9px] !bg-purple-500/10 !text-purple-300 !border-purple-500/20">
                        {epCount} Episodes
                      </span>
                      {s.badges.slice(0, 2).map((b) => (
                        <span key={b} className="chip !text-[9px]">
                          {b}
                        </span>
                      ))}
                    </div>
                  </div>
                </motion.button>
              );
            })}
        </div>
      )}
    </div>
  );
}
