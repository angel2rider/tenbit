import { useState, useEffect, useLayoutEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { fetchMovies, fetchProgress, type ProgressEntry } from '../lib/api';
import type { Movie } from '../types';
import HeroSection from '../components/HeroSection';
import MovieCard from '../components/MovieCard';
import { FeaturedFilmSkeleton, MovieCardSkeleton } from '../components/Skeleton';
import { resetTheme } from '../lib/theme-colors';
import { pageVariants, CINEMATIC_EASE } from '../lib/motion';

export default function Home() {
  const [movies, setMovies] = useState<Movie[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [featuredIndex, setFeaturedIndex] = useState(0);
  const [progressEntries, setProgressEntries] = useState<ProgressEntry[]>([]);

  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    // Always reset to gold/black theme on the homepage
    resetTheme();
    let cancelled = false;
    let firstLoad = true;
    const load = () => {
      fetchMovies()
        .then((fetched) => {
          if (cancelled) return;
          setMovies(fetched);
          setFeaturedIndex((prev) => {
            if (firstLoad && fetched.length > 0) {
              // Random featured film on each visit
              firstLoad = false;
              return Math.floor(Math.random() * fetched.length);
            }
            return Math.min(prev, Math.max(fetched.length - 1, 0));
          });
          setError(null);
        })
        .catch((err) => { if (!cancelled) setError(err.message); })
        .finally(() => { if (!cancelled) setLoading(false); });
    };
    load();

    // Continue Watching — D1 watch progress joined with the catalog.
    const loadProgress = () => {
      fetchProgress()
        .then((entries) => {
          if (!cancelled) setProgressEntries(entries);
        })
        .catch(() => {});
    };
    loadProgress();

    // Live refresh: pick up syncs / admin edits without a manual reload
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

  // Join D1 watch progress with the catalog; hide entries at/over 95%
  // (treated as finished).
  const continueWatching = useMemo(() => {
    const byId = new Map(movies.map((m) => [m.id, m]));
    return progressEntries
      .filter(
        (e) =>
          e.position > 0 && !(e.duration > 0 && e.position / e.duration >= 0.95)
      )
      .map((e) => byId.get(e.movieId))
      .filter((m): m is Movie => !!m);
  }, [movies, progressEntries]);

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
        <section className="relative">
          {/* Left arrow */}
          <button
            onClick={() => cycleHero('prev')}
            className="absolute left-4 sm:left-8 top-1/2 -translate-y-1/2 z-20 w-12 h-12 sm:w-14 sm:h-14 rounded-full flex items-center justify-center transition-all duration-400 hover:scale-110 group"
            style={{
              backgroundColor: 'rgba(12, 10, 9, 0.3)',
              backdropFilter: 'blur(16px)',
              border: '1px solid rgba(200, 148, 92, 0.1)',
              color: 'rgba(200, 148, 92, 0.5)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(200, 148, 92, 0.15)';
              e.currentTarget.style.color = '#c8945c';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(12, 10, 9, 0.3)';
              e.currentTarget.style.color = 'rgba(200, 148, 92, 0.5)';
            }}
            aria-label="Previous movie"
          >
            <svg className="w-5 h-5 sm:w-6 sm:h-6 transition-transform duration-300 group-hover:-translate-x-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
          </button>

          <HeroSection movie={featuredMovie} />

          {/* Right arrow */}
          <button
            onClick={() => cycleHero('next')}
            className="absolute right-4 sm:right-8 top-1/2 -translate-y-1/2 z-20 w-12 h-12 sm:w-14 sm:h-14 rounded-full flex items-center justify-center transition-all duration-400 hover:scale-110 group"
            style={{
              backgroundColor: 'rgba(12, 10, 9, 0.3)',
              backdropFilter: 'blur(16px)',
              border: '1px solid rgba(200, 148, 92, 0.1)',
              color: 'rgba(200, 148, 92, 0.5)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(200, 148, 92, 0.15)';
              e.currentTarget.style.color = '#c8945c';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(12, 10, 9, 0.3)';
              e.currentTarget.style.color = 'rgba(200, 148, 92, 0.5)';
            }}
            aria-label="Next movie"
          >
            <svg className="w-5 h-5 sm:w-6 sm:h-6 transition-transform duration-300 group-hover:translate-x-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          </button>

          {/* Progress dots */}
          <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2">
            {movies.slice(0, Math.min(7, movies.length)).map((_, i) => (
              <button
                key={i}
                onClick={() => setFeaturedIndex(i)}
                className="rounded-full transition-all duration-400"
                style={{
                  width: i === featuredIndex ? 24 : 6,
                  height: 6,
                  backgroundColor: i === featuredIndex
                    ? 'var(--theme-accent, #c8945c)'
                    : 'color-mix(in srgb, var(--theme-text, #f0ede8) 10%, transparent)',
                }}
                aria-label={`Go to movie ${i + 1}`}
              />
            ))}
            {movies.length > 7 && (
              <span className="text-[10px] font-mono" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 15%, transparent)' }}>
                +{movies.length - 7}
              </span>
            )}
          </div>
        </section>
      )}

      {/* Continue Watching — D1-synced watch progress */}
      {continueWatching.length > 0 && (
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-12">
          <motion.div
            initial={{ opacity: 0, y: 30 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: '-80px' }}
            transition={{ duration: 0.8, ease: CINEMATIC_EASE }}
          >
            <div className="mb-6">
              <h2 className="section-title mb-3">Continue Watching</h2>
              <div className="section-accent-line" />
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5 sm:gap-6">
              {continueWatching.map((movie, i) => (
                <Link key={movie.id} to={`/movie/${encodeURIComponent(movie.id)}`} className="block">
                  <MovieCard movie={movie} index={i} />
                </Link>
              ))}
            </div>
          </motion.div>
        </div>
      )}

      {/* All Movies — single grid */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pb-20 pt-12">
        <motion.div
          initial={{ opacity: 0, y: 30 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-80px' }}
          transition={{ duration: 0.8, ease: CINEMATIC_EASE }}
        >
          <div className="mb-8">
            <h2 className="section-title mb-3">Library</h2>
            <div className="section-accent-line" />
            <p className="text-sm mt-3" style={{ color: 'color-mix(in srgb, var(--theme-text, #f0ede8) 25%, transparent)' }}>
              {movies.length} films in your collection
            </p>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5 sm:gap-6">
            {movies.map((movie, i) => (
              <MovieCard key={movie.id} movie={movie} index={i} />
            ))}
          </div>
        </motion.div>
      </div>
    </motion.div>
  );
}
