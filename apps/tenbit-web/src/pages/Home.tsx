import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { motion, LayoutGroup } from 'framer-motion';
import { fetchMovies, fetchShows, getBackdropUrl, getTmdbBackdropUrl } from '../lib/api';
import type { Movie, TvShow } from '../types';
import HeroSection, { type FeaturedItem } from '../components/HeroSection';
import MovieCard from '../components/MovieCard';
import ShowCard from '../components/ShowCard';
import { FeaturedFilmSkeleton, MovieCardSkeleton } from '../components/Skeleton';
import { resetTheme } from '../lib/theme-colors';
import { pageVariants, CINEMATIC_EASE } from '../lib/motion';

export default function Home() {
  const [movies, setMovies] = useState<Movie[]>([]);
  const [shows, setShows] = useState<TvShow[]>([]);
  const [activeTab, setActiveTab] = useState<'all' | 'movies' | 'shows'>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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

  const paginate = useCallback(
    (newDirection: number) => {
      if (totalFeatured === 0) return;
      setPage(([prevPage]) => [prevPage + newDirection, newDirection]);
    },
    [totalFeatured]
  );

  const jumpTo = useCallback(
    (targetIndex: number) => {
      if (totalFeatured === 0 || targetIndex === activeIndex) return;
      const dir = targetIndex > activeIndex ? 1 : -1;
      setPage([targetIndex, dir]);
    },
    [activeIndex, totalFeatured]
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
              <svg className="w-8 h-8 text-[#c8945c]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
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
              backgroundColor: 'rgba(200, 148, 92, 0.15)',
              color: '#c8945c',
            }}
          >
            Try Again
          </button>
        </div>
      </div>
    );
  }

  return (
    <motion.div
      variants={pageVariants}
      initial="initial"
      animate="animate"
      exit="exit"
    >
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
              backgroundColor: 'rgba(12, 10, 9, 0.55)',
              backdropFilter: 'blur(16px)',
              border: '1px solid rgba(200, 148, 92, 0.25)',
              color: 'rgba(200, 148, 92, 0.85)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(200, 148, 92, 0.3)';
              e.currentTarget.style.color = '#ffffff';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(12, 10, 9, 0.55)';
              e.currentTarget.style.color = 'rgba(200, 148, 92, 0.85)';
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
              backgroundColor: 'rgba(12, 10, 9, 0.55)',
              backdropFilter: 'blur(16px)',
              border: '1px solid rgba(200, 148, 92, 0.25)',
              color: 'rgba(200, 148, 92, 0.85)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(200, 148, 92, 0.3)';
              e.currentTarget.style.color = '#ffffff';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(12, 10, 9, 0.55)';
              e.currentTarget.style.color = 'rgba(200, 148, 92, 0.85)';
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

          {/* Progress dots with instant click jump */}
          <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3 py-1.5 rounded-full bg-black/40 backdrop-blur-md border border-white/10">
            {featuredItems.slice(0, Math.min(8, totalFeatured)).map((_, i) => {
              const isCurrent = i === activeIndex;
              return (
                <button
                  key={i}
                  onClick={() => jumpTo(i)}
                  className="rounded-full transition-all duration-200 focus:outline-none"
                  style={{
                    width: isCurrent ? 26 : 7,
                    height: 7,
                    backgroundColor: isCurrent
                      ? 'var(--theme-accent, #c8945c)'
                      : 'rgba(255, 255, 255, 0.25)',
                    boxShadow: isCurrent
                      ? '0 0 10px rgba(200, 148, 92, 0.9)'
                      : 'none',
                  }}
                  aria-label={`Go to slide ${i + 1}`}
                />
              );
            })}
            {totalFeatured > 8 && (
              <span
                className="text-[10px] font-mono ml-1"
                style={{
                  color: 'rgba(255, 255, 255, 0.45)',
                }}
              >
                +{totalFeatured - 8}
              </span>
            )}
          </div>
        </section>
      )}

      {/* Library Grid with Category Selector */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pb-28 pt-8 sm:pt-12">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-60px' }}
          transition={{ duration: 0.6, ease: CINEMATIC_EASE }}
        >
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-8">
            <div>
              <h2 className="section-title mb-3">Library</h2>
              <div className="section-accent-line" />
              <p className="text-sm mt-3" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 35%, transparent)' }}>
                {activeTab === 'movies'
                  ? `${movies.length} films`
                  : activeTab === 'shows'
                  ? `${shows.length} series`
                  : `${movies.length} films, ${shows.length} series in your collection`}
              </p>
            </div>

            {/* Category Filter Tabs with Sliding Active Pill */}
            <LayoutGroup id="library-tabs">
              <div className="flex items-center gap-1.5 p-1.5 rounded-2xl apple-glass self-start sm:self-auto relative">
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
                      className={`relative px-4 py-2 rounded-xl text-xs font-semibold tracking-wider transition-colors duration-300 z-10 ${
                        isActive ? 'text-black font-bold' : 'text-white/70 hover:text-white'
                      }`}
                    >
                      {isActive && (
                        <motion.div
                          layoutId="activeFilterPill"
                          className="absolute inset-0 rounded-xl"
                          style={{
                            background: 'linear-gradient(135deg, #f5ebd9 0%, #cfa76e 50%, #ad7f42 100%)',
                            boxShadow: '0 4px 16px rgba(207, 167, 110, 0.4), inset 0 1px 1px rgba(255, 255, 255, 0.7)',
                            zIndex: -1,
                          }}
                          transition={{ type: 'spring', damping: 26, stiffness: 360 }}
                        />
                      )}
                      {label}
                    </button>
                  );
                })}
              </div>
            </LayoutGroup>
          </div>

          {/* Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5 sm:gap-6">
            {activeTab === 'all' && (
              <>
                {shows.length > 0 && (
                  <div className="col-span-full mb-4">
                    <div className="flex items-center gap-2 mb-4">
                      <span className="text-xs font-bold uppercase tracking-widest text-[#c8945c]">
                        Series & Shows ({shows.length})
                      </span>
                      <div className="h-[1px] flex-1 bg-white/10" />
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5 sm:gap-6">
                      {shows.map((show, i) => (
                        <ShowCard key={`show-${show.id}`} show={show} index={i} />
                      ))}
                    </div>
                    <div className="flex items-center gap-2 mt-10 mb-4">
                      <span className="text-xs font-bold uppercase tracking-widest text-white/40">
                        Films & Cinema ({movies.length})
                      </span>
                      <div className="h-[1px] flex-1 bg-white/10" />
                    </div>
                  </div>
                )}
                {movies.map((movie, i) => (
                  <MovieCard key={`movie-${movie.id}`} movie={movie} index={i} />
                ))}
              </>
            )}
            {activeTab === 'movies' && (
              movies.map((movie, i) => (
                <MovieCard key={movie.id} movie={movie} index={i} />
              ))
            )}
            {activeTab === 'shows' && (
              shows.map((show, i) => (
                <ShowCard key={show.id} show={show} index={i} />
              ))
            )}
          </div>
        </motion.div>
      </div>
    </motion.div>
  );
}
