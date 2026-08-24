import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { fetchMovies, fetchShows, searchCatalog, getPosterUrl, getTmdbPosterUrl } from '../lib/api';
import type { Movie, TvShow } from '../types';

interface SearchBarProps {
  onClose: () => void;
}

type SearchItem =
  | { type: 'movie'; data: Movie }
  | { type: 'show'; data: TvShow };

export default function SearchBar({ onClose }: SearchBarProps) {
  const [query, setQuery] = useState('');
  const [initialItems, setInitialItems] = useState<SearchItem[]>([]);
  const [results, setResults] = useState<SearchItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();

  // Full archive for the empty-query "recent" list (fast, local)
  useEffect(() => {
    Promise.all([fetchMovies().catch(() => []), fetchShows().catch(() => [])])
      .then(([movies, shows]) => {
        const items: SearchItem[] = [
          ...shows.map((s) => ({ type: 'show' as const, data: s })),
          ...movies.map((m) => ({ type: 'movie' as const, data: m })),
        ];
        setInitialItems(items);
      })
      .catch(console.error)
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Server-side full-text search (D1 FTS5 + manifest fallback) — debounced
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = window.setTimeout(() => {
      searchCatalog(q)
        .then((res) => {
          const items: SearchItem[] = [
            ...res.shows.map((s) => ({ type: 'show' as const, data: s })),
            ...res.movies.map((m) => ({ type: 'movie' as const, data: m })),
          ];
          setResults(items);
        })
        .catch(() => {})
        .finally(() => setSearching(false));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const q = query.trim();
  const filtered = q ? results : initialItems.slice(0, 10);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelected((s) => Math.min(s + 1, filtered.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelected((s) => Math.max(s - 1, 0));
    } else if (e.key === 'Enter' && filtered[selected]) {
      const item = filtered[selected];
      if (item.type === 'show') {
        navigate(`/show/${encodeURIComponent(item.data.id)}`);
      } else {
        navigate(`/movie/${encodeURIComponent(item.data.id)}`);
      }
      onClose();
    } else if (e.key === 'Escape') {
      onClose();
    }
  };

  const getItemPoster = (item: SearchItem) => {
    const d = item.data;
    if (d.poster) return getPosterUrl(d.poster);
    if (d.tmdbPosterUrl) return getTmdbPosterUrl(d.tmdbPosterUrl);
    return null;
  };

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.25 }}
      className="fixed inset-0 z-[100]"
      style={{ backgroundColor: 'color-mix(in srgb, var(--theme-bg, #0c0a09) 85%, transparent)', backdropFilter: 'blur(40px)' }}
      onClick={onClose}
    >
      <motion.div
        initial={{ opacity: 0, y: -16, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: -16, scale: 0.96 }}
        transition={{ type: 'spring', damping: 28, stiffness: 350 }}
        className="max-w-xl mx-auto mt-20 sm:mt-28 px-4"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Search input — elegant, minimal */}
        <div className="relative group">
          <svg
            className="absolute left-5 top-1/2 -translate-y-1/2 w-[18px] h-[18px] transition-colors duration-300"
            style={{ color: query.trim() ? 'var(--theme-accent, #c8945c)' : 'rgba(240, 237, 232, 0.15)' }}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
            />
          </svg>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder="Search your archive..."
            className="w-full h-14 sm:h-16 pl-14 pr-14 text-base sm:text-lg font-medium transition-all duration-300 rounded-2xl focus:outline-none placeholder:font-normal"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)',
              border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)',
              color: 'var(--theme-text, #f0ede8)',
            }}
            onFocus={(e) => {
              e.currentTarget.style.borderColor = 'rgba(200, 148, 92, 0.3)';
              e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 5%, transparent)';
            }}
            onBlur={(e) => {
              e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 8%, transparent)';
              e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)';
            }}
          />
          <div className="absolute right-5 top-1/2 -translate-y-1/2 flex items-center gap-2">
            <kbd
              className="px-2 py-1 text-[10px] font-mono rounded-lg transition-colors duration-300"
              style={{
                backgroundColor: 'rgba(200, 148, 92, 0.04)',
                border: '1px solid rgba(200, 148, 92, 0.08)',
                color: 'rgba(200, 148, 92, 0.15)',
              }}
            >
              ESC
            </kbd>
          </div>
        </div>

        {/* Results */}
        <AnimatePresence mode="wait">
          {loading ? (
            <motion.div
              key="loading"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="mt-6 text-center text-sm py-8"
              style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 20%, transparent)' }}
            >
              Loading your archive...
            </motion.div>
          ) : searching ? (
            <motion.div
              key="searching"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="mt-6 text-center text-sm py-8"
              style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 20%, transparent)' }}
            >
              Searching your archive...
            </motion.div>
          ) : filtered.length > 0 ? (
            <motion.div
              key="results"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              className="mt-4 rounded-2xl overflow-hidden shadow-2xl shadow-black/40"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)',
                border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 5%, transparent)',
                backdropFilter: 'blur(20px)',
                maxHeight: '480px',
                overflowY: 'auto',
              }}
            >
              {filtered.map((item, index) => {
                const isShow = item.type === 'show';
                const d = item.data;
                const poster = getItemPoster(item);
                const title = d.title;
                const year = isShow ? (d as TvShow).firstAirYear : (d as Movie).year;
                const rating = d.rating;
                const badges = d.badges || [];

                return (
                  <button
                    key={`${item.type}-${d.id}`}
                    className="w-full flex items-center gap-4 px-4 py-3.5 text-left transition-all duration-200"
                    style={{
                      backgroundColor:
                        index === selected
                          ? 'color-mix(in srgb, var(--theme-text, #f0ede8) 5%, transparent)'
                          : 'transparent',
                      borderLeft:
                        index === selected
                          ? '2px solid var(--theme-accent, #c8945c)'
                          : '2px solid transparent',
                    }}
                    onClick={() => {
                      if (isShow) {
                        navigate(`/show/${encodeURIComponent(d.id)}`);
                      } else {
                        navigate(`/movie/${encodeURIComponent(d.id)}`);
                      }
                      onClose();
                    }}
                    onMouseEnter={() => setSelected(index)}
                  >
                    {/* Thumbnail */}
                    <div
                      className="w-10 h-14 rounded-xl overflow-hidden flex-shrink-0"
                      style={{
                        backgroundColor: 'color-mix(in srgb, var(--theme-text, #f0ede8) 3%, transparent)',
                        border: '1px solid color-mix(in srgb, var(--theme-text, #f0ede8) 5%, transparent)',
                      }}
                    >
                      {poster ? (
                        <img src={poster} alt={title} className="w-full h-full object-cover" />
                      ) : (
                        <div
                          className="w-full h-full flex items-center justify-center text-xs"
                          style={{ color: 'rgba(240, 237, 232, 0.1)' }}
                        >
                          {isShow ? '📺' : '🎬'}
                        </div>
                      )}
                    </div>

                    {/* Info */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className="text-sm font-medium truncate"
                          style={{
                            color:
                              index === selected
                                ? 'var(--theme-text, #f0ede8)'
                                : 'color-mix(in srgb, var(--theme-text, #f0ede8) 70%, transparent)',
                          }}
                        >
                          {title}
                        </span>
                        {isShow && (
                          <span className="shrink-0 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider bg-[#c8945c]/20 text-[#c8945c] border border-[#c8945c]/30">
                            Series
                          </span>
                        )}
                      </div>
                      <div
                        className="text-xs mt-0.5"
                        style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 25%, transparent)' }}
                      >
                        {year > 0 && <span>{year} / </span>}
                        {isShow ? (
                          <span>
                            {(d as TvShow).seasons?.length || 1} Season
                            {((d as TvShow).seasons?.length || 1) === 1 ? '' : 's'}
                          </span>
                        ) : (
                          <>
                            <span>{(d as Movie).resolution}</span>
                            {(d as Movie).duration > 0 && (
                              <> / <span>{Math.round((d as Movie).duration / 60)} min</span></>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {/* Badges inline */}
                    <div className="flex gap-1.5 flex-shrink-0">
                      {badges.includes('4K') && (
                        <span className="badge-4k text-[9px] px-1.5 py-0.5">4K</span>
                      )}
                      {!isShow && (d as Movie).dolbyVision && (
                        <span className="badge-dv text-[9px] px-1.5 py-0.5">DV</span>
                      )}
                      {!isShow && (d as Movie).hdr && !(d as Movie).dolbyVision && (
                        <span className="badge-hdr text-[9px] px-1.5 py-0.5">HDR</span>
                      )}
                      {rating && rating > 0 && (
                        <span
                          className="inline-flex items-center gap-0.5 text-[11px] font-medium"
                          style={{ color: 'var(--theme-accent, #c8945c)' }}
                        >
                          <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 24 24">
                            <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                          </svg>
                          {rating.toFixed(1)}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </motion.div>
          ) : q ? (
            <motion.div
              key="empty"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="mt-10 text-center"
            >
              <div className="text-3xl mb-3 opacity-20">🔍</div>
              <div className="text-sm" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 30%, transparent)' }}>
                No results for "<span style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 50%, transparent)' }}>{query}</span>"
              </div>
            </motion.div>
          ) : (
            <motion.div
              key="hint"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="mt-8 text-center text-xs"
              style={{ color: 'rgba(200, 148, 92, 0.12)' }}
            >
              Type to search · Use ↑↓ to navigate · Enter to select
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </motion.div>
  );
}
