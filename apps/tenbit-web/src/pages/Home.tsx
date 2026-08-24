import { useState, useEffect, useLayoutEffect } from 'react';
import { motion, AnimatePresence, LayoutGroup } from 'framer-motion';
import { fetchMovies, fetchShows } from '../lib/api';
import type { Movie, TvShow } from '../types';
import HeroSection from '../components/HeroSection';
import MovieCard from '../components/MovieCard';
import ShowCard from '../components/ShowCard';
import { FeaturedFilmSkeleton, MovieCardSkeleton } from '../components/Skeleton';
import { resetTheme } from '../lib/theme-colors';
import { pageVariants, CINEMATIC_EASE, fadeUp } from '../lib/motion';

export default function Home() {
  const [movies, setMovies] = useState<Movie[]>([]);
  const [shows, setShows] = useState<TvShow[]>([]);
  const [activeTab, setActiveTab] = useState<'all' | 'movies' | 'shows'>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [featuredIndex, setFeaturedIndex] = useState(0);

  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    // Always reset to gold/black theme on the homepage
    resetTheme();
    let cancelled = false;
    let firstLoad = true;
    const load = () => {
      Promise.all([fetchMovies(), fetchShows()])
        .then(([fetchedMovies, fetchedShows]) => {
          if (cancelled) return;
          setMovies(fetchedMovies);
          setShows(fetchedShows);
          setFeaturedIndex((prev) => {
            if (firstLoad && fetchedMovies.length > 0) {
              firstLoad = false;
              return Math.floor(Math.random() * fetchedMovies.length);
            }
            return Math.min(prev, Math.max(fetchedMovies.length - 1, 0));
          });
          setError(null);
        })
        .catch((err) => { if (!cancelled) setError(err.message); })
        .finally(() => { if (!cancelled) setLoading(false); });
    };
    load();

    const interval = window.setInterval(load, 15_000);
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  const featuredMovie = movies.length > 0 ? movies[featuredIndex] : null;

  const cycleHero = (direction: 'prev' | 'next') => {
    if (movies.length === 0) return;
    setFeaturedIndex((prev) => {
      if (direction === 'next') return (prev + 1) % movies.length;
      return (prev - 1 + movies.length) % movies.length;
    });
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
          <div className="text-6xl mb-4 opacity-30">🎬</div>
          <h2 className="text-2xl font-bold text-[color:var(--theme-text)] mb-2">
            Unable to load library
          </h2>
          <p style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 50%, transparent)' }}>{error}</p>
          <button
            onClick={() => window.location.reload()}
            className="mt-6 px-6 py-3 rounded-2xl font-medium transition-all duration-300 hover:scale-105"
            style={{ backgroundColor: 'rgba(200, 148, 92, 0.15)', color: '#c8945c' }}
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
      {/* Featured Film Hero with navigation */}
      {featuredMovie && (
        <section className="relative overflow-hidden">
          {/* Left arrow */}
          <button
            onClick={() => cycleHero('prev')}
            className="absolute left-4 sm:left-8 top-1/2 -translate-y-1/2 z-20 w-12 h-12 sm:w-14 sm:h-14 rounded-full flex items-center justify-center transition-all duration-300 hover:scale-110 active:scale-95 group shadow-2xl"
            style={{
              backgroundColor: 'rgba(12, 10, 9, 0.4)',
              backdropFilter: 'blur(16px)',
              border: '1px solid rgba(200, 148, 92, 0.2)',
              color: 'rgba(200, 148, 92, 0.7)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(200, 148, 92, 0.25)';
              e.currentTarget.style.color = '#c8945c';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(12, 10, 9, 0.4)';
              e.currentTarget.style.color = 'rgba(200, 148, 92, 0.7)';
            }}
            aria-label="Previous movie"
          >
            <svg className="w-5 h-5 sm:w-6 sm:h-6 transition-transform duration-300 group-hover:-translate-x-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M15 19l-7-7 7-7" />
            </svg>
          </button>

          {/* Animate Hero Transitions smoothly */}
          <AnimatePresence mode="wait">
            <motion.div
              key={featuredMovie.id}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.6, ease: CINEMATIC_EASE }}
            >
              <HeroSection movie={featuredMovie} />
            </motion.div>
          </AnimatePresence>

          {/* Right arrow */}
          <button
            onClick={() => cycleHero('next')}
            className="absolute right-4 sm:right-8 top-1/2 -translate-y-1/2 z-20 w-12 h-12 sm:w-14 sm:h-14 rounded-full flex items-center justify-center transition-all duration-300 hover:scale-110 active:scale-95 group shadow-2xl"
            style={{
              backgroundColor: 'rgba(12, 10, 9, 0.4)',
              backdropFilter: 'blur(16px)',
              border: '1px solid rgba(200, 148, 92, 0.2)',
              color: 'rgba(200, 148, 92, 0.7)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(200, 148, 92, 0.25)';
              e.currentTarget.style.color = '#c8945c';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(12, 10, 9, 0.4)';
              e.currentTarget.style.color = 'rgba(200, 148, 92, 0.7)';
            }}
            aria-label="Next movie"
          >
            <svg className="w-5 h-5 sm:w-6 sm:h-6 transition-transform duration-300 group-hover:translate-x-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M9 5l7 7-7 7" />
            </svg>
          </button>

          {/* Progress dots */}
          <div className="absolute bottom-6 left-1/2 -translate-y-1/2 -translate-x-1/2 z-20 flex items-center gap-2">
            {movies.slice(0, Math.min(7, movies.length)).map((_, i) => (
              <button
                key={i}
                onClick={() => setFeaturedIndex(i)}
                className="rounded-full transition-all duration-400"
                style={{
                  width: i === featuredIndex ? 28 : 7,
                  height: 7,
                  backgroundColor: i === featuredIndex
                    ? 'var(--theme-accent, #c8945c)'
                    : 'color-mix(in srgb, var(--theme-text, #f0ede8) 20%, transparent)',
                  boxShadow: i === featuredIndex ? '0 0 10px rgba(200,148,92,0.8)' : 'none',
                }}
                aria-label={`Go to movie ${i + 1}`}
              />
            ))}
            {movies.length > 7 && (
              <span className="text-[10px] font-mono" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 25%, transparent)' }}>
                +{movies.length - 7}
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
              <div className="flex items-center gap-1.5 p-1 rounded-2xl bg-black/40 backdrop-blur-xl border border-white/10 self-start sm:self-auto relative">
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
                        isActive ? 'text-black font-bold' : 'text-white/60 hover:text-white'
                      }`}
                    >
                      {isActive && (
                        <motion.div
                          layoutId="activeFilterPill"
                          className="absolute inset-0 bg-[#c8945c] rounded-xl shadow-lg shadow-[#c8945c]/25"
                          style={{ zIndex: -1 }}
                          transition={{ type: 'spring', damping: 25, stiffness: 350 }}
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
