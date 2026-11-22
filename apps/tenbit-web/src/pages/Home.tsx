import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { fetchMovies, fetchShows, getBackdropUrl, getPosterUrl, getTmdbBackdropUrl } from '../lib/api';
import type { CompactMovie, CompactShow } from '../types';
import HeroSection, { type FeaturedItem } from '../components/HeroSection';
import MovieCard from '../components/MovieCard';
import ShowCard from '../components/ShowCard';
import { FeaturedFilmSkeleton, MovieCardSkeleton } from '../components/Skeleton';
import { resetTheme } from '../lib/theme-colors';
import { getContinueWatchingList, removeContinueWatching, type ContinueWatchingItem } from '../lib/storage';

export default function Home() {
  const [movies, setMovies] = useState<CompactMovie[]>([]);
  const [shows, setShows] = useState<CompactShow[]>([]);
  const [continueWatching, setContinueWatching] = useState<ContinueWatchingItem[]>([]);
  const [activeTab, setActiveTab] = useState<'all' | 'movies' | 'shows'>('all');
  const [filterSort, setFilterSort] = useState<'all' | '4k' | 'hdr' | 'rating' | 'az'>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Render the grid in chunks: painting all 77 cards at once dominated style
  // and layout time. More chunks load automatically as the user scrolls.
  const [visibleCount, setVisibleCount] = useState(24);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);

  // Directional navigation state: [pageIndex, direction]
  const [[page, direction], setPage] = useState<[number, number]>([0, 0]);
  const [isHovered, setIsHovered] = useState(false);
  const touchStartX = useRef<number | null>(null);

  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    // Always reset to gold/black theme on the homepage
    resetTheme();
    let cancelled = false;

    const load = () => {
      Promise.all([fetchMovies(), fetchShows()])
        .then(([fetchedMovies, fetchedShows]) => {
          if (cancelled) return;
          setMovies(fetchedMovies);
          setShows(fetchedShows);
          setError(null);
        })
        .catch((err) => {
          if (!cancelled) setError(err.message);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();

    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, 120_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  // Sync Continue Watching from localStorage
  useEffect(() => {
    setContinueWatching(getContinueWatchingList());
    const onFocus = () => setContinueWatching(getContinueWatchingList());
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  // Filter and sort movies according to selected filterSort
  const processedMovies = useMemo(() => {
    let result = [...movies];
    if (filterSort === '4k') {
      result = result.filter(
        (m) =>
          m.resolution?.toLowerCase().includes('4k') ||
          m.resolution?.includes('2160') ||
          m.badges?.some((b) => b.toUpperCase().includes('4K'))
      );
    } else if (filterSort === 'hdr') {
      result = result.filter(
        (m) =>
          m.hdr ||
          m.dolbyVision ||
          m.badges?.some((b) => b.toUpperCase().includes('HDR') || b.toUpperCase().includes('DV'))
      );
    } else if (filterSort === 'rating') {
      result.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
    } else if (filterSort === 'az') {
      result.sort((a, b) => a.title.localeCompare(b.title));
    }
    return result;
  }, [movies, filterSort]);

  // Filter and sort shows according to selected filterSort
  const processedShows = useMemo(() => {
    let result = [...shows];
    if (filterSort === '4k') {
      result = result.filter((s) =>
        s.badges?.some((b) => b.toUpperCase().includes('4K'))
      );
    } else if (filterSort === 'hdr') {
      result = result.filter((s) =>
        s.badges?.some((b) => b.toUpperCase().includes('HDR') || b.toUpperCase().includes('DV'))
      );
    } else if (filterSort === 'rating') {
      result.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
    } else if (filterSort === 'az') {
      result.sort((a, b) => a.title.localeCompare(b.title));
    }
    return result;
  }, [shows, filterSort]);

  // Build a curated list of featured items combining movies and shows
  const featuredItems: FeaturedItem[] = useMemo(() => {
    const items: FeaturedItem[] = [];

    // Add high rated / popular shows first
    shows.forEach((s) => {
      items.push({ type: 'show', data: s });
    });

    // Add movies
    movies.forEach((m) => {
      items.push({ type: 'movie', data: m });
    });

    return items;
  }, [movies, shows]);

  const totalFeatured = featuredItems.length;

  // Safe wrap index
  const activeIndex = useMemo(() => {
    if (totalFeatured === 0) return 0;
    return ((page % totalFeatured) + totalFeatured) % totalFeatured;
  }, [page, totalFeatured]);

  const currentItem = totalFeatured > 0 ? featuredItems[activeIndex] : null;

  const visibleShows = activeTab === 'movies' ? [] : processedShows.slice(0, visibleCount);
  const visibleMovies = activeTab === 'shows'
    ? []
    : processedMovies.slice(0, Math.max(0, visibleCount - visibleShows.length));
  const remaining = activeTab === 'movies'
    ? processedMovies.length - visibleMovies.length
    : activeTab === 'shows'
    ? processedShows.length - visibleShows.length
    : processedShows.length + processedMovies.length - visibleShows.length - visibleMovies.length;

  // Automatically append the next chunk when the sentinel nears the viewport.
  useEffect(() => {
    const el = loadMoreRef.current;
    if (!el || remaining <= 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) setVisibleCount((count) => count + 24);
      },
      { rootMargin: '600px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [remaining, activeTab, filterSort]);

  const paginate = useCallback(
    (newDirection: number) => {
      if (totalFeatured === 0) return;
      setPage(([prevPage]) => [prevPage + newDirection, newDirection]);
    },
    [totalFeatured]
  );

  // Preload adjacent backdrop images in memory for 0ms transitions
  useEffect(() => {
    if (totalFeatured === 0) return;

    const indicesToPreload = [
      (activeIndex + 1) % totalFeatured,
      (activeIndex + 2) % totalFeatured,
      (activeIndex - 1 + totalFeatured) % totalFeatured,
    ];

    indicesToPreload.forEach((idx) => {
      const item = featuredItems[idx];
      if (!item) return;
      const d = item.data;
      const url = d.backdrop
        ? getBackdropUrl(d.backdrop)
        : d.tmdbBackdropUrl
        ? getTmdbBackdropUrl(d.tmdbBackdropUrl)
        : null;

      if (url) {
        const img = new Image();
        img.src = url;
      }
    });
  }, [activeIndex, featuredItems, totalFeatured]);

  // Keyboard navigation (ArrowLeft / ArrowRight)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable
      ) {
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        paginate(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        paginate(1);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [paginate]);

  // Auto-advance every 8 seconds when not hovering
  useEffect(() => {
    if (totalFeatured <= 1 || isHovered) return;
    const timer = window.setInterval(() => {
      paginate(1);
    }, 8000);
    return () => window.clearInterval(timer);
  }, [isHovered, paginate, totalFeatured]);

  // Touch Swipe Handlers
  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches && e.touches.length > 0 && e.touches[0]) {
      touchStartX.current = e.touches[0].clientX;
    }
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartX.current === null) return;
    if (e.changedTouches && e.changedTouches.length > 0 && e.changedTouches[0]) {
      const touchEndX = e.changedTouches[0].clientX;
      const diff = touchStartX.current - touchEndX;
      if (Math.abs(diff) > 40) {
        if (diff > 0) {
          paginate(1);
        } else {
          paginate(-1);
        }
      }
    }
    touchStartX.current = null;
  };

  if (loading) {
    return (
      <div>
        <FeaturedFilmSkeleton />
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5 sm:gap-6">
            {Array.from({ length: 10 }).map((_, i) => (
              <MovieCardSkeleton key={i} />
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-[80vh] flex items-center justify-center">
        <div className="text-center">
          <div className="flex justify-center mb-4">
            <div className="w-16 h-16 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center">
              <svg className="w-8 h-8 text-[#d4af37]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
            </div>
          </div>
          <h2 className="text-2xl font-bold text-[color:var(--theme-text)] mb-2">
            Unable to load library
          </h2>
          <p
            style={{
              color:
                'color-mix(in srgb, var(--theme-text, #f0ede8) 50%, transparent)',
            }}
          >
            {error}
          </p>
          <button
            onClick={() => window.location.reload()}
            className="mt-6 px-6 py-3 rounded-2xl font-medium transition-all duration-300 hover:scale-105"
            style={{
              backgroundColor: 'rgba(212, 175, 55, 0.15)',
              color: '#d4af37',
              border: '1px solid rgba(212, 175, 55, 0.3)',
            }}
          >
            Try Again
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="page-in">
      {/* Featured Film / Series Hero with instant navigation */}
      {currentItem && (
        <section
          className="relative overflow-hidden group/hero"
          onMouseEnter={() => setIsHovered(true)}
          onMouseLeave={() => setIsHovered(false)}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
        >
          {/* Left arrow button */}
          <button
            onClick={() => paginate(-1)}
            className="hidden sm:flex absolute left-3 sm:left-4 lg:left-6 top-1/2 -translate-y-1/2 z-20 w-11 h-11 sm:w-12 sm:h-12 rounded-full items-center justify-center transition-all duration-150 hover:scale-110 active:scale-95 group shadow-2xl focus:outline-none opacity-60 hover:opacity-100"
            style={{
              backgroundColor: 'rgba(12, 10, 9, 0.65)',
              backdropFilter: 'blur(16px)',
              border: '1px solid rgba(212, 175, 55, 0.3)',
              color: 'rgba(212, 175, 55, 0.95)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(212, 175, 55, 0.2)';
              e.currentTarget.style.color = '#ffffff';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(12, 10, 9, 0.65)';
              e.currentTarget.style.color = 'rgba(212, 175, 55, 0.95)';
            }}
            aria-label="Previous featured title"
          >
            <svg
              className="w-5 h-5 sm:w-6 sm:h-6 transition-transform duration-150 group-hover:-translate-x-0.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2.5}
                d="M15 19l-7-7 7-7"
              />
            </svg>
          </button>

          {/* Snappy Hero Component */}
          <HeroSection item={currentItem} direction={direction} />

          {/* Right arrow button */}
          <button
            onClick={() => paginate(1)}
            className="hidden sm:flex absolute right-3 sm:right-4 lg:right-6 top-1/2 -translate-y-1/2 z-20 w-11 h-11 sm:w-12 sm:h-12 rounded-full items-center justify-center transition-all duration-150 hover:scale-110 active:scale-95 group shadow-2xl focus:outline-none opacity-60 hover:opacity-100"
            style={{
              backgroundColor: 'rgba(12, 10, 9, 0.65)',
              backdropFilter: 'blur(16px)',
              border: '1px solid rgba(212, 175, 55, 0.3)',
              color: 'rgba(212, 175, 55, 0.95)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(212, 175, 55, 0.2)';
              e.currentTarget.style.color = '#ffffff';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(12, 10, 9, 0.65)';
              e.currentTarget.style.color = 'rgba(212, 175, 55, 0.95)';
            }}
            aria-label="Next featured title"
          >
            <svg
              className="w-5 h-5 sm:w-6 sm:h-6 transition-transform duration-150 group-hover:translate-x-0.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2.5}
                d="M9 5l7 7-7 7"
              />
            </svg>
          </button>
        </section>
      )}

      {/* Library Grid & Collections */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pb-28 pt-6 sm:pt-10">
        {/* Continue Watching Section */}
        {continueWatching.length > 0 && (
          <section className="mb-12">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2.5">
                <div className="w-2 h-2 rounded-full bg-[#d4af37] shadow-[0_0_8px_#d4af37] animate-pulse" />
                <h2 className="text-base sm:text-lg font-bold tracking-tight text-white/90">
                  Continue Watching
                </h2>
              </div>
              <span className="text-xs text-white/70 font-mono">
                {continueWatching.length} in progress
              </span>
            </div>

            <div className="flex gap-4 overflow-x-auto pb-4 pt-1 scrollbar-none snap-x -mx-4 px-4 sm:mx-0 sm:px-0">
              {continueWatching.map((item) => {
                const link =
                  item.type === 'movie'
                    ? `/movie/${encodeURIComponent(item.id)}`
                    : `/show/${encodeURIComponent(item.id)}${
                        item.seasonNumber
                          ? `?season=${item.seasonNumber}&episode=${item.episodeNumber}`
                          : ''
                      }`;
                const posterUrl = item.backdrop
                  ? getBackdropUrl(item.backdrop)
                  : item.poster
                  ? getPosterUrl(item.poster)
                  : null;

                return (
                  <div
                    key={`${item.id}_${item.episodeId || ''}`}
                    className="group relative shrink-0 w-64 sm:w-72 snap-start rounded-2xl bg-[#0e0d0a] border border-white/[0.08] hover:border-[#d4af37]/50 transition-all duration-300 overflow-hidden"
                  >
                    <Link to={link} className="block relative aspect-video bg-black/40 overflow-hidden">
                      {posterUrl ? (
                        <img
                          src={posterUrl}
                          alt={item.title}
                          className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
                          loading="lazy"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-white/20">
                          <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={1.5}
                              d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z"
                            />
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={1.5}
                              d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                            />
                          </svg>
                        </div>
                      )}
                      {/* Play icon overlay */}
                      <div className="absolute inset-0 bg-black/30 group-hover:bg-black/10 transition-colors flex items-center justify-center">
                        <div className="w-10 h-10 rounded-full bg-[#110f0b] border border-[#d4af37]/40 flex items-center justify-center text-[#d4af37] group-hover:scale-110 group-hover:bg-[#d4af37] group-hover:text-black transition-all shadow-[0_4px_12px_rgba(0,0,0,0.5)]">
                          <svg className="w-5 h-5 ml-0.5" fill="currentColor" viewBox="0 0 24 24">
                            <path d="M8 5v14l11-7z" />
                          </svg>
                        </div>
                      </div>
                      {/* Progress bar */}
                      <div className="absolute bottom-0 inset-x-0 h-1 bg-white/20">
                        <div
                          className="h-full bg-gradient-to-r from-[#5e3704] via-[#dea42b] to-[#fce092]"
                          style={{ width: `${Math.min(100, Math.max(2, item.percentage))}%` }}
                        />
                      </div>
                    </Link>
                    <div className="p-3.5 flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <Link
                          to={item.detailUrl || link}
                          className="block text-sm font-semibold text-white/90 truncate hover:text-[#d4af37] transition-colors"
                        >
                          {item.title}
                        </Link>
                        <div className="flex items-center gap-1.5 text-xs text-white/70 mt-0.5">
                          {item.seasonNumber && item.episodeNumber ? (
                            <span>
                              S{item.seasonNumber}:E{item.episodeNumber}
                            </span>
                          ) : (
                            <span>{Math.round(item.percentage)}% watched</span>
                          )}
                          {item.episodeTitle && (
                            <>
                              <span className="opacity-40">•</span>
                              <span className="truncate">{item.episodeTitle}</span>
                            </>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.preventDefault();
                          removeContinueWatching(item.id, item.episodeId);
                          setContinueWatching(getContinueWatchingList());
                        }}
                        className="opacity-0 group-hover:opacity-100 p-1 rounded-lg text-white/40 hover:text-white hover:bg-white/10 transition-all"
                        title="Remove from continue watching"
                        aria-label="Remove from continue watching"
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <div>
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 mb-6">
            <div>
              <h2 className="section-title mb-2">Library</h2>
              <div className="section-accent-line" />
              <p className="text-sm mt-2" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 70%, transparent)' }}>
                {activeTab === 'movies'
                  ? `${processedMovies.length} of ${movies.length} films`
                  : activeTab === 'shows'
                  ? `${processedShows.length} of ${shows.length} series`
                  : `${processedMovies.length} films, ${processedShows.length} series available`}
              </p>
            </div>

            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
              {/* Category Filter Tabs */}
              <>
                <div className="flex items-center gap-1.5 p-1 rounded-2xl apple-glass relative">
                  {(['all', 'movies', 'shows'] as const).map((tab) => {
                    const isActive = activeTab === tab;
                    const label =
                      tab === 'all'
                        ? `All (${movies.length + shows.length})`
                        : tab === 'movies'
                        ? `Movies (${movies.length})`
                        : `TV Shows (${shows.length})`;

                    return (
                      <button
                        key={tab}
                        onClick={() => setActiveTab(tab)}
                        className={`relative px-3.5 py-1.5 rounded-xl text-xs font-semibold tracking-wider transition-colors duration-300 z-10 ${
                          isActive ? 'text-[#f7f5f0] font-bold drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]' : 'text-white/70 hover:text-white'
                        }`}
                      >
                        {isActive && (
                          <div className="absolute inset-0 rounded-xl gold-pill-active" style={{ zIndex: -1 }} />
                        )}
                        {label}
                      </button>
                    );
                  })}
                </div>
              </>

              {/* Secondary Filter Chips */}
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1 max-w-full">
                {[
                  { id: 'all', label: 'All' },
                  { id: '4k', label: '4K UHD' },
                  { id: 'hdr', label: 'HDR / DV' },
                  { id: 'rating', label: 'Top Rated' },
                  { id: 'az', label: 'A-Z' },
                ].map((chip) => {
                  const isActive = filterSort === chip.id;
                  return (
                    <button
                      key={chip.id}
                      onClick={() => setFilterSort(chip.id as any)}
                      className={`px-3 py-1.5 rounded-xl text-[11px] font-medium tracking-wide transition-all ${
                        isActive
                          ? 'bg-[#d4af37]/25 text-[#d4af37] border border-[#d4af37]/50 font-semibold shadow-[0_0_12px_rgba(212,175,55,0.25)]'
                          : 'bg-white/[0.03] text-white/60 hover:text-white/90 border border-white/[0.06] hover:bg-white/[0.06]'
                      }`}
                    >
                      {chip.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Empty Filter State */}
          {((activeTab === 'all' && processedMovies.length === 0 && processedShows.length === 0) ||
            (activeTab === 'movies' && processedMovies.length === 0) ||
            (activeTab === 'shows' && processedShows.length === 0)) && (
            <div className="py-20 text-center">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center text-white/30 mb-3">
                <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
                </svg>
              </div>
              <p className="text-white/60 font-medium">No titles match the selected filter</p>
              <button
                onClick={() => setFilterSort('all')}
                className="mt-3 text-xs text-[#d4af37] hover:underline"
              >
                Clear filter
              </button>
            </div>
          )}

          {/* Responsive Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4 sm:gap-6">
            {activeTab === 'all' && (
              <>
                {processedShows.length > 0 && (
                  <div className="col-span-full mb-2">
                    <div className="flex items-center gap-2 mb-4">
                      <span className="text-xs font-bold uppercase tracking-widest text-gold-metallic">
                        Series & Shows ({processedShows.length})
                      </span>
                      <div className="h-[1px] flex-1 bg-white/10" />
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4 sm:gap-6">
                      {visibleShows.map((show, i) => (
                        <ShowCard key={`show-${show.id}`} show={show} index={i} />
                      ))}
                    </div>
                    <div className="flex items-center gap-2 mt-10 mb-4">
                      <span className="text-xs font-bold uppercase tracking-widest text-white/70">
                        Films & Cinema ({processedMovies.length})
                      </span>
                      <div className="h-[1px] flex-1 bg-white/10" />
                    </div>
                  </div>
                )}
                {visibleMovies.map((movie, i) => (
                  <MovieCard key={`movie-${movie.id}`} movie={movie} index={i} />
                ))}
              </>
            )}
            {activeTab === 'movies' &&
              visibleMovies.map((movie, i) => (
                <MovieCard key={movie.id} movie={movie} index={i} />
              ))}
            {activeTab === 'shows' &&
              visibleShows.map((show, i) => (
                <ShowCard key={show.id} show={show} index={i} />
              ))}
          </div>

          {/* Progressive loading sentinel — keeps the first paint cheap. */}
          {remaining > 0 && (
            <div ref={loadMoreRef} className="flex justify-center pt-12">
              <button
                type="button"
                onClick={() => setVisibleCount((count) => count + 24)}
                className="apple-glass-capsule text-xs font-semibold tracking-wider text-white/80 hover:text-[#d4af37]"
              >
                Show more titles ({remaining})
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
