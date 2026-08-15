import { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { api } from '../api';
import type { MovieView } from '../api';
import { bustArtwork, formatBytes, formatResolution } from '../lib/format';

export default function Movies({ onOpen }: { onOpen: (id: string) => void }) {
  const [movies, setMovies] = useState<MovieView[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Cache-busting key: every manifest publish bumps generated_at, so a
  // re-matched poster shows up on the next visit instead of the browser
  // serving the year-long-cached TMDb image.
  const [artVersion, setArtVersion] = useState<string>('');

  useEffect(() => {
    api
      .movies()
      .then((res) => {
        setMovies(res.movies);
        setArtVersion(res.manifest_generated_at ?? '');
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return movies;
    return movies.filter(
      (m) =>
        m.title.toLowerCase().includes(q) ||
        m.year.toString().includes(q) ||
        m.id.toLowerCase().includes(q)
    );
  }, [movies, query]);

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
      <div className="mb-6 flex flex-wrap items-center gap-4">
        <div>
          <h2 className="font-display text-2xl text-warm">Library</h2>
          <p className="text-sm text-warm-subtle">
            {movies.length} movies · click a card to edit metadata
          </p>
        </div>
        <input
          className="input ml-auto max-w-xs"
          placeholder="Search title, year, filename…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {filtered.length === 0 ? (
        <p className="py-16 text-center text-warm-subtle">No movies match “{query}”.</p>
      ) : (
        <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {filtered.map((m, i) => (
            <motion.button
              key={m.id}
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
        </div>
      )}
    </div>
  );
}
