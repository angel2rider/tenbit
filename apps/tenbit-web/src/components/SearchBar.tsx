import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { fetchMovies, fetchShows, searchCatalog, getPosterUrl, getTmdbPosterUrl } from '../lib/api';
import type { CompactMovie, CompactShow } from '../types';
import RatingBadge from './RatingBadge';

interface SearchBarProps {
  onClose: () => void;
}

type SearchItem =
  | { type: 'movie'; data: CompactMovie }
  | { type: 'show'; data: CompactShow };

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
      style={{ backgroundColor: 'rgba(5, 4, 3, 0.88)' }}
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
        {/* Search input — Solid Onyx with 24k Gold Bevel */}
        <div className="relative group apple-glass-strong !rounded-3xl p-1.5 shadow-2xl">
          <svg
            className="absolute left-5 top-1/2 -translate-y-1/2 w-5 h-5 transition-colors duration-300 pointer-events-none"
            style={{ color: query.trim() ? '#d4af37' : 'rgba(240, 237, 232, 0.4)' }}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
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
            placeholder="Search films, series, genres..."
            className="w-full h-14 pl-14 pr-16 text-base sm:text-lg font-medium bg-transparent text-white focus:outline-none placeholder:text-white/30"
          />
          <div className="absolute right-4 top-1/2 -translate-y-1/2 flex items-center gap-2">
            <kbd className="px-2 py-1 text-[10px] font-mono rounded-lg apple-glass-capsule text-white/50">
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
              className="mt-6 text-center text-sm py-8 text-white/40 font-mono"
            >
              Loading your archive...
            </motion.div>
          ) : searching ? (
            <motion.div
              key="searching"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="mt-6 text-center text-sm py-8 text-white/40 font-mono"
            >
              Searching your archive...
            </motion.div>
          ) : filtered.length > 0 ? (
            <motion.div
              key="results"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              className="mt-4 rounded-3xl overflow-hidden apple-glass-strong shadow-2xl flex flex-col max-h-[500px]"
            >
              <div className="p-2 overflow-y-auto scrollbar-none flex-1 space-y-0.5">
                {filtered.map((item, index) => {
                const isShow = item.type === 'show';
                const d = item.data;
                const poster = getItemPoster(item);
                const title = d.title;
                const year = isShow ? (d as CompactShow).firstAirYear : (d as CompactMovie).year;
                const rating = d.rating;
                const badges = d.badges || [];

                return (
                  <button
                    key={`${item.type}-${d.id}`}
                    className={`w-full flex items-center gap-3.5 px-3.5 py-3 rounded-2xl text-left transition-all duration-150 ${
                      index === selected
                        ? 'bg-[#d4af37]/15 shadow-[0_0_15px_rgba(212,175,55,0.18)] border border-[#d4af37]/40'
                        : 'hover:bg-white/[0.04] border border-transparent'
                    }`}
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
                          className="w-full h-full flex items-center justify-center text-white/30"
                        >
                          {isShow ? (
                            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}>
                              <rect x="2" y="7" width="20" height="15" rx="2" />
                              <polyline points="17 2 12 7 7 2" />
                            </svg>
                          ) : (
                            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}>
                              <rect x="2" y="2" width="20" height="20" rx="2" />
                              <line x1="7" y1="2" x2="7" y2="22" />
                              <line x1="17" y1="2" x2="17" y2="22" />
                              <line x1="2" y1="12" x2="22" y2="12" />
                            </svg>
                          )}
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
                          <span className="shrink-0 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider bg-[#d4af37]/20 text-[#d4af37] border border-[#d4af37]/35">
                            Series
                          </span>
                        )}
                        {d.contentRating && (
                          <RatingBadge rating={d.contentRating} size="xs" />
                        )}
                      </div>
                      <div
                        className="text-xs mt-0.5"
                        style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 25%, transparent)' }}
                      >
                        {year > 0 && <span>{year} / </span>}
                        {isShow ? (
                          <span>
                            {(d as CompactShow).seasonCount || 1} Season
                            {((d as CompactShow).seasonCount || 1) === 1 ? '' : 's'}
                          </span>
                        ) : (
                          <>
                            <span>{(d as CompactMovie).resolution}</span>
                            {(d as CompactMovie).duration > 0 && (
                              <> / <span>{Math.round((d as CompactMovie).duration / 60)} min</span></>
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
                      {!isShow && (d as CompactMovie).dolbyVision && (
                        <span className="badge-dv text-[9px] px-1.5 py-0.5">DV</span>
                      )}
                      {!isShow && (d as CompactMovie).hdr && !(d as CompactMovie).dolbyVision && (
                        <span className="badge-hdr text-[9px] px-1.5 py-0.5">HDR</span>
                      )}
                      {rating && rating > 0 && (
                        <span
                          className="inline-flex items-center gap-0.5 text-[11px] font-medium"
                          style={{ color: 'var(--theme-accent, #d4af37)' }}
                        >
                          <svg className="w-3 h-3 drop-shadow-[0_0_3px_rgba(212,175,55,0.5)]" fill="currentColor" viewBox="0 0 24 24">
                            <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                          </svg>
                          <span className="text-gold-metallic">{rating.toFixed(1)}</span>
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
              </div>

              {/* Keyboard shortcuts legend */}
              <div className="flex items-center justify-between px-3.5 py-2 mt-1 border-t border-white/[0.06] text-[11px] text-white/40">
                <div className="flex items-center gap-3">
                  <span className="flex items-center gap-1">
                    <kbd className="px-1.5 py-0.5 rounded bg-white/10 text-white/60 font-mono text-[9px]">↑</kbd>
                    <kbd className="px-1.5 py-0.5 rounded bg-white/10 text-white/60 font-mono text-[9px]">↓</kbd>
                    <span>navigate</span>
                  </span>
                  <span className="flex items-center gap-1">
                    <kbd className="px-1.5 py-0.5 rounded bg-white/10 text-white/60 font-mono text-[9px]">↵</kbd>
                    <span>select</span>
                  </span>
                </div>
                <span className="flex items-center gap-1">
                  <kbd className="px-1.5 py-0.5 rounded bg-white/10 text-white/60 font-mono text-[9px]">ESC</kbd>
                  <span>close</span>
                </span>
              </div>
            </motion.div>
          ) : q ? (
            <motion.div
              key="empty"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              className="mt-6 text-center apple-glass-strong rounded-3xl p-6"
            >
              <div className="flex justify-center mb-2">
                <svg className="w-8 h-8 opacity-25 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </div>
              <div className="text-sm font-medium text-white/70">
                No results for "{query}"
              </div>
              <p className="text-xs text-white/35 mt-1">Try searching by title, genre, or format (e.g. 4K)</p>
              <button
                type="button"
                onClick={() => setQuery('')}
                className="mt-3.5 px-3.5 py-1.5 rounded-xl text-xs bg-white/5 hover:bg-white/10 text-white/70 hover:text-white transition-colors border border-white/10"
              >
                Clear search
              </button>
            </motion.div>
          ) : (
            <motion.div
              key="hint"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="mt-8 text-center text-xs text-white/30"
            >
              Type to search · Use ↑↓ to navigate · Enter to select
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </motion.div>
  );
}
